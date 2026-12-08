from __future__ import annotations

import asyncio
import importlib.util
import stat
import tempfile
import unittest
from pathlib import Path

from .libp2p_transport import Libp2pPeerLink, Libp2pTransport
from .stream_framing import FrameDecoder


@unittest.skipUnless(
    importlib.util.find_spec("libp2p") and importlib.util.find_spec("trio"),
    "optional py-libp2p dependencies are not installed",
)
class FakeTransport:
    def __init__(self):
        self.loop = None

    async def _submit(self, operation, *, timeout=None):
        return await operation()


class FakeStream:
    def __init__(self):
        self.writes = []
        self.closed = False

    async def write(self, data):
        self.writes.append(data)

    async def close(self):
        self.closed = True


class Libp2pPeerLinkTests(unittest.IsolatedAsyncioTestCase):
    async def test_stale_link_cleanup_does_not_remove_replacement_session_state(self):
        peer_id = "MYCELIUM-REMOTE"
        transport = FakeTransport()
        old_link = Libp2pPeerLink(transport, peer_id, FakeStream(), outgoing=False)
        new_link = Libp2pPeerLink(transport, peer_id, FakeStream(), outgoing=True)

        class FakeNode:
            def __init__(self):
                self.links = {peer_id: new_link}
                self.authenticated = {peer_id}
                self.remote_keys = {peer_id: "verified-public-key"}
                self.feed_sync_started = {peer_id}
                self.feed_syncs = {}
                self.rate_windows = {peer_id: []}
                self.find_rate_windows = {peer_id: []}
                self.libp2p_direct_wait_until = {peer_id: 123.0}

        node = FakeNode()
        old_link.node = node

        old_link._cleanup_node()

        self.assertIs(node.links[peer_id], new_link)
        self.assertIn(peer_id, node.authenticated)
        self.assertEqual(node.remote_keys[peer_id], "verified-public-key")
        self.assertIn(peer_id, node.feed_sync_started)
        self.assertIn(peer_id, node.rate_windows)
        self.assertIn(peer_id, node.find_rate_windows)
        self.assertIn(peer_id, node.libp2p_direct_wait_until)

    async def test_send_uses_the_shared_length_prefixed_packet_format(self):
        transport = FakeTransport()
        stream = FakeStream()
        link = Libp2pPeerLink(transport, "MYCELIUM-REMOTE", stream, outgoing=True)

        await link.send('{"type":"HELLO"}')

        decoder = FrameDecoder()
        self.assertEqual(decoder.feed(stream.writes[0]), [b'{"type":"HELLO"}'])
        decoder.finish()
        await link.close()
        self.assertTrue(stream.closed)

    async def test_concurrent_sends_are_serialized_on_the_trio_stream(self):
        class ConcurrentFakeStream(FakeStream):
            def __init__(self):
                super().__init__()
                self.active_writers = 0
                self.max_active_writers = 0

            async def write(self, data):
                self.active_writers += 1
                self.max_active_writers = max(
                    self.max_active_writers, self.active_writers
                )
                await asyncio.sleep(0.01)
                self.writes.append(data)
                self.active_writers -= 1

        stream = ConcurrentFakeStream()
        link = Libp2pPeerLink(FakeTransport(), "MYCELIUM-REMOTE", stream, outgoing=True)

        await asyncio.gather(
            link.send('{"type":"HELLO"}'),
            link.send('{"type":"PROFILE_REQUEST"}'),
            link.send('{"type":"PROFILE_UPDATE"}'),
            link.send('{"type":"POST_REQUEST"}'),
        )

        self.assertEqual(stream.max_active_writers, 1)
        self.assertEqual(len(stream.writes), 4)


class Libp2pTransportLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_configured_relay_registers_private_dialer_without_client_reservations(
        self,
    ):
        import ssl

        with tempfile.TemporaryDirectory() as directory:
            transport = Libp2pTransport(
                Path(directory),
                "127.0.0.1",
                0,
                on_link=lambda peer_id, link: None,
                on_message=lambda peer_id, raw, link: None,
                resolve_peer=lambda transport_peer_id: None,
                get_local_binding=lambda: None,
                verify_remote_binding=lambda transport_peer_id, record, expected: (
                    expected or "00:00:00:00:00:00:00:00"
                ),
                relay_multiaddr=(
                    "/dns4/relay.example.test/tcp/443/tls/ws/"
                    "p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie"
                ),
            )
            await transport.start()
            self.assertIsNotNone(transport._private_dialer)
            relay_transport = transport._private_dialer._relay_transport
            self.assertFalse(relay_transport.config.enable_client)
            registered = transport._host.get_network().transport_manager._transports
            self.assertIn(
                "MyceliumWebRTCPrivateDialer",
                {type(item).__name__ for item in registered},
            )
            websocket = next(
                item
                for item in registered
                if type(item).__name__ == "WebsocketTransport"
            )
            tls_context = websocket._config.tls_client_config
            self.assertEqual(tls_context.verify_mode, ssl.CERT_REQUIRED)
            self.assertTrue(tls_context.check_hostname)
            await transport.stop()

    async def test_cancelling_asyncio_submit_cancels_the_trio_operation(self):
        import trio

        with tempfile.TemporaryDirectory() as directory:
            transport = Libp2pTransport(
                Path(directory),
                "127.0.0.1",
                0,
                on_link=lambda peer_id, link: None,
                on_message=lambda peer_id, raw, link: None,
                resolve_peer=lambda transport_peer_id: None,
                get_local_binding=lambda: None,
                verify_remote_binding=lambda transport_peer_id, record, expected: (
                    expected or "00:00:00:00:00:00:00:00"
                ),
            )
            await transport.start()
            started = asyncio.Event()
            cancelled = asyncio.Event()

            async def operation():
                transport.loop.call_soon_threadsafe(started.set)
                try:
                    await trio.sleep_forever()
                finally:
                    transport.loop.call_soon_threadsafe(cancelled.set)

            try:
                task = asyncio.create_task(transport._submit(operation))
                await asyncio.wait_for(started.wait(), timeout=2)
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
                await asyncio.wait_for(cancelled.wait(), timeout=2)
            finally:
                await transport.stop()

    async def test_guest_runtime_starts_and_stops_with_a_persistent_direct_identity(
        self,
    ):
        with tempfile.TemporaryDirectory() as directory:
            links = []
            transport = Libp2pTransport(
                Path(directory),
                "127.0.0.1",
                0,
                on_link=lambda peer_id, link: links.append((peer_id, link)),
                on_message=lambda peer_id, raw, link: None,
                resolve_peer=lambda transport_peer_id: None,
                get_local_binding=lambda: None,
                verify_remote_binding=lambda transport_peer_id, record, expected: (
                    expected or "00:00:00:00:00:00:00:00"
                ),
            )
            peer_id, addresses = await transport.start()
            self.assertTrue(addresses)
            registered_protocols = {
                str(protocol) for protocol in transport._host.get_mux().get_protocols()
            }
            self.assertIn("/mycelium/peer-session/1.0.0", registered_protocols)
            self.assertIn("/ipfs/id/1.0.0", registered_protocols)
            self.assertEqual(
                stat.S_IMODE((Path(directory) / "libp2p-ed25519.key").stat().st_mode),
                0o600,
            )
            self.assertEqual(stat.S_IMODE(Path(directory).stat().st_mode), 0o700)
            self.assertTrue(
                any(
                    "/webrtc-direct/" in address and address.endswith("/p2p/" + peer_id)
                    for address in addresses
                )
            )
            await transport.stop()

            restarted = Libp2pTransport(
                Path(directory),
                "127.0.0.1",
                0,
                on_link=lambda peer_id, link: links.append((peer_id, link)),
                on_message=lambda peer_id, raw, link: None,
                resolve_peer=lambda transport_peer_id: None,
                get_local_binding=lambda: None,
                verify_remote_binding=lambda transport_peer_id, record, expected: (
                    expected or "00:00:00:00:00:00:00:00"
                ),
            )
            restarted_peer_id, _ = await restarted.start()
            self.assertEqual(restarted_peer_id, peer_id)
            await restarted.stop()


class Libp2pPrivateDialCoordinationTests(unittest.IsolatedAsyncioTestCase):
    async def _make_transport(self, directory: str) -> Libp2pTransport:
        return Libp2pTransport(
            Path(directory),
            "127.0.0.1",
            0,
            on_link=lambda peer_id, link: None,
            on_message=lambda peer_id, raw, link: None,
            resolve_peer=lambda transport_peer_id: None,
            get_local_binding=lambda: None,
            verify_remote_binding=lambda transport_peer_id, record, expected: (
                expected or "00:00:00:00:00:00:00:00"
            ),
            relay_multiaddr=(
                "/dns4/relay.example.test/tcp/443/tls/ws/"
                "p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie"
            ),
        )

    async def test_duplicate_waiters_do_not_occupy_global_dial_slots(self):
        import trio

        with tempfile.TemporaryDirectory() as directory:
            transport = await self._make_transport(directory)

            class FakeConnection:
                def __init__(self, peer_id):
                    self.peer_id = peer_id
                    self.is_closed = False
                    self.closed = False

                async def close(self):
                    self.is_closed = True
                    self.closed = True

            class FakeSwarm:
                def __init__(self):
                    self.connections = {}

                def get_connections(self, peer_id):
                    return self.connections.get(peer_id, [])

                async def add_conn(self, connection, direction):
                    self.connections.setdefault(connection.peer_id, []).append(
                        connection
                    )

            async def scenario():
                peer_a_started = trio.Event()
                peer_b_started = trio.Event()
                release_peer_a = trio.Event()
                dial_counts = {}

                class FakeDialer:
                    async def dial(self, address):
                        dial_counts[address] = dial_counts.get(address, 0) + 1
                        if address == "peer-a":
                            peer_a_started.set()
                            await release_peer_a.wait()
                        else:
                            peer_b_started.set()
                        return FakeConnection(address)

                transport._host = type(
                    "FakeHost", (), {"get_network": lambda self: swarm}
                )()
                transport._private_dialer = FakeDialer()
                transport._dial_locks = {}
                transport._dial_semaphore = trio.Semaphore(2)
                swarm = FakeSwarm()

                async with trio.open_nursery() as nursery:
                    nursery.start_soon(
                        transport._with_peer_dial_lock,
                        "peer-a",
                        lambda: transport._ensure_private_connection(
                            "peer-a", "peer-a"
                        ),
                    )
                    await peer_a_started.wait()
                    for _ in range(3):
                        nursery.start_soon(
                            transport._with_peer_dial_lock,
                            "peer-a",
                            lambda: transport._ensure_private_connection(
                                "peer-a", "peer-a"
                            ),
                        )
                    await trio.sleep(0.01)
                    nursery.start_soon(
                        transport._with_peer_dial_lock,
                        "peer-b",
                        lambda: transport._ensure_private_connection(
                            "peer-b", "peer-b"
                        ),
                    )
                    with trio.fail_after(1):
                        await peer_b_started.wait()
                    release_peer_a.set()

                return dial_counts

            dial_counts = trio.run(scenario)
            self.assertEqual(dial_counts, {"peer-a": 1, "peer-b": 1})

    async def test_simultaneous_dials_respect_peer_deduplication_and_global_limit(self):
        import trio

        with tempfile.TemporaryDirectory() as directory:
            transport = await self._make_transport(directory)

            class FakeConnection:
                def __init__(self, peer_id):
                    self.peer_id = peer_id
                    self.is_closed = False

                async def close(self):
                    self.is_closed = True

            class FakeSwarm:
                def __init__(self):
                    self.connections = {}

                def get_connections(self, peer_id):
                    return self.connections.get(peer_id, [])

                async def add_conn(self, connection, direction):
                    self.connections.setdefault(connection.peer_id, []).append(
                        connection
                    )

            async def scenario():
                peer_count = 40
                duplicate_waiters = 25
                dial_counts = {}
                active = 0
                max_active = 0

                class FakeDialer:
                    async def dial(self, address):
                        nonlocal active, max_active
                        dial_counts[address] = dial_counts.get(address, 0) + 1
                        active += 1
                        max_active = max(max_active, active)
                        await trio.sleep(0.005)
                        active -= 1
                        return FakeConnection(address)

                swarm = FakeSwarm()
                transport._host = type(
                    "FakeHost", (), {"get_network": lambda self: swarm}
                )()
                transport._private_dialer = FakeDialer()
                transport._dial_locks = {}
                transport._dial_semaphore = trio.Semaphore(5)

                async def dial(peer_id):
                    await transport._with_peer_dial_lock(
                        peer_id,
                        lambda: transport._ensure_private_connection(peer_id, peer_id),
                    )

                async with trio.open_nursery() as nursery:
                    for peer_number in range(peer_count):
                        peer_id = f"peer-{peer_number}"
                        for _ in range(duplicate_waiters):
                            nursery.start_soon(dial, peer_id)

                return dial_counts, max_active, swarm.connections

            dial_counts, max_active, connections = trio.run(scenario)
            self.assertEqual(len(dial_counts), 40)
            self.assertTrue(all(count == 1 for count in dial_counts.values()))
            self.assertGreater(max_active, 1)
            self.assertLessEqual(max_active, 5)
            self.assertEqual(len(connections), 40)

    async def test_connection_is_closed_if_swarm_registration_fails(self):
        import trio

        with tempfile.TemporaryDirectory() as directory:
            transport = await self._make_transport(directory)

            class FakeConnection:
                peer_id = "peer-a"
                is_closed = False

                def __init__(self):
                    self.closed = False

                async def close(self):
                    self.closed = True
                    self.is_closed = True

            connection = FakeConnection()

            class FakeSwarm:
                def get_connections(self, peer_id):
                    return []

                async def add_conn(self, muxed_connection, direction):
                    raise RuntimeError("simulated registration failure")

            class FakeDialer:
                async def dial(self, address):
                    return connection

            async def scenario():
                transport._host = type(
                    "FakeHost", (), {"get_network": lambda self: FakeSwarm()}
                )()
                transport._private_dialer = FakeDialer()
                transport._dial_locks = {}
                transport._dial_semaphore = trio.Semaphore(1)
                await transport._with_peer_dial_lock(
                    "peer-a",
                    lambda: transport._ensure_private_connection("peer-a", "peer-a"),
                )

            with self.assertRaisesRegex(RuntimeError, "registration failure"):
                trio.run(scenario)
            self.assertTrue(connection.closed)


if __name__ == "__main__":
    unittest.main()
