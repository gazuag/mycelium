import base64
from concurrent.futures import ThreadPoolExecutor
import json
import sqlite3
import tempfile
from threading import Barrier
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils

from transport_binding import BindingError, Registry, fingerprint, handle_request

NAMESPACE = "mycelium:testnet"
NOW = "2030-01-01T00:01:00Z"
PEER_A = "transportPeerA"
PEER_B = "transportPeerB"


def signed_record(
    private_key,
    peer_id,
    revision=0,
    revoked=False,
    issued_at="2030-01-01T00:00:00Z",
    expires_at="2030-01-01T00:10:00Z",
    lease_expires_at="2030-01-01T00:09:00Z",
):
    public_key = base64.b64encode(private_key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )).decode("ascii")
    binding = {
        "domain": "mycelium.transport-binding",
        "schema_version": 1,
        "network_namespace": NAMESPACE,
        "mycelium_public_key": public_key,
        "mycelium_fingerprint": fingerprint(public_key),
        "peer_id": peer_id,
        "transport_key_type": "libp2p-ed25519",
        "revision": revision,
        "issued_at": issued_at,
        "expires_at": expires_at,
        "revoked": revoked,
        "address_leases": [] if revoked else [{
            "type": "multiaddr",
            "address": f"/ip4/192.0.2.1/tcp/4001/p2p/{peer_id}",
            "expires_at": lease_expires_at,
        }],
    }
    canonical = json.dumps(binding, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    signature = private_key.sign(
        b"mycelium.transport-binding.v1\n" + canonical.encode("utf-8"),
        ec.ECDSA(hashes.SHA256()),
    )
    r, s = utils.decode_dss_signature(signature)
    return {"binding": binding, "signature": base64.b64encode(
        r.to_bytes(32, "big") + s.to_bytes(32, "big")
    ).decode("ascii")}


class ProductionRegistryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "discovery.sqlite3"
        with sqlite3.connect(self.path) as db:
            db.execute("CREATE TABLE discovery_posts (id TEXT PRIMARY KEY, object_json TEXT)")
            db.execute("INSERT INTO discovery_posts VALUES ('existing', '{\"keep\":true}')")
        self.registry = Registry(self.path)
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.fp = fingerprint(base64.b64encode(self.key.public_key().public_bytes(
            serialization.Encoding.DER,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )).decode("ascii"))

    def tearDown(self):
        self.temp.cleanup()

    def test_registry_migration_is_additive_and_existing_rows_survive(self):
        with sqlite3.connect(self.path) as db:
            self.assertEqual(db.execute(
                "SELECT object_json FROM discovery_posts WHERE id='existing'"
            ).fetchone()[0], '{"keep":true}')
            self.assertIsNotNone(db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='transport_bindings'"
            ).fetchone())
        Registry(self.path)

    def test_per_peer_revisions_allow_multiple_devices_and_scope_revocation(self):
        a = signed_record(self.key, PEER_A)
        b = signed_record(self.key, PEER_B)
        self.assertEqual(self.registry.publish(NAMESPACE, a, NOW), 0)
        self.assertEqual(self.registry.publish(NAMESPACE, b, NOW), 0)
        revoked = signed_record(self.key, PEER_A, revision=1, revoked=True)
        self.registry.publish(NAMESPACE, revoked, NOW)
        self.assertEqual(
            [record["binding"]["peer_id"] for record in self.registry.lookup_records(
                NAMESPACE, self.fp, NOW
            )],
            [PEER_A, PEER_B],
        )
        response = handle_request(self.registry, {
            "type": "TRANSPORT_BINDING_GET",
            "request_id": "get-1",
            "namespace": NAMESPACE,
            "fingerprint": self.fp,
        }, NOW)
        self.assertEqual(response["type"], "TRANSPORT_BINDING_RESULT")
        self.assertEqual(response["records"], [revoked, b])
        with self.assertRaises(BindingError) as raised:
            self.registry.publish(NAMESPACE, a, NOW)
        self.assertEqual(raised.exception.code, "STALE_REVISION")

    def test_identity_is_limited_to_eight_transport_devices(self):
        for index in range(8):
            self.registry.publish(NAMESPACE, signed_record(self.key, f"transportPeer{index}"), NOW)
        with self.assertRaises(BindingError) as raised:
            self.registry.publish(NAMESPACE, signed_record(self.key, "transportPeerExtra"), NOW)
        self.assertEqual(raised.exception.code, "IDENTITY_BINDING_LIMIT")

    def test_namespace_allowlist_rejects_unconfigured_networks(self):
        restricted = Registry(self.path, allowed_namespace="mycelium:mainnet")
        with self.assertRaises(BindingError) as raised:
            restricted.publish(NAMESPACE, signed_record(self.key, PEER_A), NOW)
        self.assertEqual(raised.exception.code, "WRONG_NAMESPACE")
        with self.assertRaises(BindingError) as raised:
            restricted.lookup_records(NAMESPACE, self.fp, NOW)
        self.assertEqual(raised.exception.code, "WRONG_NAMESPACE")

    def test_namespace_capacity_is_bounded(self):
        with patch("transport_binding.MAX_BINDINGS_PER_NAMESPACE", 1):
            self.registry.publish(NAMESPACE, signed_record(self.key, PEER_A), NOW)
            with self.assertRaises(BindingError) as raised:
                self.registry.publish(NAMESPACE, signed_record(self.key, PEER_B), NOW)
        self.assertEqual(raised.exception.code, "NAMESPACE_BINDING_LIMIT")

    def test_expired_records_are_pruned(self):
        self.registry.publish(NAMESPACE, signed_record(self.key, PEER_A), NOW)
        self.assertEqual(self.registry.prune_expired("2030-01-01T00:10:00Z"), 2)
        with sqlite3.connect(self.path) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM transport_bindings").fetchone()[0], 0)

    def test_expired_address_lease_prunes_binding_before_binding_expiry(self):
        record = signed_record(
            self.key,
            PEER_A,
            expires_at="2030-01-01T00:10:00Z",
            lease_expires_at="2030-01-01T00:02:00Z",
        )
        self.registry.publish(NAMESPACE, record, NOW)
        self.assertEqual(self.registry.prune_expired("2030-01-01T00:02:00Z"), 1)
        with sqlite3.connect(self.path) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM transport_bindings").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM transport_binding_heads").fetchone()[0], 1)

    def test_registry_upgrade_backfills_revision_heads_from_existing_bindings(self):
        legacy_path = Path(self.temp.name) / "legacy.sqlite3"
        legacy_record = signed_record(self.key, PEER_A, revision=1)
        with sqlite3.connect(legacy_path) as db:
            db.execute("""
                CREATE TABLE transport_bindings (
                    namespace TEXT NOT NULL,
                    fingerprint TEXT NOT NULL,
                    peer_id TEXT NOT NULL,
                    public_key TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    record_json TEXT NOT NULL,
                    PRIMARY KEY (namespace, fingerprint, peer_id),
                    UNIQUE (namespace, peer_id)
                )
            """)
            db.execute(
                "INSERT INTO transport_bindings VALUES (?, ?, ?, ?, ?, ?)",
                (NAMESPACE, self.fp, PEER_A, legacy_record["binding"]["mycelium_public_key"], 1, json.dumps(legacy_record)),
            )
        upgraded = Registry(legacy_path)
        with sqlite3.connect(legacy_path) as db:
            self.assertEqual(db.execute("SELECT revision FROM transport_binding_heads").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT expires_at FROM transport_bindings").fetchone()[0], "2030-01-01T00:10:00Z")
            self.assertEqual(db.execute("SELECT lease_expires_at FROM transport_bindings").fetchone()[0], "2030-01-01T00:09:00Z")
        with self.assertRaises(BindingError) as raised:
            upgraded.publish(NAMESPACE, signed_record(self.key, PEER_A, revision=0), NOW)
        self.assertEqual(raised.exception.code, "STALE_REVISION")

    def test_revision_head_prevents_replay_after_shorter_new_lease_expires(self):
        older = signed_record(
            self.key,
            PEER_A,
            revision=0,
            issued_at="2030-01-01T00:00:00Z",
            expires_at="2030-01-02T00:00:00Z",
            lease_expires_at="2030-01-01T23:59:00Z",
        )
        newer = signed_record(
            self.key,
            PEER_A,
            revision=1,
            issued_at="2030-01-01T00:01:00Z",
            expires_at="2030-01-01T00:02:00Z",
            lease_expires_at="2030-01-01T00:01:50Z",
        )
        self.registry.publish(NAMESPACE, older, "2030-01-01T00:01:00Z")
        self.registry.publish(NAMESPACE, newer, "2030-01-01T00:01:10Z")
        self.assertEqual(self.registry.prune_expired("2030-01-01T00:02:00Z"), 1)
        with sqlite3.connect(self.path) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM transport_bindings").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM transport_binding_heads").fetchone()[0], 1)
        with self.assertRaises(BindingError) as raised:
            self.registry.publish(NAMESPACE, older, "2030-01-01T00:02:00Z")
        self.assertEqual(raised.exception.code, "STALE_REVISION")

    def test_websocket_protocol_returns_correlated_publish_and_get_results(self):
        record = signed_record(self.key, PEER_A)
        published = handle_request(self.registry, {
            "type": "TRANSPORT_BINDING_PUBLISH",
            "request_id": "publish-1",
            "namespace": NAMESPACE,
            "record": record,
        }, NOW)
        self.assertEqual(published, {
            "type": "TRANSPORT_BINDING_RESULT",
            "request_id": "publish-1",
            "ok": True,
            "revision": 0,
        })
        fetched = handle_request(self.registry, {
            "type": "TRANSPORT_BINDING_GET",
            "request_id": "get-1",
            "namespace": NAMESPACE,
            "fingerprint": self.fp,
        }, NOW)
        self.assertEqual(fetched["request_id"], "get-1")
        self.assertEqual(fetched["records"], [record])

    def test_collision_and_invalid_request_are_reported_without_mutation(self):
        self.registry.publish(NAMESPACE, signed_record(self.key, PEER_A), NOW)
        another_key = ec.generate_private_key(ec.SECP256R1())
        collision = signed_record(another_key, PEER_A)
        result = handle_request(self.registry, {
            "type": "TRANSPORT_BINDING_PUBLISH",
            "request_id": "publish-2",
            "namespace": NAMESPACE,
            "record": collision,
        }, NOW)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "PEER_ID_COLLISION")
        oversized = handle_request(self.registry, "x" * (32 * 1024 + 1), NOW)
        self.assertFalse(oversized["ok"])

    def test_competing_same_peer_revisions_cannot_both_publish(self):
        self.registry.publish(NAMESPACE, signed_record(self.key, PEER_A), NOW)
        candidate = signed_record(self.key, PEER_A, revision=1)
        barrier = Barrier(2)

        def publish():
            barrier.wait()
            try:
                return self.registry.publish(NAMESPACE, candidate, NOW)
            except BindingError as error:
                return error.code

        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(lambda _: publish(), range(2)))
        self.assertCountEqual(results, [1, "STALE_REVISION"])


if __name__ == "__main__":
    unittest.main()
