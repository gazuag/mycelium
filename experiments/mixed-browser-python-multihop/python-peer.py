"""Python PeerNode fixture for a browser -> Python A -> Python B topology."""
import asyncio
import json
import ssl
import sys
import uuid
from pathlib import Path

from bot.peer import PeerNode
from bot.protocol import Identity
from bot.store import PeerStore

NAMESPACE = "mycelium:mainnet"


def emit(prefix, value):
    print(prefix + " " + json.dumps(value, separators=(",", ":")), flush=True)


async def main():
    signal_url, data_dir_text = sys.argv[1:3]
    data_dir = Path(data_dir_text)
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
    )
    socket = None
    reader = None
    auth_queue = asyncio.Queue()
    auth_events = {}

    original_authenticate = node._authenticate_profile

    def track_authentication(peer_id, packet):
        valid = original_authenticate(peer_id, packet)
        if valid:
            auth_events.setdefault(peer_id, asyncio.Event()).set()
            auth_queue.put_nowait(peer_id)
        return valid

    node._authenticate_profile = track_authentication

    original_receive_object = node.receive_object_from

    async def track_received_object(peer_id, value):
        result = await original_receive_object(peer_id, value)
        object_id = value.get("object_id") if isinstance(value, dict) else None
        emit("OBJECT_RECEIVED", {
            "from": peer_id,
            "objectId": object_id,
            "result": result,
            "stored": bool(isinstance(object_id, str) and store.get_object(object_id)),
        })
        return result

    node.receive_object_from = track_received_object

    original_handle_find = node._handle_find

    async def track_find(peer_id, packet):
        payload = packet.get("payload", {})
        ids = payload.get("requested_objects")
        object_id = ids[0] if isinstance(ids, list) and ids else payload.get("object_id")
        emit("FIND_RECEIVED", {"from": peer_id, "objectId": object_id, "requestId": payload.get("requestId")})
        await original_handle_find(peer_id, packet)

    node._handle_find = track_find

    original_handle_find_response = node._handle_find_response

    async def track_find_response(peer_id, packet):
        payload = packet.get("payload", {})
        response_objects = payload.get("objects", []) if isinstance(payload.get("objects"), list) else []
        emit("FIND_RESPONSE_RECEIVED", {
            "from": peer_id,
            "objectId": payload.get("object_id"),
            "objectIds": [obj.get("object_id") for obj in response_objects if isinstance(obj, dict)],
            "requestId": payload.get("requestId"),
            "objects": len(response_objects),
        })
        await original_handle_find_response(peer_id, packet)

    node._handle_find_response = track_find_response

    async def auth_monitor():
        while True:
            peer_id = await auth_queue.get()
            emit("AUTHENTICATED", {
                "fingerprint": peer_id,
                "publicKeyAuthenticated": peer_id in node.authenticated
                    and isinstance(node.remote_keys.get(peer_id), str),
            })

    monitor = None
    try:
        await node._start_libp2p_transport()
        socket = await websockets_connect(signal_url)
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
        address = next((value for value in node.libp2p_addresses if "/webrtc-direct/" in value), None)
        if not address:
            raise RuntimeError("Python PeerNode did not expose a loopback WebRTC Direct address")
        # This isolated browser/Python test runs on one machine; keep the signed
        # address truthful and let the dev-only browser session policy accept loopback.
        binding_address = address
        record = node._get_local_transport_binding()
        if not isinstance(record, dict):
            raise RuntimeError("Python PeerNode did not create its local signed transport binding")
        request_id = str(uuid.uuid4())
        future = asyncio.get_running_loop().create_future()
        node._transport_binding_publish_requests[request_id] = future
        try:
            await socket.send(json.dumps({
                "type": "TRANSPORT_BINDING_PUBLISH",
                "request_id": request_id,
                "namespace": NAMESPACE,
                "record": record,
            }, separators=(",", ":")))
            revision = await asyncio.wait_for(future, timeout=15)
        finally:
            node._transport_binding_publish_requests.pop(request_id, None)

        emit("READY", {
            "fingerprint": identity.node_id,
            "peerId": node.libp2p_peer_id,
            "address": address,
            "bindingAddress": binding_address,
            "revision": revision,
        })
        monitor = asyncio.create_task(auth_monitor())

        while True:
            raw = await asyncio.to_thread(sys.stdin.readline)
            if not raw:
                break
            parts = raw.strip().split(maxsplit=3)
            if not parts:
                continue
            command = parts[0]
            if command == "LOOKUP" and len(parts) == 2:
                fingerprint = parts[1]
                records = await node.get_transport_bindings(NAMESPACE, fingerprint=fingerprint)
                dialable = await node._load_libp2p_addresses(fingerprint)
                mappings = {
                    transport_id: node._resolve_libp2p_peer(transport_id)
                    for transport_id, (bound_fingerprint, _) in node.libp2p_transport_peers.items()
                    if bound_fingerprint == fingerprint
                }
                emit("MAPPED", {
                    "fingerprint": fingerprint,
                    "records": len(records),
                    "peerMappings": mappings,
                    "dialableAddressCount": len(dialable),
                })
            elif command == "DIAL" and len(parts) == 4:
                fingerprint, transport_peer_id, dial_address = parts[1:]
                await node.get_transport_bindings(NAMESPACE, fingerprint=fingerprint)
                await node._load_libp2p_addresses(fingerprint)
                if node._resolve_libp2p_peer(transport_peer_id) != fingerprint:
                    raise ValueError("The remote transport Peer ID is not mapped to the requested Mycelium identity")
                await node.libp2p_transport.dial(transport_peer_id, dial_address, fingerprint)
                event = auth_events.setdefault(fingerprint, asyncio.Event())
                await asyncio.wait_for(event.wait(), timeout=30)
                emit("DIAL_OK", {"fingerprint": fingerprint, "transportPeerId": transport_peer_id})
            elif command == "STATE" and len(parts) == 2:
                object_id = parts[1]
                value = store.get_object(object_id)
                emit("STATE", {
                    "objectId": object_id,
                    "hasObject": value is not None,
                    "connectedPeers": node.connected_peers(),
                    "authenticatedPeers": sorted(node.authenticated),
                })
            elif command == "REMOVE" and len(parts) == 2:
                object_id = parts[1]
                with store.db:
                    removed = store.db.execute("DELETE FROM objects WHERE object_id = ?", (object_id,)).rowcount
                emit("REMOVED", {"objectId": object_id, "removed": removed == 1})
            elif command == "STOP":
                emit("STOPPED", {"fingerprint": identity.node_id})
                break
            else:
                emit("COMMAND_ERROR", {"command": command, "message": "Unsupported or malformed command"})
    finally:
        node.signalling = None
        if monitor is not None:
            monitor.cancel()
            await asyncio.gather(monitor, return_exceptions=True)
        if reader is not None:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)
        if socket is not None:
            await socket.close()
        await node.close()
        store.close()


async def websockets_connect(url):
    import websockets
    return await websockets.connect(
        url,
        ssl=ssl._create_unverified_context(),
        ping_interval=None,
        max_size=1_048_576,
    )


asyncio.run(main())
