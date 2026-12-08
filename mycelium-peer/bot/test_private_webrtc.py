from __future__ import annotations

import os
import unittest
from unittest.mock import patch

import trio
from libp2p.crypto.ed25519 import create_new_key_pair
from libp2p.peer.id import ID
from libp2p.peer.peerinfo import PeerInfo
from libp2p.relay.circuit_v2.config import RelayConfig, RelayRole
from libp2p.relay.circuit_v2.pb.circuit_pb2 import HopMessage
from libp2p.relay.circuit_v2.protocol_buffer import StatusCode
from libp2p.relay.circuit_v2.transport import CircuitV2Transport
from libp2p.transport.webrtc.exceptions import WebRTCConnectionError
from multiaddr import Multiaddr

from .private_webrtc import MyceliumWebRTCPrivateDialer, install_private_webrtc_dialer

RELAY_PEER_ID = "12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie"
REMOTE_PEER_ID = "12D3KooWSAMBLoDJYpkNiMBZQU4nPWKEVgVSSy766bNDxHMYKArF"
RELAY_ADDRESS = (
    f"/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/{RELAY_PEER_ID}"
    f"/p2p-circuit/webrtc/p2p/{REMOTE_PEER_ID}"
)


class FakeConnection:
    def __init__(self):
        self.closed = False

    async def close(self):
        self.closed = True


class FakeRelayTransport:
    def __init__(self, relay_raw, on_dial=None):
        self.relay_raw = relay_raw
        self.on_dial = on_dial
        self.attempts = 0

    async def dial(self, address):
        self.attempts += 1
        if self.on_dial is not None:
            return await self.on_dial(address)
        return self.relay_raw


class FakePrivateRelayDialer:
    def __init__(self, peer_raw, on_dial=None):
        self.peer_raw = peer_raw
        self.on_dial = on_dial

    async def dial_peer_info(self, peer_info, *, relay_info):
        if self.on_dial is not None:
            return await self.on_dial(peer_info, relay_info=relay_info)
        return self.peer_raw


class FakeTransportManager:
    def __init__(self, relay_transport):
        self.relay_transport = relay_transport

    def transport_for_dialing(self, address):
        return self.relay_transport


class FakeNetwork:
    def __init__(self, relay_transport):
        self.transport_manager = FakeTransportManager(relay_transport)


class FakeHost:
    def __init__(
        self,
        private_key,
        relay_transport,
        on_target_upgrade=None,
        on_relay_upgrade=None,
    ):
        self.private_key = private_key
        self.network = FakeNetwork(relay_transport)
        self.on_target_upgrade = on_target_upgrade
        self.on_relay_upgrade = on_relay_upgrade
        self.upgrade_calls = 0

    def get_private_key(self):
        return self.private_key

    def get_network(self):
        return self.network

    async def upgrade_outbound_connection(self, raw_connection, peer_id):
        self.upgrade_calls += 1
        if self.upgrade_calls == 1:
            if self.on_relay_upgrade is not None:
                return await self.on_relay_upgrade(raw_connection, peer_id)
            return FakeConnection()
        if self.on_target_upgrade is not None:
            return await self.on_target_upgrade(raw_connection, peer_id)
        raise RuntimeError("simulated target connection upgrade failure")


async def make_dialer(
    on_target_upgrade=None,
    on_relay_dial=None,
    on_relay_upgrade=None,
    on_relay_transport_dial=None,
):
    key_pair = create_new_key_pair()
    relay_raw = FakeConnection()
    peer_raw = FakeConnection()
    relay_transport = FakeRelayTransport(relay_raw, on_relay_transport_dial)
    host = FakeHost(
        key_pair.private_key, relay_transport, on_target_upgrade, on_relay_upgrade
    )
    dialer = MyceliumWebRTCPrivateDialer(private_key=key_pair.private_key, host=host)
    dialer._relay_transport = FakePrivateRelayDialer(peer_raw, on_relay_dial)

    async def fake_ensure_bridge():
        return object()

    dialer._ensure_bridge = fake_ensure_bridge
    return dialer, host, relay_raw, peer_raw


class MyceliumWebRTCPrivateDialerTests(unittest.TestCase):
    def test_failed_target_upgrade_closes_raw_relay_connection(self):
        async def scenario():
            dialer, host, relay_raw, peer_raw = await make_dialer()
            with self.assertRaises(WebRTCConnectionError):
                await dialer.dial(Multiaddr(RELAY_ADDRESS))
            self.assertEqual(host.upgrade_calls, 2)
            self.assertTrue(peer_raw.closed)
            self.assertFalse(relay_raw.closed)

        trio.run(scenario)

    def test_cancelled_target_upgrade_closes_raw_relay_connection(self):
        async def scenario():
            target_upgrade_started = trio.Event()

            async def block_target_upgrade(raw_connection, peer_id):
                target_upgrade_started.set()
                await trio.sleep_forever()

            dialer, host, relay_raw, peer_raw = await make_dialer(block_target_upgrade)
            async with trio.open_nursery() as nursery:
                nursery.start_soon(dialer.dial, Multiaddr(RELAY_ADDRESS))
                await target_upgrade_started.wait()
                nursery.cancel_scope.cancel()

            self.assertEqual(host.upgrade_calls, 2)
            self.assertTrue(peer_raw.closed)
            self.assertFalse(relay_raw.closed)

        trio.run(scenario)

    def test_hop_connect_rejection_closes_attempt_stream_and_stops_dial(self):
        async def scenario():
            hop_stream = FakeConnection()

            async def reject_connect(peer_info, *, relay_info):
                await hop_stream.close()
                raise ConnectionError("relay rejected HOP CONNECT")

            dialer, host, relay_raw, peer_raw = await make_dialer(
                on_relay_dial=reject_connect
            )
            with self.assertRaises(WebRTCConnectionError):
                await dialer.dial(Multiaddr(RELAY_ADDRESS))

            self.assertTrue(hop_stream.closed)
            self.assertEqual(host.upgrade_calls, 1)
            self.assertFalse(peer_raw.closed)
            self.assertFalse(relay_raw.closed)

        trio.run(scenario)

    def test_hop_connect_timeout_closes_attempt_stream_and_stops_dial(self):
        async def scenario():
            hop_stream = FakeConnection()

            async def time_out_connect(peer_info, *, relay_info):
                try:
                    with trio.fail_after(0.01):
                        await trio.sleep_forever()
                finally:
                    await hop_stream.close()

            dialer, host, relay_raw, peer_raw = await make_dialer(
                on_relay_dial=time_out_connect
            )
            with self.assertRaises(WebRTCConnectionError):
                await dialer.dial(Multiaddr(RELAY_ADDRESS))

            self.assertTrue(hop_stream.closed)
            self.assertEqual(host.upgrade_calls, 1)
            self.assertFalse(peer_raw.closed)
            self.assertFalse(relay_raw.closed)

        trio.run(scenario)

    def test_cancellation_waits_for_hop_cleanup_then_closes_returned_raw_connection(
        self,
    ):
        async def scenario():
            hop_started = trio.Event()
            allow_hop_to_finish = trio.Event()

            async def complete_after_cancellation(peer_info, *, relay_info):
                hop_started.set()
                await allow_hop_to_finish.wait()
                return peer_raw

            async def checkpoint_target_upgrade(raw_connection, peer_id):
                await trio.lowlevel.checkpoint()
                return FakeConnection()

            dialer, host, relay_raw, peer_raw = await make_dialer(
                on_target_upgrade=checkpoint_target_upgrade,
                on_relay_dial=complete_after_cancellation,
            )
            async with trio.open_nursery() as nursery:
                nursery.start_soon(dialer.dial, Multiaddr(RELAY_ADDRESS))
                await hop_started.wait()
                nursery.cancel_scope.cancel()
                # The dialer's shield keeps the HOP operation alive until it
                # returns; cancellation is then handled by dial() cleanup.
                allow_hop_to_finish.set()

            self.assertEqual(host.upgrade_calls, 2)
            self.assertTrue(peer_raw.closed)
            self.assertFalse(relay_raw.closed)

        trio.run(scenario)

    def test_relay_outage_can_be_retried_after_transport_recovers(self):
        async def scenario():
            attempts = 0

            async def relay_dial(address):
                nonlocal attempts
                attempts += 1
                if attempts == 1:
                    raise ConnectionError("simulated relay outage")
                return relay_raw

            async def fail_target_upgrade(raw_connection, peer_id):
                raise RuntimeError("stop after successful HOP setup")

            dialer, host, relay_raw, peer_raw = await make_dialer(
                on_target_upgrade=fail_target_upgrade,
                on_relay_transport_dial=relay_dial,
            )
            with self.assertRaises(WebRTCConnectionError):
                await dialer.dial(Multiaddr(RELAY_ADDRESS))
            self.assertFalse(relay_raw.closed)
            self.assertEqual(host.upgrade_calls, 0)

            # The next attempt is independent: a recovered relay is dialed
            # again rather than being permanently suppressed by the failure.
            with self.assertRaises(WebRTCConnectionError):
                await dialer.dial(Multiaddr(RELAY_ADDRESS))
            self.assertEqual(attempts, 2)
            self.assertEqual(host.upgrade_calls, 2)
            self.assertTrue(peer_raw.closed)

        trio.run(scenario)

    def test_cancellation_during_relay_socket_dial_propagates(self):
        async def scenario():
            dial_started = trio.Event()

            async def block_relay_dial(address):
                dial_started.set()
                await trio.sleep_forever()

            dialer, host, relay_raw, peer_raw = await make_dialer(
                on_relay_transport_dial=block_relay_dial,
            )
            async with trio.open_nursery() as nursery:
                nursery.start_soon(dialer.dial, Multiaddr(RELAY_ADDRESS))
                await dial_started.wait()
                nursery.cancel_scope.cancel()

            self.assertEqual(host.upgrade_calls, 0)
            self.assertFalse(relay_raw.closed)
            self.assertFalse(peer_raw.closed)

        trio.run(scenario)

    def test_cancellation_during_relay_socket_upgrade_closes_raw_socket(self):
        async def scenario():
            upgrade_started = trio.Event()

            async def block_relay_upgrade(raw_connection, peer_id):
                upgrade_started.set()
                await trio.sleep_forever()

            dialer, host, relay_raw, peer_raw = await make_dialer(
                on_relay_upgrade=block_relay_upgrade,
            )
            async with trio.open_nursery() as nursery:
                nursery.start_soon(dialer.dial, Multiaddr(RELAY_ADDRESS))
                await upgrade_started.wait()
                nursery.cancel_scope.cancel()

            self.assertEqual(host.upgrade_calls, 1)
            self.assertTrue(relay_raw.closed)
            self.assertFalse(peer_raw.closed)


class PrivateWebRTCInstallerTests(unittest.TestCase):
    def test_configured_relay_ca_is_used_for_websocket_tls(self):
        class FakeTransportManager:
            def add_transport(self, transport):
                pass

        class FakeNetwork:
            def __init__(self):
                self.transport_manager = FakeTransportManager()
                self.upgrader = object()
                self.background_nursery = object()

        class FakeHost:
            def __init__(self):
                self.network = FakeNetwork()

            def get_network(self):
                return self.network

            def get_private_key(self):
                return create_new_key_pair().private_key

            def get_peerstore(self):
                return object()

        with (
            patch.dict(
                os.environ, {"MYCELIUM_LIBP2P_RELAY_CA_FILE": "/tmp/test-relay-ca.pem"}
            ),
            patch("ssl.create_default_context") as create_context,
        ):
            install_private_webrtc_dialer(FakeHost())

        create_context.assert_called_once_with(cafile="/tmp/test-relay-ca.pem")


class FakePeerStore:
    def addrs(self, peer_id):
        return []


class FakeHopHost:
    def __init__(self, stream):
        self.stream = stream
        self.peerstore = FakePeerStore()

    def get_peerstore(self):
        return self.peerstore

    async def connect(self, peer_info):
        return None

    async def new_stream(self, peer_id, protocols):
        return self.stream


class CircuitV2HopCleanupTests(unittest.TestCase):
    def make_transport(self):
        stream = FakeConnection()
        host = FakeHopHost(stream)
        transport = CircuitV2Transport(host, None, RelayConfig(roles=RelayRole(0)))
        relay_id = ID.from_string(RELAY_PEER_ID)
        remote_id = ID.from_string(REMOTE_PEER_ID)
        relay_info = PeerInfo(
            relay_id,
            [
                Multiaddr(
                    f"/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/{RELAY_PEER_ID}"
                )
            ],
        )
        destination = PeerInfo(
            remote_id,
            [Multiaddr(f"/p2p/{RELAY_PEER_ID}/p2p-circuit/p2p/{REMOTE_PEER_ID}")],
        )
        return transport, stream, destination, relay_info

    def test_real_circuit_transport_closes_stream_after_hop_rejection(self):
        async def scenario():
            transport, stream, destination, relay_info = self.make_transport()
            denied = HopMessage(status=int(StatusCode.PERMISSION_DENIED))
            with (
                patch(
                    "libp2p.relay.circuit_v2.transport.write_delimited_msg",
                    new=unittest.mock.AsyncMock(),
                ),
                patch(
                    "libp2p.relay.circuit_v2.transport.read_delimited_msg",
                    new=unittest.mock.AsyncMock(return_value=denied),
                ),
                self.assertRaises(ConnectionError),
            ):
                await transport.dial_peer_info(destination, relay_info=relay_info)
            self.assertTrue(stream.closed)

        trio.run(scenario)

    def test_real_circuit_transport_closes_stream_after_hop_response_timeout(self):
        async def scenario():
            transport, stream, destination, relay_info = self.make_transport()

            async def no_response(*args, **kwargs):
                await trio.sleep_forever()

            with (
                patch(
                    "libp2p.relay.circuit_v2.transport.write_delimited_msg",
                    new=unittest.mock.AsyncMock(),
                ),
                patch(
                    "libp2p.relay.circuit_v2.transport.read_delimited_msg",
                    new=no_response,
                ),
                patch(
                    "libp2p.relay.circuit_v2.transport.STREAM_READ_TIMEOUT",
                    0.01,
                ),
                self.assertRaises(ConnectionError),
            ):
                await transport.dial_peer_info(destination, relay_info=relay_info)
            self.assertTrue(stream.closed)

        trio.run(scenario)


if __name__ == "__main__":
    unittest.main()
