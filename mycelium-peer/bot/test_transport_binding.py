from __future__ import annotations

import asyncio
import copy
import json
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

from .peer import PeerNode
from .protocol import Identity
from .store import PeerStore
from .transport_binding import (
    BindingCache,
    BindingError,
    PREFIX,
    _canonical,
    create_signed_record,
    verify_record,
)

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
        "address_leases": []
        if revoked
        else [
            {
                "type": "multiaddr",
                "address": (
                    f"/ip4/192.0.2.1/udp/41000/webrtc-direct/certhash/"
                    f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{peer_id}"
                ),
                "expires_at": timestamp(lease_expires),
            }
        ],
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

    async def test_peer_node_uses_configured_namespace_for_local_and_remote_bindings(self):
        namespace = NAMESPACE
        await self.node.close()
        node = PeerNode(self.identity, self.store, network_namespace=namespace)
        self.node = node
        local_peer_id = "12D3KooWEeCc1VjvjYaXAn68RJmSgGccyhqG5bNsRYSVq5o9pxAu"
        node.libp2p_peer_id = local_peer_id
        node.libp2p_addresses = [
            f"/ip4/192.168.1.20/udp/41000/webrtc-direct/certhash/"
            f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{local_peer_id}"
        ]

        local_record = node._ensure_local_transport_binding()
        self.assertEqual(local_record["binding"]["network_namespace"], namespace)
        self.assertEqual(node._get_local_transport_binding(), local_record)

        remote = Identity.create()
        remote_peer_id = "12D3KooWJ5f5Gm7uV6Wv3yq4K2u9z8x7c6b5a4s3d2f1g0h9j8k7"
        remote_record = signed_record(remote, remote_peer_id)
        self.assertEqual(
            node._verify_libp2p_remote_binding(remote_peer_id, remote_record, remote.node_id),
            remote.node_id,
        )
        self.assertEqual(node._load_bootstrap_cache()[0]["binding"]["network_namespace"], namespace)
        self.assertIn(remote.node_id, node.bootstrap_peer_ids)
        with self.assertRaisesRegex(ValueError, "network namespace"):
            PeerNode(self.identity, self.store, network_namespace="invalid namespace")

    async def test_bootstrap_refresh_uses_configured_namespace(self):
        namespace = "mycelium:testnet"
        await self.node.close()
        node = PeerNode(self.identity, self.store, network_namespace=namespace)
        self.node = node
        node.libp2p_transport = type("FakeTransport", (), {"stop": AsyncMock()})()
        result = {
            "source_failures": [],
            "seed_failures": [],
            "fetched": [],
            "seed": [],
            "cached": [],
        }
        with patch(
            "bot.peer.fetch_bootstrap_sources",
            new=AsyncMock(return_value=result),
        ) as fetch:
            await node._refresh_bootstrap_records()
        self.assertEqual(fetch.await_args.kwargs["namespace"], namespace)

    async def test_create_signed_record_matches_the_shared_transport_binding_contract(
        self,
    ):
        record = create_signed_record(
            self.identity,
            namespace=NAMESPACE,
            peer_id="12D3KooWTestTransportPeer",
            addresses=[
                "/ip4/203.0.113.10/udp/41000/webrtc-direct/certhash/"
                "uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/12D3KooWTestTransportPeer"
            ],
            revision=0,
        )
        verified = verify_record(
            record,
            namespace=NAMESPACE,
            fingerprint=self.identity.node_id,
            highest_revision=-1,
        )
        self.assertEqual(verified["binding"]["transport_key_type"], "libp2p-ed25519")
        self.assertEqual(
            verified["binding"]["address_leases"][0]["address"],
            record["binding"]["address_leases"][0]["address"],
        )

    async def test_create_and_verify_apply_shared_address_policy(self):
        peer_id = "12D3KooWTestTransportPeer"
        private_address = (
            f"/ip4/192.168.1.20/udp/41000/webrtc-direct/certhash/"
            f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{peer_id}"
        )
        record = create_signed_record(
            self.identity,
            namespace=NAMESPACE,
            peer_id=peer_id,
            addresses=[private_address],
            revision=0,
        )
        self.assertEqual(
            verify_record(
                record,
                namespace=NAMESPACE,
                fingerprint=self.identity.node_id,
                address_policy="local",
            )["binding"]["peer_id"],
            peer_id,
        )
        with self.assertRaises(BindingError) as raised:
            verify_record(
                record,
                namespace=NAMESPACE,
                fingerprint=self.identity.node_id,
                address_policy="public",
            )
        self.assertEqual(raised.exception.code, "ADDRESS_POLICY")

        with self.assertRaises(BindingError) as raised:
            create_signed_record(
                self.identity,
                namespace=NAMESPACE,
                peer_id=peer_id,
                addresses=[f"/ip4/8.8.8.8/tcp/41000/p2p/{peer_id}"],
                revision=0,
            )
        self.assertEqual(raised.exception.code, "INVALID_ADDRESS")

    async def test_signed_binding_keeps_expiry_revocation_and_identity_checks(self):
        peer_id = "peerDeviceA"
        record = signed_record(self.identity, peer_id)
        with self.assertRaises(BindingError) as raised:
            verify_record(
                record,
                namespace=NAMESPACE,
                fingerprint=self.identity.node_id,
                now=datetime.strptime(record["binding"]["issued_at"], "%Y-%m-%dT%H:%M:%SZ").replace(
                    tzinfo=timezone.utc
                )
                + timedelta(hours=25),
            )
        self.assertEqual(raised.exception.code, "EXPIRED_OR_INVALID_LIFETIME")

        expired_lease = copy.deepcopy(record)
        expired_lease["binding"]["address_leases"][0]["expires_at"] = record["binding"]["issued_at"]
        with self.assertRaises(BindingError) as raised:
            verify_record(expired_lease, namespace=NAMESPACE, fingerprint=self.identity.node_id)
        self.assertEqual(raised.exception.code, "EXPIRED_ADDRESS_LEASE")

        with self.assertRaises(BindingError) as raised:
            verify_record(record, namespace=NAMESPACE, fingerprint="00:00:00:00:00:00:00:00")
        self.assertEqual(raised.exception.code, "FINGERPRINT_MISMATCH")

        revoked = signed_record(self.identity, peer_id, revision=1, revoked=True)
        verified_revocation = verify_record(
            revoked,
            namespace=NAMESPACE,
            fingerprint=self.identity.node_id,
        )
        self.assertTrue(verified_revocation["revoked"])
        cache = BindingCache(NAMESPACE, self.identity.node_id)
        cache.apply([record])
        cache.apply([revoked])
        self.assertEqual(cache.records, [])

    async def test_private_remote_webrtc_direct_address_is_not_selected_for_outbound_dial(
        self,
    ):
        remote_identity = Identity.create()
        transport_peer_id = "12D3KooWTestTransportPeer"
        record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=transport_peer_id,
            addresses=[
                f"/ip4/192.168.1.20/udp/41000/webrtc-direct/certhash/"
                f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{transport_peer_id}",
                f"/ip4/192.0.2.1/udp/41000/webrtc-direct/certhash/"
                f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{transport_peer_id}",
            ],
            revision=0,
        )
        cache = BindingCache("mycelium:mainnet", remote_identity.node_id, self.store)
        cache.apply([record])
        self.node.transport_binding_caches[
            ("mycelium:mainnet", remote_identity.node_id)
        ] = cache
        self.node.libp2p_binding_lookup_at[remote_identity.node_id] = time.monotonic()
        self.node.libp2p_transport = FakeLibp2pTransport()
        self.node.signalling = FakeSignalling()

        addresses = await self.node._load_libp2p_addresses(remote_identity.node_id)

        self.assertEqual(addresses, [])
        self.assertEqual(self.node._resolve_libp2p_peer(transport_peer_id), remote_identity.node_id)

    async def test_public_ipv6_remote_webrtc_direct_address_is_selected_for_outbound_dial(
        self,
    ):
        remote_identity = Identity.create()
        transport_peer_id = "12D3KooWTestTransportPeer"
        address = (
            f"/ip6/2606:4700:4700::1111/udp/41000/webrtc-direct/certhash/"
            f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{transport_peer_id}"
        )
        record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=transport_peer_id,
            addresses=[address],
            revision=0,
        )
        cache = BindingCache("mycelium:mainnet", remote_identity.node_id, self.store)
        cache.apply([record])
        self.node.transport_binding_caches[
            ("mycelium:mainnet", remote_identity.node_id)
        ] = cache
        self.node.libp2p_binding_lookup_at[remote_identity.node_id] = time.monotonic()
        self.node.libp2p_transport = FakeLibp2pTransport()
        self.node.signalling = FakeSignalling()

        addresses = await self.node._load_libp2p_addresses(remote_identity.node_id)

        self.assertEqual(addresses, [(transport_peer_id, address)])

    async def test_only_the_configured_relay_is_selected_and_direct_addresses_come_first(
        self,
    ):
        remote_identity = Identity.create()
        transport_peer_id = "12D3KooWTestTransportPeer"
        relay_peer_id = "12D3KooWRelayPeer"
        configured_relay = f"/dns4/relay.example.test/tcp/443/tls/ws/p2p/{relay_peer_id}"
        allowed_relay_address = configured_relay + f"/p2p-circuit/webrtc/p2p/{transport_peer_id}"
        untrusted_relay_address = (
            f"/dns4/attacker.example.test/tcp/443/tls/ws/p2p/{relay_peer_id}"
            f"/p2p-circuit/webrtc/p2p/{transport_peer_id}"
        )
        direct_address = (
            f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/"
            f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{transport_peer_id}"
        )
        record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=transport_peer_id,
            addresses=[untrusted_relay_address, allowed_relay_address, direct_address],
            revision=0,
        )
        cache = BindingCache("mycelium:mainnet", remote_identity.node_id, self.store)
        cache.apply([record])
        self.node.transport_binding_caches[
            ("mycelium:mainnet", remote_identity.node_id)
        ] = cache
        self.node.libp2p_binding_lookup_at[remote_identity.node_id] = time.monotonic()
        self.node.libp2p_transport = FakeLibp2pTransport()
        self.node.libp2p_relay_multiaddr = configured_relay
        self.node.signalling = FakeSignalling()

        addresses = await self.node._load_libp2p_addresses(remote_identity.node_id)

        self.assertEqual(
            addresses,
            [
                (transport_peer_id, direct_address),
                (transport_peer_id, allowed_relay_address),
            ],
        )

    async def test_failed_direct_dial_uses_allowlisted_relay_as_fallback(self):
        remote_identity = Identity.create()
        transport_peer_id = "12D3KooWRemoteTransportPeer"
        relay_peer_id = "12D3KooWRelayPeer"
        configured_relay = (
            f"/dns4/relay.example.test/tcp/443/tls/ws/p2p/{relay_peer_id}"
        )
        relay_address = (
            configured_relay + f"/p2p-circuit/webrtc/p2p/{transport_peer_id}"
        )
        direct_address = (
            f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/"
            f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{transport_peer_id}"
        )
        record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=transport_peer_id,
            addresses=[relay_address, direct_address],
            revision=0,
        )
        cache = BindingCache("mycelium:mainnet", remote_identity.node_id, self.store)
        cache.apply([record])
        self.node.transport_binding_caches[
            ("mycelium:mainnet", remote_identity.node_id)
        ] = cache
        self.node.libp2p_binding_lookup_at[remote_identity.node_id] = time.monotonic()
        self.node.libp2p_peer_id = "12D3KooALocalTransportPeer"
        self.node.libp2p_relay_multiaddr = configured_relay
        self.node.signalling = FakeSignalling()

        class DirectThenRelayTransport(FakeLibp2pTransport):
            def __init__(self):
                self.attempts = []

            async def dial(self, transport_peer_id, address, mycelium_peer_id):
                self.attempts.append(address)
                if address == direct_address:
                    raise ConnectionError("simulated direct WebRTC failure")

        transport = DirectThenRelayTransport()
        self.node.libp2p_transport = transport

        self.assertIs(await self.node._try_libp2p_connection(remote_identity.node_id), True)
        self.assertEqual(transport.attempts, [direct_address, relay_address])

    async def test_relay_outage_uses_exponential_retry_backoff(self):
        remote_identity = Identity.create()
        transport_peer_id = "12D3KooWRemoteTransportPeer"
        relay_peer_id = "12D3KooWRelayPeer"
        configured_relay = (
            f"/dns4/relay.example.test/tcp/443/tls/ws/p2p/{relay_peer_id}"
        )
        relay_address = (
            configured_relay + f"/p2p-circuit/webrtc/p2p/{transport_peer_id}"
        )
        direct_address = (
            f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/"
            f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{transport_peer_id}"
        )
        record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=transport_peer_id,
            addresses=[relay_address, direct_address],
            revision=0,
        )
        cache = BindingCache("mycelium:mainnet", remote_identity.node_id, self.store)
        cache.apply([record])
        self.node.transport_binding_caches[
            ("mycelium:mainnet", remote_identity.node_id)
        ] = cache
        self.node.libp2p_binding_lookup_at[remote_identity.node_id] = time.monotonic()
        self.node.libp2p_peer_id = "12D3KooALocalTransportPeer"
        self.node.libp2p_relay_multiaddr = configured_relay
        self.node.signalling = FakeSignalling()

        class OutageThenRecoveryTransport(FakeLibp2pTransport):
            def __init__(self):
                self.attempts = []
                self.relay_available = False

            async def dial(self, peer, address, fingerprint):
                self.attempts.append(address)
                if address == direct_address:
                    raise ConnectionError("direct route unavailable")
                if not self.relay_available:
                    raise ConnectionError("relay temporarily unavailable")

        transport = OutageThenRecoveryTransport()
        self.node.libp2p_transport = transport

        self.assertIs(
            await self.node._try_libp2p_connection(remote_identity.node_id), False
        )
        failures, retry_at = self.node.libp2p_relay_retry[remote_identity.node_id]
        self.assertEqual(failures, 1)
        self.assertGreater(retry_at, time.monotonic())
        self.assertEqual(transport.attempts, [direct_address, relay_address])

        # After the first retry interval expires, another failure doubles
        # the delay to four seconds.
        self.node.libp2p_relay_retry[remote_identity.node_id] = (failures, 0.0)
        self.assertIs(
            await self.node._try_libp2p_connection(remote_identity.node_id), False
        )
        failures, retry_at = self.node.libp2p_relay_retry[remote_identity.node_id]
        self.assertEqual(failures, 2)
        self.assertGreaterEqual(retry_at - time.monotonic(), 3.9)

        # Direct dialing remains available, but the failed relay is skipped
        # during its next retry window.
        self.assertIs(
            await self.node._try_libp2p_connection(remote_identity.node_id), False
        )
        self.assertEqual(
            transport.attempts,
            [
                direct_address,
                relay_address,
                direct_address,
                relay_address,
                direct_address,
            ],
        )

        transport.relay_available = True
        self.node.libp2p_relay_retry[remote_identity.node_id] = (2, 0.0)
        self.assertIs(
            await self.node._try_libp2p_connection(remote_identity.node_id), True
        )
        self.assertEqual(
            transport.attempts,
            [
                direct_address,
                relay_address,
                direct_address,
                relay_address,
                direct_address,
                direct_address,
                relay_address,
            ],
        )
        self.assertNotIn(remote_identity.node_id, self.node.libp2p_relay_retry)

    async def test_failed_libp2p_dial_falls_back_to_aiortc_offer_when_local_mycelium_peer_is_elected(
        self,
    ):
        remote_identity = Identity.create()
        while self.identity.node_id >= remote_identity.node_id:
            remote_identity = Identity.create()
        remote_transport_peer_id = "12D3KooWRemoteTransportPeer"
        record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=remote_transport_peer_id,
            addresses=[
                f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/"
                f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{remote_transport_peer_id}"
            ],
            revision=0,
        )
        cache = BindingCache("mycelium:mainnet", remote_identity.node_id, self.store)
        cache.apply([record])
        self.node.transport_binding_caches[
            ("mycelium:mainnet", remote_identity.node_id)
        ] = cache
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

    async def test_failed_direct_and_relay_dials_fall_back_to_aiortc_offer(self):
        remote_identity = Identity.create()
        while self.identity.node_id >= remote_identity.node_id:
            remote_identity = Identity.create()
        transport_peer_id = "12D3KooWRemoteTransportPeer"
        relay_peer_id = "12D3KooWRelayPeer"
        configured_relay = (
            f"/dns4/relay.example.test/tcp/443/tls/ws/p2p/{relay_peer_id}"
        )
        relay_address = (
            configured_relay + f"/p2p-circuit/webrtc/p2p/{transport_peer_id}"
        )
        direct_address = (
            f"/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/"
            f"uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/{transport_peer_id}"
        )
        record = create_signed_record(
            remote_identity,
            namespace="mycelium:mainnet",
            peer_id=transport_peer_id,
            addresses=[relay_address, direct_address],
            revision=0,
        )
        cache = BindingCache("mycelium:mainnet", remote_identity.node_id, self.store)
        cache.apply([record])
        self.node.transport_binding_caches[
            ("mycelium:mainnet", remote_identity.node_id)
        ] = cache
        self.node.libp2p_binding_lookup_at[remote_identity.node_id] = time.monotonic()
        self.node.libp2p_peer_id = "12D3KooALocalTransportPeer"
        self.node.libp2p_relay_multiaddr = configured_relay
        self.node.signalling = FakeSignalling()
        self.node.online_peers = {remote_identity.node_id}

        class FailingDirectAndRelayTransport(FakeLibp2pTransport):
            def __init__(self):
                self.attempts = []

            async def dial(self, transport_peer_id, address, mycelium_peer_id):
                self.attempts.append(address)
                raise ConnectionError("simulated transport outage")

        transport = FailingDirectAndRelayTransport()
        self.node.libp2p_transport = transport
        self.node._create_offer = AsyncMock()

        await self.node.maintain_connections()

        self.assertEqual(transport.attempts, [direct_address, relay_address])
        self.node._create_offer.assert_awaited_once_with(remote_identity.node_id)

    async def test_libp2p_binding_publication_uses_public_address_and_correlated_discovery_results(
        self,
    ):
        signalling = FakeSignalling()
        self.node.signalling = signalling
        self.node.libp2p_transport = FakeLibp2pTransport()
        self.node.libp2p_peer_id = "12D3KooWEeCc1VjvjYaXAn68RJmSgGccyhqG5bNsRYSVq5o9pxAu"
        self.node.libp2p_addresses = [
            "/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/12D3KooWEeCc1VjvjYaXAn68RJmSgGccyhqG5bNsRYSVq5o9pxAu",
            "/ip6/2606:4700:4700::1111/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/12D3KooWEeCc1VjvjYaXAn68RJmSgGccyhqG5bNsRYSVq5o9pxAu",
            "/ip4/192.168.1.20/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/12D3KooWEeCc1VjvjYaXAn68RJmSgGccyhqG5bNsRYSVq5o9pxAu",
            "/ip4/192.0.2.1/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/12D3KooWEeCc1VjvjYaXAn68RJmSgGccyhqG5bNsRYSVq5o9pxAu",
        ]
        pending = asyncio.create_task(self.node._publish_libp2p_binding())
        await asyncio.sleep(0)
        get_request = signalling.messages[0]
        self.assertEqual(get_request["type"], "TRANSPORT_BINDING_GET")
        await self.node._handle_discovery_packet(
            {
                "type": "TRANSPORT_BINDING_RESULT",
                "request_id": get_request["request_id"],
                "ok": True,
                "records": [],
            }
        )
        for _ in range(10):
            if len(signalling.messages) > 1:
                break
            await asyncio.sleep(0)
        self.assertGreater(len(signalling.messages), 1, "binding publish request was not sent")
        publish_request = signalling.messages[1]
        self.assertEqual(publish_request["type"], "TRANSPORT_BINDING_PUBLISH")
        verified = verify_record(
            publish_request["record"],
            namespace="mycelium:mainnet",
            fingerprint=self.identity.node_id,
            highest_revision=-1,
        )
        self.assertEqual(verified["binding"]["peer_id"], self.node.libp2p_peer_id)
        self.assertEqual(
            [lease["address"] for lease in verified["binding"]["address_leases"]],
            self.node.libp2p_addresses[:2],
        )
        await self.node._handle_discovery_packet(
            {
                "type": "TRANSPORT_BINDING_RESULT",
                "request_id": publish_request["request_id"],
                "ok": True,
                "revision": 1,
            }
        )
        await pending
        self.assertEqual(self.store.get_setting("libp2p_binding_revision"), "1")

    async def test_get_is_explicit_verifies_and_caches_without_dialing_or_publishing(
        self,
    ):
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
        await self.node._handle_discovery_packet(
            {
                "type": "TRANSPORT_BINDING_RESULT",
                "request_id": request["request_id"],
                "ok": True,
                "records": [record],
            }
        )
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
        await self.node._handle_discovery_packet(
            {
                "type": "TRANSPORT_BINDING_RESULT",
                "request_id": request["request_id"],
                "ok": True,
                "records": [record],
            }
        )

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

    async def test_revisions_and_revocation_are_per_peer_id_and_persisted_atomically(
        self,
    ):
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
