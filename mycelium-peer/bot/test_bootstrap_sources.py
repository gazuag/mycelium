from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils

from .bootstrap_sources import (
    canonical_json,
    fetch_bootstrap_sources,
    load_namespace_cache,
    verify_release_key_manifest,
    verify_seed_artifact,
)
from .peer import PeerNode
from .protocol import Identity
from .store import PeerStore
from .transport_binding import BindingCache, BindingError, create_signed_record

NAMESPACE = "mycelium:testnet"
PEER_ID = "12D3KooWBootstrapFixture"


def stamp(value: datetime) -> str:
    return value.astimezone(timezone.utc).replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


def sign_p1363(key: ec.EllipticCurvePrivateKey, message: bytes) -> str:
    der = key.sign(message, ec.ECDSA(hashes.SHA256()))
    r, s = utils.decode_dss_signature(der)
    return base64.b64encode(r.to_bytes(32, "big") + s.to_bytes(32, "big")).decode("ascii")


def public_spki(key: ec.EllipticCurvePrivateKey) -> tuple[bytes, str]:
    der = key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return der, base64.b64encode(der).decode("ascii")


def make_seed(record: dict[str, Any], release: ec.EllipticCurvePrivateKey,
              namespace: str = NAMESPACE, sequence: int = 7):
    now = datetime.now(timezone.utc).replace(microsecond=0)
    payload = {
        "domain": "mycelium.bootstrap-seed-list",
        "schema_version": 1,
        "network_namespace": namespace,
        "sequence": sequence,
        "issued_at": stamp(now),
        "expires_at": stamp(now + timedelta(days=7)),
        "records": [record],
    }
    signing = (
        "mycelium.bootstrap-seed-list.v1\n" + canonical_json(payload)
    ).encode("utf-8")
    return {**payload, "signature": sign_p1363(release, signing)}


def signed_artifacts(record: dict[str, Any], namespace: str = NAMESPACE):
    now = datetime.now(timezone.utc).replace(microsecond=0)
    root = ec.generate_private_key(ec.SECP256R1())
    release = ec.generate_private_key(ec.SECP256R1())
    root_der, root_b64 = public_spki(root)
    release_der, release_b64 = public_spki(release)

    manifest_payload = {
        "domain": "mycelium.bootstrap-release-key-manifest",
        "schema_version": 1,
        "network_namespace": namespace,
        "sequence": 1,
        "issued_at": stamp(now),
        "expires_at": stamp(now + timedelta(days=30)),
        "keys": [{
            "key_id": hashlib.sha256(release_der).hexdigest(),
            "public_key_spki": release_b64,
            "not_before": stamp(now),
            "expires_at": stamp(now + timedelta(days=30)),
        }],
    }
    manifest_signing = (
        "mycelium.bootstrap-release-key-manifest.v1\n" + canonical_json(manifest_payload)
    ).encode("utf-8")
    manifest = {
        **manifest_payload,
        "signature": sign_p1363(root, manifest_signing),
    }

    seed = make_seed(record, release, namespace)
    return root_b64, manifest, seed, release


class BootstrapHttpServer:
    def __init__(self, payloads: dict[str, Any]):
        encoded = {path: json.dumps(value, separators=(",", ":")).encode("utf-8")
                   for path, value in payloads.items()}
        requests: list[str] = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append(self.path)
                path = urlparse(self.path).path
                configured = payloads.get(path)
                if isinstance(configured, dict) and set(configured) == {"_redirect"}:
                    self.send_response(302)
                    self.send_header("Location", configured["_redirect"])
                    self.end_headers()
                    return
                body = encoded.get(path)
                if body is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.requests = requests
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


class FakeDialTransport:
    def __init__(self):
        self.dials: list[tuple[str, str, str]] = []

    async def dial(self, transport_peer_id: str, address: str, mycelium_peer_id: str):
        self.dials.append((transport_peer_id, address, mycelium_peer_id))

    async def stop(self):
        return None


class BootstrapSourceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.store = PeerStore(Path(self.temp.name) / "bootstrap.sqlite3")
        self.identity = Identity.create()
        self.record = create_signed_record(
            self.identity,
            namespace=NAMESPACE,
            peer_id=PEER_ID,
            addresses=[
                f"/ip4/192.0.2.1/udp/41000/webrtc-direct/certhash/"
                f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{PEER_ID}"
            ],
            revision=0,
        )

    async def asyncTearDown(self):
        self.store.close()
        self.temp.cleanup()

    async def test_release_manifest_and_seed_signatures_verify(self):
        root_b64, manifest, seed, _release = signed_artifacts(self.record)
        keys, sequence, _digest = verify_release_key_manifest(
            manifest, namespace=NAMESPACE, root_public_key_base64_spki=root_b64
        )
        records, seed_sequence, _seed_digest = verify_seed_artifact(
            seed, namespace=NAMESPACE, trusted_public_keys_base64_spki=keys
        )
        self.assertEqual(sequence, 1)
        self.assertEqual(seed_sequence, 7)
        self.assertEqual(records, [self.record])

    async def test_seed_mirror_fetch_caches_verified_records_for_restart(self):
        root_b64, manifest, seed, _release = signed_artifacts(self.record)
        server = BootstrapHttpServer({
            "/seed.json": seed,
            "/source.json": {
                "type": "MYCELIUM_TRANSPORT_BINDING_LIST",
                "schema_version": 1,
                "network_namespace": NAMESPACE,
                "records": [self.record],
            },
        })
        try:
            result = await fetch_bootstrap_sources(
                namespace=NAMESPACE,
                store=self.store,
                endpoints=[server.base_url + "/source.json"],
                seed_mirrors=[server.base_url + "/seed.json"],
                release_key_manifest=manifest,
                root_public_key_base64_spki=root_b64,
                allow_http_in_test=True,
            )
        finally:
            server.close()

        self.assertEqual(result["seed_sequence"], 7)
        self.assertEqual(len(result["fetched"]), 1)
        self.assertEqual(len(result["seed"]), 1)
        self.assertEqual(result["source_failures"], [])
        self.assertEqual(result["seed_failures"], [])
        self.assertEqual(len(load_namespace_cache(self.store, NAMESPACE)), 1)

        # A fresh process/store object sees the durable record with no source access.
        cached = load_namespace_cache(self.store, NAMESPACE)
        self.assertEqual(cached[0]["binding"]["mycelium_fingerprint"], self.identity.node_id)

    async def test_wrong_namespace_source_is_rejected_without_cache_write(self):
        server = BootstrapHttpServer({
            "/source.json": {
                "type": "MYCELIUM_TRANSPORT_BINDING_LIST",
                "schema_version": 1,
                "network_namespace": "mycelium:other",
                "records": [self.record],
            },
        })
        try:
            result = await fetch_bootstrap_sources(
                namespace=NAMESPACE,
                store=self.store,
                endpoints=[server.base_url + "/source.json"],
                allow_http_in_test=True,
            )
        finally:
            server.close()
        self.assertEqual(result["fetched"], [])
        self.assertEqual(result["source_failures"][0]["code"], "INVALID_RESPONSE")
        self.assertEqual(load_namespace_cache(self.store, NAMESPACE), [])

    async def test_invalid_higher_revision_cannot_hide_a_valid_source_record(self):
        invalid_high = json.loads(json.dumps(self.record))
        invalid_high["binding"]["revision"] = 1
        server = BootstrapHttpServer({
            "/source.json": {
                "type": "MYCELIUM_TRANSPORT_BINDING_LIST",
                "schema_version": 1,
                "network_namespace": NAMESPACE,
                "records": [invalid_high, self.record],
            },
        })
        try:
            result = await fetch_bootstrap_sources(
                namespace=NAMESPACE,
                store=self.store,
                endpoints=[server.base_url + "/source.json"],
                allow_http_in_test=True,
            )
        finally:
            server.close()
        self.assertEqual(len(result["fetched"]), 1)
        self.assertEqual(result["fetched"][0]["binding"]["revision"], 0)
        self.assertEqual(result["source_failures"][0]["code"], "INVALID_BINDING_RECORD")

    async def test_bootstrap_sources_do_not_follow_redirects(self):
        server = BootstrapHttpServer({
            "/source.json": {"_redirect": "/target.json"},
            "/target.json": {
                "type": "MYCELIUM_TRANSPORT_BINDING_LIST",
                "schema_version": 1,
                "network_namespace": NAMESPACE,
                "records": [self.record],
            },
        })
        try:
            result = await fetch_bootstrap_sources(
                namespace=NAMESPACE,
                store=self.store,
                endpoints=[server.base_url + "/source.json"],
                allow_http_in_test=True,
            )
        finally:
            server.close()
        self.assertEqual(result["fetched"], [])
        self.assertEqual(result["source_failures"][0]["code"], "SOURCE_HTTP_ERROR")
        self.assertEqual(server.requests, ["/source.json"])

    async def test_manifest_and_seed_sequence_rollback_are_rejected(self):
        root_b64, manifest, seed, release = signed_artifacts(self.record)
        server = BootstrapHttpServer({"/seed.json": seed})
        try:
            first = await fetch_bootstrap_sources(
                namespace=NAMESPACE, store=self.store,
                seed_mirrors=[server.base_url + "/seed.json"],
                release_key_manifest=manifest, root_public_key_base64_spki=root_b64,
                allow_http_in_test=True,
            )
            self.assertEqual(first["seed_sequence"], 7)

            older_seed = make_seed(self.record, release, sequence=6)
            second_server = BootstrapHttpServer({"/seed.json": older_seed})
            try:
                second = await fetch_bootstrap_sources(
                    namespace=NAMESPACE, store=self.store,
                    seed_mirrors=[second_server.base_url + "/seed.json"],
                    release_key_manifest=manifest, root_public_key_base64_spki=root_b64,
                    allow_http_in_test=True,
                )
            finally:
                second_server.close()
        finally:
            server.close()
        self.assertEqual(second["seed"], [])
        self.assertEqual(second["seed_sequence"], None)
        self.assertTrue(second["seed_failures"])

    async def test_signed_seed_with_invalid_binding_does_not_advance_seed_head(self):
        root_b64, manifest, _seed, release = signed_artifacts(self.record)
        invalid_record = json.loads(json.dumps(self.record))
        invalid_record["binding"]["revision"] = 1
        invalid_seed = make_seed(invalid_record, release, sequence=8)
        server = BootstrapHttpServer({"/seed.json": invalid_seed})
        try:
            rejected = await fetch_bootstrap_sources(
                namespace=NAMESPACE, store=self.store,
                seed_mirrors=[server.base_url + "/seed.json"],
                release_key_manifest=manifest, root_public_key_base64_spki=root_b64,
                allow_http_in_test=True,
            )
        finally:
            server.close()
        self.assertEqual(rejected["seed"], [])
        self.assertIsNone(self.store.get_setting(f"bootstrap_seed_head:{NAMESPACE}"))
        self.assertEqual(rejected["seed_failures"][0]["code"], "INVALID_SEED_RECORD")

        valid_server = BootstrapHttpServer({"/seed.json": make_seed(self.record, release, sequence=7)})
        try:
            accepted = await fetch_bootstrap_sources(
                namespace=NAMESPACE, store=self.store,
                seed_mirrors=[valid_server.base_url + "/seed.json"],
                release_key_manifest=manifest, root_public_key_base64_spki=root_b64,
                allow_http_in_test=True,
            )
        finally:
            valid_server.close()
        self.assertEqual(accepted["seed_sequence"], 7)
        self.assertEqual(len(accepted["seed"]), 1)

    async def test_mirror_disagreement_at_same_sequence_is_rejected(self):
        root_b64, manifest, seed, release = signed_artifacts(self.record)
        other_identity = Identity.create()
        other_record = create_signed_record(
            other_identity, namespace=NAMESPACE, peer_id="12D3KooWAnotherBootstrapPeer",
            addresses=[
                "/ip4/192.0.2.2/udp/41000/webrtc-direct/certhash/"
                "uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/12D3KooWAnotherBootstrapPeer"
            ], revision=0,
        )
        conflicting_seed = make_seed(other_record, release)
        server = BootstrapHttpServer({
            "/seed-a.json": seed,
            "/seed-b.json": conflicting_seed,
        })
        try:
            result = await fetch_bootstrap_sources(
                namespace=NAMESPACE, store=self.store,
                seed_mirrors=[server.base_url + "/seed-a.json", server.base_url + "/seed-b.json"],
                release_key_manifest=manifest, root_public_key_base64_spki=root_b64,
                allow_http_in_test=True,
            )
        finally:
            server.close()
        self.assertEqual(result["seed"], [])
        self.assertEqual(result["seed_sequence"], None)
        self.assertEqual(result["seed_failures"][0]["code"], "SEED_EQUIVOCATION")

    async def test_cached_binding_bootstraps_python_peer_without_signalling(self):
        remote_identity = Identity.create()
        remote_peer_id = "12D3KooWOfflineSeedPeer"
        remote_record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=remote_peer_id,
            addresses=[
                f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/"
                f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{remote_peer_id}"
            ],
            revision=0,
        )
        server = BootstrapHttpServer({
            "/bindings.json": {
                "type": "MYCELIUM_TRANSPORT_BINDING_LIST",
                "schema_version": 1,
                "network_namespace": "mycelium:mainnet",
                "records": [remote_record],
            },
        })
        try:
            fetched = await fetch_bootstrap_sources(
                namespace="mycelium:mainnet",
                store=self.store,
                endpoints=[server.base_url + "/bindings.json"],
                allow_http_in_test=True,
            )
        finally:
            server.close()
        self.assertEqual(len(fetched["fetched"]), 1)

        node = PeerNode(self.identity, self.store, libp2p_enabled=True)
        transport = FakeDialTransport()
        node.libp2p_transport = transport
        node.libp2p_peer_id = "00LocalTransportPeer"
        try:
            # Simulate a fresh process: no in-memory binding cache and no signalling.
            await node._refresh_bootstrap_records()
            self.assertIsNone(node.signalling)
            self.assertIn(remote_identity.node_id, node.bootstrap_peer_ids)

            await node.maintain_connections()

            self.assertEqual(len(transport.dials), 1)
            self.assertEqual(transport.dials[0][0], remote_peer_id)
            self.assertEqual(transport.dials[0][2], remote_identity.node_id)
        finally:
            await node.close()

    async def test_python_binding_cache_is_bounded_but_keeps_revision_heads(self):
        identity = Identity.create()
        records = []
        for revision in range(130):
            peer_id = f"12D3KooWBoundedPeer{revision:03d}"
            records.append(create_signed_record(
                identity,
                namespace=NAMESPACE,
                peer_id=peer_id,
                addresses=[
                    f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/"
                    f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{peer_id}"
                ],
                revision=revision,
            ))
        cache = BindingCache(NAMESPACE, identity.node_id, self.store)
        cache.apply(records)

        self.assertEqual(len(cache.records), 128)
        self.assertEqual(len(self.store.get_transport_binding_records(NAMESPACE, identity.node_id)), 128)
        self.assertEqual(len(self.store.get_transport_binding_revision_heads(NAMESPACE, identity.node_id)), 130)

        restarted = BindingCache(NAMESPACE, identity.node_id, self.store)
        self.assertEqual(len(restarted.records), 128)
        with self.assertRaises(BindingError) as raised:
            restarted.apply([records[0]])
        self.assertEqual(raised.exception.code, "STALE_REVISION")

        replacement = create_signed_record(
            identity,
            namespace=NAMESPACE,
            peer_id=records[0]["binding"]["peer_id"],
            addresses=[records[0]["binding"]["address_leases"][0]["address"]],
            revision=130,
        )
        restarted.apply([replacement])
        self.assertEqual(
            next(record for record in restarted.records if record["binding"]["peer_id"] == replacement["binding"]["peer_id"])
            ["binding"]["revision"],
            130,
        )

    async def test_corrupt_cached_payload_keeps_revision_head_and_allows_only_newer_repair(self):
        identity = Identity.create()
        record = create_signed_record(
            identity, namespace=NAMESPACE, peer_id=PEER_ID,
            addresses=[
                f"/ip4/192.0.2.1/udp/41000/webrtc-direct/certhash/"
                f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{PEER_ID}"
            ], revision=0,
        )
        BindingCache(NAMESPACE, identity.node_id, self.store).apply([record])
        self.store.db.execute(
            """UPDATE transport_binding_cache SET record_json = ?
               WHERE namespace = ? AND fingerprint = ? AND peer_id = ?""",
            ("{malformed", NAMESPACE, identity.node_id, PEER_ID),
        )
        self.store.db.commit()

        recovered = BindingCache(NAMESPACE, identity.node_id, self.store)
        self.assertEqual(recovered.records, [])
        with self.assertRaises(BindingError) as raised:
            recovered.apply([record])
        self.assertEqual(raised.exception.code, "STALE_REVISION")

        newer = create_signed_record(
            identity, namespace=NAMESPACE, peer_id=PEER_ID,
            addresses=[record["binding"]["address_leases"][0]["address"]],
            revision=1,
        )
        recovered.apply([newer])
        self.assertEqual(recovered.records[0]["binding"]["revision"], 1)

    async def test_authenticated_peer_session_binding_is_verified_before_identity_mapping(self):
        node = PeerNode(self.identity, self.store, libp2p_enabled=False)
        remote_identity = Identity.create()
        remote_peer_id = "12D3KooWAuthenticatedSessionPeer"
        remote_record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=remote_peer_id,
            addresses=[
                f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/"
                f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{remote_peer_id}"
            ],
            revision=0,
        )
        self.assertEqual(
            node._verify_libp2p_remote_binding(remote_peer_id, remote_record, None),
            remote_identity.node_id,
        )
        self.assertEqual(node._resolve_libp2p_peer(remote_peer_id), remote_identity.node_id)
        self.assertEqual(
            node.transport_binding_caches[("mycelium:mainnet", remote_identity.node_id)]._last_records[remote_peer_id],
            remote_record,
        )
        # Replaying the exact same authenticated binding is idempotent.
        self.assertEqual(
            node._verify_libp2p_remote_binding(remote_peer_id, remote_record, remote_identity.node_id),
            remote_identity.node_id,
        )

        other_identity = Identity.create()
        conflicting = create_signed_record(
            other_identity,
            namespace="mycelium:mainnet",
            peer_id=remote_peer_id,
            addresses=[remote_record["binding"]["address_leases"][0]["address"]],
            revision=0,
        )
        with self.assertRaises(BindingError) as raised:
            node._verify_libp2p_remote_binding(remote_peer_id, conflicting, None)
        self.assertEqual(raised.exception.code, "PEER_ID_EQUIVOCATION")

        with self.assertRaises(BindingError) as raised:
            node._verify_libp2p_remote_binding(remote_peer_id, remote_record, self.identity.node_id)
        self.assertEqual(raised.exception.code, "FINGERPRINT_MISMATCH")
        await node.close()

    async def test_local_transport_binding_is_stable_and_address_changes_advance_revision(self):
        node = PeerNode(self.identity, self.store, libp2p_enabled=False)
        node.libp2p_peer_id = "12D3KooWLocalPersistentPeer"
        node.libp2p_addresses = [
            f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/"
            f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{node.libp2p_peer_id}"
        ]
        first = node._ensure_local_transport_binding()
        self.assertEqual(first["binding"]["revision"], 0)
        self.assertEqual(node._get_local_transport_binding(), first)

        restarted = PeerNode(self.identity, self.store, libp2p_enabled=False)
        restarted.libp2p_peer_id = node.libp2p_peer_id
        restarted.libp2p_addresses = list(node.libp2p_addresses)
        self.assertEqual(restarted._ensure_local_transport_binding(), first)

        restarted.libp2p_addresses = [
            node.libp2p_addresses[0].replace("/udp/41000/", "/udp/41001/")
        ]
        changed = restarted._ensure_local_transport_binding()
        self.assertEqual(changed["binding"]["revision"], 1)
        self.assertNotEqual(changed["binding"]["address_leases"], first["binding"]["address_leases"])
        await node.close()
        await restarted.close()

    async def test_link_open_tolerates_peer_disappearing_during_handshake(self):
        node = PeerNode(self.identity, self.store, libp2p_enabled=False)
        peer_id = "12D3KooWClosingDuringHandshake"

        class FakeLink:
            is_open = True

            def start_liveness(self):
                raise AssertionError("liveness must not start after the link closes")

        link = FakeLink()
        node.links[peer_id] = link
        sent = []

        async def send_packet(target_peer_id, packet_type, payload):
            sent.append(packet_type)
            if packet_type == "HELLO":
                node.links.pop(target_peer_id)

        node.send_packet = send_packet

        await node.on_link_open(peer_id)

        self.assertEqual(sent, ["HELLO"])
        await node.close()

    async def test_namespace_cache_enumeration_is_deterministic_and_bounded(self):
        # The store API enforces the same hard ceiling used by bootstrap cache loading.
        with self.assertRaises(ValueError):
            self.store.get_transport_binding_records_for_namespace(NAMESPACE, 513)
        self.assertEqual(self.store.get_transport_binding_records_for_namespace(NAMESPACE), [])


if __name__ == "__main__":
    unittest.main()
