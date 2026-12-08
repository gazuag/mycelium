"""Loopback test harness for the asyncio/Trio py-libp2p adapter."""
import asyncio
import tempfile
from pathlib import Path
from bot.libp2p_transport import Libp2pTransport
from bot.protocol import Identity
from bot.transport_binding import create_signed_record, verify_record

async def main():
    received = asyncio.Queue()
    def on_message(peer_id, raw, link):
        received.put_nowait((peer_id, raw, link))
    with tempfile.TemporaryDirectory() as directory:
        identity = Identity.create()
        local_binding = None

        def verify_remote(transport_peer_id, record, expected_fingerprint):
            fingerprint = record.get("binding", {}).get("mycelium_fingerprint")
            verified = verify_record(
                record, namespace="mycelium:mainnet",
                fingerprint=fingerprint, address_policy="any",
            )
            if verified["binding"]["peer_id"] != transport_peer_id:
                raise ValueError("signed binding does not match the transport Peer ID")
            if expected_fingerprint and expected_fingerprint != fingerprint:
                raise ValueError("signed binding does not match the expected fingerprint")
            return fingerprint

        transport = Libp2pTransport(
            Path(directory), "127.0.0.1", 0,
            on_link=lambda peer_id, link: print("LINK", peer_id, flush=True),
            on_message=on_message,
            resolve_peer=lambda transport_peer_id: None,
            get_local_binding=lambda: local_binding,
            verify_remote_binding=verify_remote,
        )
        peer_id, addresses = await transport.start()
        local_binding = create_signed_record(
            identity, namespace="mycelium:mainnet",
            peer_id=peer_id, addresses=addresses, revision=0,
        )
        print("READY", peer_id, *addresses, flush=True)
        remote_peer, raw, link = await asyncio.wait_for(received.get(), 60)
        print("RECEIVED", remote_peer, raw, flush=True)
        await link.send(raw)
        print("ECHO_SENT", flush=True)
        await asyncio.sleep(1)
        await transport.stop()
        print("STOPPED", flush=True)

asyncio.run(main())
