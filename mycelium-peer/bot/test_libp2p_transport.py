from __future__ import annotations

import importlib.util
import stat
import tempfile
import unittest
from pathlib import Path

from .libp2p_transport import Libp2pPeerLink, Libp2pTransport
from .stream_framing import FrameDecoder


@unittest.skipUnless(importlib.util.find_spec("libp2p") and importlib.util.find_spec("trio"),
                     "optional py-libp2p dependencies are not installed")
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


class Libp2pTransportLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_guest_runtime_starts_and_stops_with_a_persistent_direct_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            links = []
            transport = Libp2pTransport(
                Path(directory), "127.0.0.1", 0,
                on_link=lambda peer_id, link: links.append((peer_id, link)),
                on_message=lambda peer_id, raw, link: None,
                resolve_peer=lambda transport_peer_id: None,
            )
            peer_id, addresses = await transport.start()
            self.assertTrue(addresses)
            registered_protocols = {str(protocol) for protocol in transport._host.get_mux().get_protocols()}
            self.assertIn("/mycelium/peer-session/1.0.0", registered_protocols)
            self.assertIn("/ipfs/id/1.0.0", registered_protocols)
            self.assertEqual(stat.S_IMODE((Path(directory) / "libp2p-ed25519.key").stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(Path(directory).stat().st_mode), 0o700)
            self.assertTrue(any(
                "/webrtc-direct/" in address and address.endswith("/p2p/" + peer_id)
                for address in addresses
            ))
            await transport.stop()

            restarted = Libp2pTransport(
                Path(directory), "127.0.0.1", 0,
                on_link=lambda peer_id, link: links.append((peer_id, link)),
                on_message=lambda peer_id, raw, link: None,
                resolve_peer=lambda transport_peer_id: None,
            )
            restarted_peer_id, _ = await restarted.start()
            self.assertEqual(restarted_peer_id, peer_id)
            await restarted.stop()


if __name__ == "__main__":
    unittest.main()
