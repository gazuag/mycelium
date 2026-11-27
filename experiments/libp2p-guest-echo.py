"""Loopback test harness for the asyncio/Trio py-libp2p adapter."""
import asyncio
import tempfile
from pathlib import Path
from bot.libp2p_transport import Libp2pTransport

async def main():
    received = asyncio.Queue()
    def on_message(peer_id, raw, link):
        received.put_nowait((peer_id, raw, link))
    with tempfile.TemporaryDirectory() as directory:
        transport = Libp2pTransport(
            Path(directory), "127.0.0.1", 0,
            on_link=lambda peer_id, link: print("LINK", peer_id, flush=True),
            on_message=on_message,
            # Test-only mapping: production uses the verified binding cache.
            resolve_peer=lambda transport_peer_id: "MYCELIUM-BROWSER-TEST",
        )
        peer_id, addresses = await transport.start()
        print("READY", peer_id, *addresses, flush=True)
        remote_peer, raw, link = await asyncio.wait_for(received.get(), 60)
        print("RECEIVED", remote_peer, raw, flush=True)
        await link.send(raw)
        print("ECHO_SENT", flush=True)
        await asyncio.sleep(1)
        await transport.stop()
        print("STOPPED", flush=True)

asyncio.run(main())
