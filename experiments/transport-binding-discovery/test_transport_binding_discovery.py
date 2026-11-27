import base64
import json
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

from transport_binding_discovery import (
    BindingError,
    Registry,
    mycelium_fingerprint,
    sign_binding,
)
from transport_binding_protocol import BindingCache, handle_request


NAMESPACE = "testnet"
ISSUED_AT = "2030-01-01T00:00:00Z"
EXPIRES_AT = "2030-01-01T00:10:00Z"
NOW = "2030-01-01T00:01:00Z"
PEER_A = "12D3KooW" + "A" * 44
PEER_B = "12D3KooW" + "B" * 44
PEER_C = "12D3KooW" + "C" * 44


class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.database_path = Path(self.temp_dir.name) / "registry.sqlite3"
        self.registry = Registry(self.database_path)
        self.private_key = ec.generate_private_key(ec.SECP256R1())
        public_key = self.private_key.public_key().public_bytes(
            serialization.Encoding.DER,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        self.public_key_base64 = base64.b64encode(public_key).decode("ascii")
        self.fingerprint = mycelium_fingerprint(self.public_key_base64)

    def tearDown(self):
        self.temp_dir.cleanup()

    def make_record(
        self,
        revision=1,
        *,
        namespace=NAMESPACE,
        issued_at=ISSUED_AT,
        expires_at=EXPIRES_AT,
        revoked=False,
        peer_id=PEER_A,
        identity_private_key=None,
    ):
        identity_private_key = identity_private_key or self.private_key
        if identity_private_key is self.private_key:
            public_key_base64 = self.public_key_base64
            fingerprint = self.fingerprint
        else:
            public_key = identity_private_key.public_key().public_bytes(
                serialization.Encoding.DER,
                serialization.PublicFormat.SubjectPublicKeyInfo,
            )
            public_key_base64 = base64.b64encode(public_key).decode("ascii")
            fingerprint = mycelium_fingerprint(public_key_base64)
        binding = {
            "domain": "mycelium.transport-binding",
            "schema_version": 1,
            "network_namespace": namespace,
            "mycelium_public_key": public_key_base64,
            "mycelium_fingerprint": fingerprint,
            "peer_id": peer_id,
            "transport_key_type": "libp2p-ed25519",
            "revision": revision,
            "issued_at": issued_at,
            "expires_at": expires_at,
            "revoked": revoked,
            "address_leases": [] if revoked else [
                {
                    "type": "multiaddr",
                    "address": f"/ip4/127.0.0.1/tcp/4001/p2p/{peer_id}",
                    "expires_at": expires_at,
                }
            ],
        }
        return sign_binding(binding, identity_private_key)

    def test_valid_publish_and_lookup(self):
        record = self.make_record()
        self.assertEqual(self.registry.publish(NAMESPACE, record, NOW), 1)
        self.assertEqual(
            self.registry.lookup(NAMESPACE, self.fingerprint, NOW),
            [record],
        )

    def test_tampered_signature_is_rejected(self):
        record = self.make_record()
        signature = bytearray(base64.b64decode(record["signature"]))
        signature[0] ^= 1
        record["signature"] = base64.b64encode(signature).decode("ascii")
        with self.assertRaises(BindingError):
            self.registry.publish(NAMESPACE, record, NOW)

    def test_wrong_namespace_is_rejected(self):
        with self.assertRaises(BindingError) as raised:
            self.registry.publish("othernet", self.make_record(), NOW)
        self.assertEqual(raised.exception.code, "WRONG_NAMESPACE")

    def test_expired_publish_is_rejected_and_expired_lookup_is_empty(self):
        short_lived = self.make_record(expires_at="2030-01-01T00:05:00Z")
        with self.assertRaises(BindingError) as raised:
            self.registry.publish(
                NAMESPACE, short_lived, "2030-01-01T00:06:00Z"
            )
        self.assertEqual(raised.exception.code, "EXPIRED_OR_INVALID_LIFETIME")

        self.registry.publish(NAMESPACE, short_lived, NOW)
        self.assertEqual(
            self.registry.lookup(
                NAMESPACE, self.fingerprint, "2030-01-01T00:06:00Z"
            ),
            [],
        )

        with sqlite3.connect(self.database_path) as connection:
            row = connection.execute(
                "SELECT revision FROM bindings WHERE namespace = ? AND peer_id = ?",
                (NAMESPACE, PEER_A),
            ).fetchone()
        self.assertEqual(row[0], 1)

    def test_expired_address_lease_is_not_returned_while_binding_remains_live(self):
        record = self.make_record()
        record["binding"]["address_leases"][0]["expires_at"] = "2030-01-01T00:05:00Z"
        record = sign_binding(record["binding"], self.private_key)
        self.registry.publish(NAMESPACE, record, NOW)
        self.assertEqual(
            self.registry.lookup(
                NAMESPACE, self.fingerprint, "2030-01-01T00:06:00Z"
            ),
            [],
        )

    def test_stale_and_equal_revisions_are_rejected(self):
        self.registry.publish(NAMESPACE, self.make_record(revision=2), NOW)
        for revision in (1, 2):
            with self.subTest(revision=revision):
                with self.assertRaises(BindingError) as raised:
                    self.registry.publish(
                        NAMESPACE, self.make_record(revision=revision), NOW
                    )
                self.assertEqual(raised.exception.code, "STALE_REVISION")

    def test_revocation_remains_the_latest_revision_after_expiry(self):
        self.registry.publish(NAMESPACE, self.make_record(revision=1), NOW)
        revocation = self.make_record(
            revision=2,
            expires_at="2030-01-01T00:05:00Z",
            revoked=True,
        )
        self.registry.publish(NAMESPACE, revocation, NOW)
        self.assertEqual(
            self.registry.lookup(NAMESPACE, self.fingerprint, NOW),
            [],
        )
        self.assertEqual(
            self.registry.lookup(
                NAMESPACE, self.fingerprint, "2030-01-01T00:06:00Z"
            ),
            [],
        )

        with sqlite3.connect(self.database_path) as connection:
            row = connection.execute(
                """
                SELECT revision, record_json
                FROM bindings
                WHERE namespace = ? AND fingerprint = ? AND peer_id = ?
                """,
                (NAMESPACE, self.fingerprint, PEER_A),
            ).fetchone()
        self.assertEqual(row[0], 2)
        self.assertTrue(json.loads(row[1])["binding"]["revoked"])
        with self.assertRaises(BindingError) as raised:
            self.registry.publish(
                NAMESPACE,
                self.make_record(revision=1),
                "2030-01-01T00:06:00Z",
            )
        self.assertEqual(raised.exception.code, "STALE_REVISION")

    def test_namespaces_are_isolated(self):
        first = self.make_record(namespace="network-a")
        second = self.make_record(namespace="network-b")
        self.registry.publish("network-a", first, NOW)
        self.registry.publish("network-b", second, NOW)
        self.assertEqual(
            self.registry.lookup("network-a", self.fingerprint, NOW), [first]
        )
        self.assertEqual(
            self.registry.lookup("network-b", self.fingerprint, NOW), [second]
        )

    def test_malformed_and_oversized_records_are_rejected(self):
        with self.assertRaises(BindingError):
            self.registry.publish(NAMESPACE, {"binding": []}, NOW)

        oversized = self.make_record()
        oversized["padding"] = "x" * (16 * 1024)
        with self.assertRaises(BindingError) as raised:
            self.registry.publish(NAMESPACE, oversized, NOW)
        self.assertEqual(raised.exception.code, "RECORD_TOO_LARGE")

    def test_same_identity_can_publish_multiple_device_bindings(self):
        records = [
            self.make_record(peer_id=peer_id)
            for peer_id in (PEER_C, PEER_A, PEER_B)
        ]
        for record in records:
            self.assertEqual(self.registry.publish(NAMESPACE, record, NOW), 1)

        revision_two = self.make_record(revision=2, peer_id=PEER_B)
        self.assertEqual(self.registry.publish(NAMESPACE, revision_two, NOW), 2)
        self.assertEqual(
            [
                (record["binding"]["peer_id"], record["binding"]["revision"])
                for record in self.registry.lookup(NAMESPACE, self.fingerprint, NOW)
            ],
            [(PEER_A, 1), (PEER_B, 2), (PEER_C, 1)],
        )

    def test_revocation_only_removes_its_device_binding_from_lookup(self):
        for peer_id in (PEER_A, PEER_B, PEER_C):
            self.registry.publish(
                NAMESPACE, self.make_record(peer_id=peer_id), NOW
            )
        revocation = self.make_record(
            revision=2,
            revoked=True,
            peer_id=PEER_B,
        )
        self.registry.publish(NAMESPACE, revocation, NOW)

        self.assertEqual(
            [
                record["binding"]["peer_id"]
                for record in self.registry.lookup(NAMESPACE, self.fingerprint, NOW)
            ],
            [PEER_A, PEER_C],
        )
        with sqlite3.connect(self.database_path) as connection:
            row = connection.execute(
                """
                SELECT revision, record_json FROM bindings
                WHERE namespace = ? AND fingerprint = ? AND peer_id = ?
                """,
                (NAMESPACE, self.fingerprint, PEER_B),
            ).fetchone()
        self.assertEqual(row[0], 2)
        self.assertTrue(json.loads(row[1])["binding"]["revoked"])

    def test_lookup_records_includes_unexpired_revocation(self):
        active = self.make_record(peer_id=PEER_A)
        revoked = self.make_record(
            revision=2,
            revoked=True,
            expires_at="2030-01-01T00:05:00Z",
            peer_id=PEER_A,
        )
        self.registry.publish(NAMESPACE, active, NOW)
        self.registry.publish(NAMESPACE, revoked, NOW)

        self.assertEqual(
            self.registry.lookup_records(NAMESPACE, self.fingerprint, NOW),
            [revoked],
        )
        self.assertEqual(
            self.registry.lookup_records(
                NAMESPACE, self.fingerprint, "2030-01-01T00:06:00Z"
            ),
            [],
        )

    def test_binding_cache_tracks_multiple_devices_and_revokes_only_one(self):
        cache = BindingCache(NAMESPACE, self.fingerprint)
        records = [
            self.make_record(peer_id=PEER_A),
            self.make_record(peer_id=PEER_B),
        ]
        cache.apply_records(records, NOW)
        self.assertEqual(
            [record["binding"]["peer_id"] for record in cache.dialable_records],
            [PEER_A, PEER_B],
        )

        cache.apply_records(
            [
                self.make_record(
                    revision=2,
                    revoked=True,
                    expires_at="2030-01-01T00:05:00Z",
                    peer_id=PEER_A,
                )
            ],
            NOW,
        )
        self.assertEqual(
            [record["binding"]["peer_id"] for record in cache.dialable_records],
            [PEER_B],
        )
        self.assertEqual(cache.highest_revision(PEER_A), 2)

    def test_binding_cache_rejects_rollback_after_revocation(self):
        cache = BindingCache(NAMESPACE, self.fingerprint)
        cache.apply_records(
            [
                self.make_record(
                    revision=2,
                    revoked=True,
                    expires_at="2030-01-01T00:05:00Z",
                )
            ],
            NOW,
        )
        with self.assertRaises(BindingError) as raised:
            cache.apply_records([self.make_record(revision=1)], NOW)
        self.assertEqual(raised.exception.code, "STALE_REVISION")

    def test_protocol_publish_get_round_trip_and_malformed_requests(self):
        record = self.make_record()
        published = handle_request(
            self.registry,
            {
                "type": "TRANSPORT_BINDING_PUBLISH",
                "request_id": "publish-1",
                "namespace": NAMESPACE,
                "record": record,
            },
            NOW,
        )
        self.assertEqual(published["type"], "TRANSPORT_BINDING_RESULT")
        self.assertTrue(published["ok"])
        self.assertEqual(published["revision"], 1)

        fetched = handle_request(
            self.registry,
            {
                "type": "TRANSPORT_BINDING_GET",
                "request_id": "get-1",
                "namespace": NAMESPACE,
                "fingerprint": self.fingerprint,
            },
            NOW,
        )
        self.assertTrue(fetched["ok"])
        self.assertEqual(fetched["records"], [record])

        revocation = self.make_record(
            revision=2,
            revoked=True,
            expires_at="2030-01-01T00:05:00Z",
        )
        revoked = handle_request(
            self.registry,
            {
                "type": "TRANSPORT_BINDING_PUBLISH",
                "request_id": "publish-2",
                "namespace": NAMESPACE,
                "record": revocation,
            },
            NOW,
        )
        self.assertTrue(revoked["ok"])
        fetched_revocation = handle_request(
            self.registry,
            {
                "type": "TRANSPORT_BINDING_GET",
                "request_id": "get-revoked",
                "namespace": NAMESPACE,
                "fingerprint": self.fingerprint,
            },
            NOW,
        )
        self.assertEqual(fetched_revocation["records"], [revocation])

        malformed = handle_request(
            self.registry,
            {
                "type": "TRANSPORT_BINDING_GET",
                "request_id": "bad\nid",
                "namespace": NAMESPACE,
                "fingerprint": self.fingerprint,
            },
            NOW,
        )
        self.assertFalse(malformed["ok"])
        self.assertEqual(malformed["error"]["code"], "INVALID_REQUEST_ID")

        wrong_shape = handle_request(
            self.registry,
            {
                "type": "TRANSPORT_BINDING_GET",
                "request_id": "get-2",
                "namespace": NAMESPACE,
                "fingerprint": self.fingerprint,
                "extra": True,
            },
            NOW,
        )
        self.assertEqual(wrong_shape["error"]["code"], "INVALID_REQUEST")

    def test_protocol_rejects_requests_over_32_kib(self):
        oversized = handle_request(
            self.registry,
            {
                "type": "TRANSPORT_BINDING_PUBLISH",
                "request_id": "large",
                "namespace": NAMESPACE,
                "record": {"padding": "x" * (32 * 1024)},
            },
            NOW,
        )
        self.assertFalse(oversized["ok"])
        self.assertEqual(oversized["error"]["code"], "REQUEST_TOO_LARGE")

    def test_fingerprint_cannot_be_indexed_to_multiple_public_keys(self):
        self.registry.publish(NAMESPACE, self.make_record(peer_id=PEER_A), NOW)
        other_key = ec.generate_private_key(ec.SECP256R1())
        other_public_key = other_key.public_key().public_bytes(
            serialization.Encoding.DER,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        with sqlite3.connect(self.database_path) as connection:
            with self.assertRaises(sqlite3.IntegrityError):
                connection.execute(
                    """
                    INSERT INTO bindings
                        (namespace, fingerprint, peer_id, public_key, revision, record_json)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        NAMESPACE,
                        self.fingerprint,
                        PEER_B,
                        base64.b64encode(other_public_key).decode("ascii"),
                        1,
                        "{}",
                    ),
                )

    def test_peer_id_cannot_be_claimed_by_another_identity(self):
        self.registry.publish(NAMESPACE, self.make_record(peer_id=PEER_A), NOW)
        other_key = ec.generate_private_key(ec.SECP256R1())
        with self.assertRaises(BindingError) as raised:
            self.registry.publish(
                NAMESPACE,
                self.make_record(peer_id=PEER_A, identity_private_key=other_key),
                NOW,
            )
        self.assertEqual(raised.exception.code, "PEER_ID_COLLISION")

    def test_competing_first_publications_for_different_devices_both_succeed(self):
        barrier = Barrier(2)
        records = (
            self.make_record(revision=1, peer_id=PEER_A),
            self.make_record(revision=1, peer_id=PEER_B),
        )

        def publish_after_barrier(record):
            barrier.wait()
            return self.registry.publish(NAMESPACE, record, NOW)

        with ThreadPoolExecutor(max_workers=2) as executor:
            outcomes = list(executor.map(publish_after_barrier, records))
        self.assertEqual(outcomes, [1, 1])
        self.assertEqual(
            [
                record["binding"]["peer_id"]
                for record in self.registry.lookup(NAMESPACE, self.fingerprint, NOW)
            ],
            [PEER_A, PEER_B],
        )

    def test_competing_publishers_cannot_both_claim_same_device_revision(self):
        barrier = Barrier(2)
        records = (
            self.make_record(revision=1, peer_id=PEER_A),
            self.make_record(revision=1, peer_id=PEER_A),
        )

        def publish_after_barrier(record):
            barrier.wait()
            try:
                self.registry.publish(NAMESPACE, record, NOW)
                return "published"
            except BindingError as error:
                return error.code

        with ThreadPoolExecutor(max_workers=2) as executor:
            outcomes = list(executor.map(publish_after_barrier, records))
        self.assertCountEqual(outcomes, ["published", "STALE_REVISION"])
        current = self.registry.lookup(NAMESPACE, self.fingerprint, NOW)
        self.assertEqual(len(current), 1)
        self.assertIn(current[0], records)


if __name__ == "__main__":
    unittest.main()
