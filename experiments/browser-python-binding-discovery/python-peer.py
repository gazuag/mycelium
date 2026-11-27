"""Run the real optional PeerNode against an isolated discovery WebSocket."""
import asyncio
import json
import ssl
import sys
from pathlib import Path

# Reuse the repository's pinned discovery WebSocket dependency without changing
# the isolated py-libp2p experiment environment.
server_site = Path(__file__).resolve().parents[2] / "mycelium-server/.venv/lib/python3.11/site-packages"
sys.path.append(str(server_site))
import websockets

from bot.peer import PeerNode
from bot.protocol import Identity
from bot.store import PeerStore

async def main():
    signal_url = sys.argv[1]
    data_dir = Path(sys.argv[2])
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    identity = Identity.create()
    store = PeerStore(data_dir / "peer.sqlite3")
    node = PeerNode(
        identity,
        store,
        mode="social",
        libp2p_enabled=True,
        libp2p_data_dir=data_dir / "transport",
        libp2p_listen_host="127.0.0.1",
        libp2p_port=0,
        # Deliberately advertise a test address. No dial is attempted.
        libp2p_advertise_ip="8.8.8.8",
    )
    socket = None
    reader = None
    try:
        await node._start_libp2p_transport()
        socket = await websockets.connect(
            signal_url,
            ssl=ssl._create_unverified_context(),
            ping_interval=None,
            max_size=1_048_576,
        )
        node.signalling = socket
        await socket.send(json.dumps({"type": "register", "id": identity.node_id}))

        async def receive():
            async for raw in socket:
                try:
                    message = json.loads(raw)
                except (TypeError, json.JSONDecodeError):
                    continue
                await node._handle_discovery_packet(message)

        reader = asyncio.create_task(receive())
        await node._publish_libp2p_binding()
        await node._publish_libp2p_binding()
        records = await node.get_transport_bindings("mycelium:mainnet")
        own_record = next(record for record in records if record["binding"]["peer_id"] == node.libp2p_peer_id)
        print("READY " + json.dumps({
            "fingerprint": identity.node_id,
            "peerId": node.libp2p_peer_id,
            "address": own_record["binding"]["address_leases"][0]["address"],
            "revision": own_record["binding"]["revision"],
            "recordCount": len(records),
        }), flush=True)

        command = await asyncio.to_thread(sys.stdin.readline)
        parts = command.strip().split()
        if len(parts) != 2 or parts[0] != "LOOKUP":
            raise ValueError("Expected LOOKUP <fingerprint>")
        remote_fingerprint = parts[1]
        node.libp2p_binding_lookup_at.pop(remote_fingerprint, None)
        remote_records = await node.get_transport_bindings(
            "mycelium:mainnet", fingerprint=remote_fingerprint
        )
        addresses = await node._load_libp2p_addresses(remote_fingerprint)
        transport_peer_ids = [record["binding"]["peer_id"] for record in remote_records]
        mapped = {
            peer_id: node._resolve_libp2p_peer(peer_id)
            for peer_id in transport_peer_ids
        }
        print("LOOKUP " + json.dumps({
            "fingerprint": remote_fingerprint,
            "records": len(remote_records),
            "peerIds": transport_peer_ids,
            "mappedFingerprints": mapped,
            "addresses": [address for _, address in addresses],
        }), flush=True)
    finally:
        node.signalling = None
        if reader is not None:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)
        if socket is not None:
            await socket.close()
        await node.close()
        store.close()

asyncio.run(main())
