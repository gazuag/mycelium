from __future__ import annotations

import asyncio
import json
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock

from .peer import PeerNode
from .protocol import Identity
from .store import PeerStore
from .transport_binding import BindingCache, BindingError, PREFIX, _canonical, create_signed_record, verify_record

NAMESPACE = "mycelium:testnet"


def signed_record(identity: Identity, peer_id: str, revision: int = 0, revoked: bool = False):
    issued = datetime.now(timezone.utc).replace(microsecond=0)
    expires = issued + timedelta(minutes=10)
    lease_expires = expires - timedelta(seconds=1)
    timestamp = lambda value: value.strftime("%Y-%m-%dT%H:%M:%SZ")
    binding = {
        "domain": "mycelium.transport-binding",
        "schema_version": 1,
        "network_namespace": NAMESPACE,
        "mycelium_public_key": identity.public_key,
        "mycelium_fingerprint": identity.node_id,
        "peer_id": peer_id,
        "transport_key_type": "libp2p-ed25519",
        "revision": revision,
        "issued_at": timestamp(issued),
        "expires_at": timestamp(expires),
        "revoked": revoked,
        "address_leases": [] if revoked else [{
            "type": "multiaddr",
            "address": f"/ip4/192.0.2.1/tcp/4001/p2p/{peer_id}",
            "expires_at": timestamp(lease_expires),
        }],
    }
    return {
        "binding": binding,
        "signature": identity.sign((PREFIX + _canonical(binding).encode("utf-8")).decode("utf-8")),
    }


class FakeLibp2pTransport:
    async def stop(self) -> None:
        return None


class FakeSignalling:
    def __init__(self):
        self.messages: list[dict] = []

    async def send(self, raw: str) -> None:
        self.messages.append(json.loads(raw))


class TransportBindingPeerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "peer.sqlite3"
        self.identity = Identity.create()
        self.store = PeerStore(self.path)
        self.node = PeerNode(self.identity, self.store)

    async def asyncTearDown(self):
        await self.node.close()
        self.store.close()
        self.temp.cleanup()

    async def test_create_signed_record_matches_the_shared_transport_binding_contract(self):
        record = create_signed_record(
            self.identity,
            namespace=NAMESPACE,
            peer_id="12D3KooWTestTransportPeer",
            addresses=["/ip4/203.0.113.10/udp/41000/webrtc-direct/certhash/uEiTest/p2p/12D3KooWTestTransportPeer"],
            revision=0,
        )
        verified = verify_record(
            record, namespace=NAMESPACE, fingerprint=self.identity.node_id,
            highest_revision=-1,
        )
        self.assertEqual(verified["binding"]["transport_key_type"], "libp2p-ed25519")
        self.assertEqual(verified["binding"]["address_leases"][0]["address"], record["binding"]["address_leases"][0]["address"])

    async def test_private_remote_webrtc_direct_address_is_not_selected_for_outbound_dial(self):
        remote_identity = Identity.create()
        transport_peer_id = "12D3KooWTestTransportPeer"
        record = create_signed_record(
            remote_identity, namespace="mycelium:mainnet", peer_id=transport_peer_id,
            addresses=[
                f"/ip4/192.168.1.20/udp/41000/webrtc-direct/certhash/uEiTest/p2p/{transport_peer_id}"
            ], revision=0,
        )
        cache = BindingCache("mycelium:mainnet", remote_identity.node_id, self.store)
        cache.apply([record])
        self.node.transport_binding_caches[("mycelium:mainnet", remote_identity.node_id)] = cache
        self.node.libp2p_binding_lookup_at[remote_identity.node_id] = time.monotonic()
        self.node.libp2p_transport = FakeLibp2pTransport()
        self.node.signalling = FakeSignalling()

        addresses = await self.node._load_libp2p_addresses(remote_identity.node_id)

        self.assertEqual(addresses, [])
        self.assertEqual(self.node._resolve_libp2p_peer(transport_peer_id), remote_identity.node_id)

    async def test_failed_libp2p_dial_falls_back_to_aiortc_offer_when_local_mycelium_peer_is_elected(self):
        remote_identity = Identity.create()
        while self.identity.node_id >= remote_identity.node_id:
            remote_identity = Identity.create()
        remote_transport_peer_id = "12D3KooWRemoteTransportPeer"
        record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=remote_transport_peer_id,
            addresses=[
                f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/uEiTest/p2p/{remote_transport_peer_id}"
            ],
            revision=0,
        )
        cache = BindingCache("mycelium:mainnet", remote_identity.node_id, self.store)
        cache.apply([record])
        self.node.transport_binding_caches[("mycelium:mainnet", remote_identity.node_id)] = cache
        self.node.libp2p_binding_lookup_at[remote_identity.node_id] = time.monotonic()
        self.node.libp2p_peer_id = "12D3KooALocalTransportPeer"
        self.node.signalling = FakeSignalling()
        self.node.online_peers = {remote_identity.node_id}

        class FailingLibp2pTransport(FakeLibp2pTransport):
            async def dial(self, transport_peer_id, address, mycelium_peer_id):
                raise ConnectionError("simulated WebRTC Direct dial failure")

        self.node.libp2p_transport = FailingLibp2pTransport()
        self.node._create_offer = AsyncMock()

        addresses = await self.node._load_libp2p_addresses(remote_identity.node_id)
        self.assertEqual(len(addresses), 1)
        self.assertLess(self.node.libp2p_peer_id, remote_transport_peer_id)
        self.assertLess(self.identity.node_id, remote_identity.node_id)
        self.assertIs(await self.node._try_libp2p_connection(remote_identity.node_id), False)

        await self.node.maintain_connections()

        self.node._create_offer.assert_awaited_once_with(remote_identity.node_id)

    async def test_libp2p_binding_publication_uses_public_address_and_correlated_discovery_results(self):
        signalling = FakeSignalling()
        self.node.signalling = signalling
        self.node.libp2p_transport = FakeLibp2pTransport()
        self.node.libp2p_peer_id = "12D3KooWEeCc1VjvjYaXAn68RJmSgGccyhqG5bNsRYSVq5o9pxAu"
        self.node.libp2p_addresses = [
            "/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/12D3KooWEeCc1VjvjYaXAn68RJmSgGccyhqG5bNsRYSVq5o9pxAu"
        ]
        pending = asyncio.create_task(self.node._publish_libp2p_binding())
        await asyncio.sleep(0)
        get_request = signalling.messages[0]
        self.assertEqual(get_request["type"], "TRANSPORT_BINDING_GET")
        await self.node._handle_discovery_packet({
            "type": "TRANSPORT_BINDING_RESULT", "request_id": get_request["request_id"],
            "ok": True, "records": [],
        })
        for _ in range(10):
            if len(signalling.messages) > 1:
                break
            await asyncio.sleep(0)
        self.assertGreater(len(signalling.messages), 1, "binding publish request was not sent")
        publish_request = signalling.messages[1]
        self.assertEqual(publish_request["type"], "TRANSPORT_BINDING_PUBLISH")
        verified = verify_record(
            publish_request["record"], namespace="mycelium:mainnet",
            fingerprint=self.identity.node_id, highest_revision=-1,
        )
        self.assertEqual(verified["binding"]["peer_id"], self.node.libp2p_peer_id)
        await self.node._handle_discovery_packet({
            "type": "TRANSPORT_BINDING_RESULT",
            "request_id": publish_request["request_id"], "ok": True, "revision": 0,
        })
        await pending
        self.assertEqual(self.store.get_setting("libp2p_binding_revision"), "0")

    async def test_get_is_explicit_verifies_and_caches_without_dialing_or_publishing(self):
        signalling = FakeSignalling()
        self.node.signalling = signalling
        pending = asyncio.create_task(self.node.get_transport_bindings(NAMESPACE))
        await asyncio.sleep(0)
        request = signalling.messages[0]
        self.assertEqual(request["type"], "TRANSPORT_BINDING_GET")
        self.assertEqual(request["fingerprint"], self.identity.node_id)
        self.assertEqual(self.node.links, {})
        self.assertEqual(len(signalling.messages), 1)

        record = signed_record(self.identity, "peerDeviceA")
        await self.node._handle_discovery_packet({
            "type": "TRANSPORT_BINDING_RESULT",
            "request_id": request["request_id"],
            "ok": True,
            "records": [record],
        })
        self.assertEqual(await pending, [record])

        self.store.close()
        self.store = PeerStore(self.path)
        self.node.store = self.store
        restarted_cache = BindingCache(NAMESPACE, self.identity.node_id, self.store)
        self.assertEqual(restarted_cache.records, [record])
        restarted_cache.apply([record])

    async def test_get_fetches_and_caches_an_explicit_second_fingerprint(self):
        signalling = FakeSignalling()
        self.node.signalling = signalling
        second_identity = Identity.create()
        pending = asyncio.create_task(
            self.node.get_transport_bindings(NAMESPACE, fingerprint=second_identity.node_id)
        )
        await asyncio.sleep(0)
        request = signalling.messages[0]
        self.assertEqual(request["fingerprint"], second_identity.node_id)

        record = signed_record(second_identity, "peerDeviceB")
        await self.node._handle_discovery_packet({
            "type": "TRANSPORT_BINDING_RESULT",
            "request_id": request["request_id"],
            "ok": True,
            "records": [record],
        })

        self.assertEqual(await pending, [record])
        self.assertEqual(
            self.node.transport_binding_caches[(NAMESPACE, second_identity.node_id)].records,
            [record],
        )
        self.assertNotIn((NAMESPACE, self.identity.node_id), self.node.transport_binding_caches)

    async def test_get_rejects_an_invalid_fingerprint_before_sending(self):
        signalling = FakeSignalling()
        self.node.signalling = signalling

        with self.assertRaises(BindingError) as raised:
            await self.node.get_transport_bindings(NAMESPACE, fingerprint="not-a-fingerprint")

        self.assertEqual(raised.exception.code, "INVALID_FINGERPRINT")
        self.assertEqual(signalling.messages, [])

    async def test_revisions_and_revocation_are_per_peer_id_and_persisted_atomically(self):
        peer_a = "peerDeviceA"
        peer_b = "peerDeviceB"
        cache = BindingCache(NAMESPACE, self.identity.node_id, self.store)
        record_a = signed_record(self.identity, peer_a)
        record_b = signed_record(self.identity, peer_b)
        cache.apply([record_a, record_b])
        revocation = signed_record(self.identity, peer_a, revision=1, revoked=True)
        cache.apply([revocation])
        self.assertEqual([item["binding"]["peer_id"] for item in cache.records], [peer_b])

        restarted = BindingCache(NAMESPACE, self.identity.node_id, self.store)
        self.assertEqual([item["binding"]["peer_id"] for item in restarted.records], [peer_b])
        with self.assertRaises(BindingError) as raised:
            restarted.apply([record_a])
        self.assertEqual(raised.exception.code, "STALE_REVISION")


if __name__ == "__main__":
    unittest.main()
