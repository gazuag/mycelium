"""Real Python PeerNode with isolated discovery and a loopback WebRTC Direct listener."""
import asyncio
import json
from datetime import datetime, timezone
import ssl
import sys
import os
import certifi
from urllib.parse import urlparse
import uuid
from pathlib import Path

server_site = Path(__file__).resolve().parents[2] / "mycelium-server/.venv/lib/python3.11/site-packages"
sys.path.append(str(server_site))
import websockets

from bot.peer import PeerNode
from bot.protocol import Identity
from bot.store import PeerStore
from bot.transport_binding import create_signed_record

async def main():
    signal_url, data_dir_text = sys.argv[1:3]
    namespace = os.environ.get("MYCELIUM_NETWORK_NAMESPACE", "mycelium:mainnet")
    listen_host = os.environ.get("MYCELIUM_PRIVATE_DIAL_LISTEN_HOST", "127.0.0.1")
    listen_port = int(os.environ.get("MYCELIUM_PRIVATE_DIAL_LISTEN_PORT", "0"))
    advertise_ip = os.environ.get("MYCELIUM_PRIVATE_DIAL_ADVERTISE_IP") or None
    data_dir = Path(data_dir_text)
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    identity = Identity.create()
    store = PeerStore(data_dir / "peer.sqlite3")
    node = PeerNode(
        identity, store, mode="social", libp2p_enabled=True,
        libp2p_data_dir=data_dir / "transport",
        libp2p_listen_host=listen_host, libp2p_port=listen_port,
        libp2p_advertise_ip=advertise_ip,
    )
    socket = None
    reader = None
    authenticated = asyncio.Queue()
    reverse_dial_address = None
    browser_peer_id = None
    original_authenticate = node._authenticate_profile

    def track_authentication(peer_id, packet):
        valid = original_authenticate(peer_id, packet)
        if valid:
            authenticated.put_nowait(peer_id)
        return valid

    node._authenticate_profile = track_authentication

    original_receive_object = node.receive_object_from

    async def track_received_object(peer_id, value):
        result = await original_receive_object(peer_id, value)
        object_id = value.get("object_id") if isinstance(value, dict) else None
        print("OBJECT_RECEIVED " + json.dumps({
            "objectId": object_id,
            "result": result,
            "stored": bool(isinstance(object_id, str) and store.get_object(object_id)),
        }, separators=(",", ":")), flush=True)
        return result

    node.receive_object_from = track_received_object

    original_handle_find = node._handle_find

    async def handle_find_and_exercise_outbound_packets(peer_id, packet):
        await original_handle_find(peer_id, packet)
        payload = packet.get("payload", {})
        requested = payload.get("requested_objects")
        object_id = requested[0] if isinstance(requested, list) and requested else payload.get("object_id")
        value = store.get_object(object_id) if isinstance(object_id, str) else None
        if value:
            await node.send_packet(peer_id, "OBJECT_STORE", {"object": value})
            await node.send_packet(peer_id, "OBJECT_BATCH", {"objects": [value]})
            expires = (datetime.now(timezone.utc).timestamp() + 5)
            await node.send_packet(peer_id, "FIND", {
                "requested_objects": [object_id],
                "object_id": object_id,
                "requestId": "python-" + str(uuid.uuid4()),
                "ttl": 0,
                "expiresAt": datetime.fromtimestamp(expires, timezone.utc).isoformat().replace("+00:00", "Z"),
                "origin": identity.node_id,
            })
        print("FIND_HANDLED " + json.dumps({"objectId": object_id}, separators=(",", ":")), flush=True)

    node._handle_find = handle_find_and_exercise_outbound_packets

    original_handle_find_response = node._handle_find_response

    async def track_find_response(peer_id, packet):
        payload = packet.get("payload", {})
        print("FIND_RESPONSE_RECEIVED " + json.dumps({
            "peerId": peer_id,
            "requestId": payload.get("requestId"),
            "objectId": payload.get("object_id"),
        }, separators=(",", ":")), flush=True)
        await original_handle_find_response(peer_id, packet)

    node._handle_find_response = track_find_response

    try:
        await node._start_libp2p_transport()
        signal_host = urlparse(signal_url).hostname
        signal_ssl = (ssl._create_unverified_context()
            if signal_host in {"localhost", "127.0.0.1", "::1"}
            else ssl.create_default_context(cafile=certifi.where()))
        socket = await websockets.connect(signal_url, ssl=signal_ssl, ping_interval=None, max_size=1_048_576)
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
            raise RuntimeError("Python PeerNode did not expose its loopback WebRTC Direct address")
        # The signed lease uses a synthetic public test IP so the browser's
        # production address selector accepts it. The runner's test-only dial
        # shim maps this address back to the actual loopback listener.
        if advertise_ip is None:
            binding_address = address.replace(f"/ip4/{listen_host}/", "/ip4/8.8.8.8/")
        else:
            binding_address = address
        record = create_signed_record(
            identity, namespace=namespace, peer_id=node.libp2p_peer_id,
            addresses=[binding_address], revision=1,
        )
        node.libp2p_local_binding = record
        serialized_binding = json.dumps(record, separators=(",", ":"), allow_nan=False)
        store.set_setting("libp2p_local_binding", serialized_binding)
        store.set_setting("libp2p_local_binding_revision", "1")
        store.set_setting("libp2p_binding_revision", "1")
        request_id = str(uuid.uuid4())
        future = asyncio.get_running_loop().create_future()
        node._transport_binding_publish_requests[request_id] = future
        try:
            await socket.send(json.dumps({
                "type": "TRANSPORT_BINDING_PUBLISH", "request_id": request_id,
                "namespace": namespace, "record": record,
            }, separators=(",", ":")))
            revision = await asyncio.wait_for(future, timeout=15)
        finally:
            node._transport_binding_publish_requests.pop(request_id, None)
        print("READY " + json.dumps({
            "fingerprint": identity.node_id, "peerId": node.libp2p_peer_id,
            "address": address, "bindingAddress": binding_address, "revision": revision,
            "record": record,
        }), flush=True)

        command = await asyncio.to_thread(sys.stdin.readline)
        parts = command.strip().split()
        if len(parts) == 3 and parts[0] == "BOOTSTRAP":
            bootstrap_url, browser_fingerprint = parts[1:]
            # The discovery service is deliberately stopped before this command.
            # Remove its closed socket so address lookup cannot fall back to it.
            node.signalling = None
            if reader is not None:
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)
                reader = None
            if socket is not None:
                await socket.close()
                socket = None
            node.bootstrap_endpoints = (bootstrap_url,)
            await node._refresh_bootstrap_records()
            cached_records = node._load_bootstrap_cache()
            browser_record = next((record for record in cached_records
                if isinstance(record, dict)
                and isinstance(record.get("binding"), dict)
                and record["binding"].get("mycelium_fingerprint") == browser_fingerprint), None)
            if browser_record is None:
                raise RuntimeError("HTTPS bootstrap cache has no verified browser binding")
            browser_peer_id = browser_record["binding"].get("peer_id")
            if not isinstance(browser_peer_id, str):
                raise RuntimeError("Browser binding has no transport Peer ID")
            node._verify_libp2p_remote_binding(browser_peer_id, browser_record, browser_fingerprint)
            now = datetime.now(timezone.utc)
            active_relay_leases = [lease for lease in browser_record["binding"].get("address_leases", [])
                if isinstance(lease, dict)
                and isinstance(lease.get("address"), str)
                and "/p2p-circuit/webrtc/" in lease["address"]
                and isinstance(lease.get("expires_at"), str)
                and datetime.fromisoformat(lease["expires_at"].replace("Z", "+00:00")) > now]
            if not active_relay_leases:
                raise RuntimeError("Browser binding has no active Circuit Relay WebRTC lease")
            reverse_dial_address = active_relay_leases[0]["address"]
            browser_addresses = await node._load_libp2p_addresses(browser_fingerprint)
            mapped = {
                peer_id: node._resolve_libp2p_peer(peer_id)
                for peer_id, (fingerprint, _) in node.libp2p_transport_peers.items()
                if fingerprint == browser_fingerprint
            }
            print("BOOTSTRAP_MAPPED " + json.dumps({
                "fingerprint": browser_fingerprint,
                "peerMappings": mapped,
                "bootstrapCandidate": browser_fingerprint in node.bootstrap_peer_ids,
                "cachedRecordCount": len(cached_records),
                "pythonCanDialBrowser": bool(browser_addresses),
                "pythonDialableAddressCount": len(browser_addresses),
                "pythonRelayAddressAvailable": isinstance(reverse_dial_address, str),
            }), flush=True)
        elif len(parts) == 2 and parts[0] == "LOOKUP":
            browser_fingerprint = parts[1]
            await node.get_transport_bindings(namespace, fingerprint=browser_fingerprint)
            browser_addresses = await node._load_libp2p_addresses(browser_fingerprint)
            mapped = {
                peer_id: node._resolve_libp2p_peer(peer_id)
                for peer_id, (fingerprint, _) in node.libp2p_transport_peers.items()
                if fingerprint == browser_fingerprint
            }
            print("MAPPED " + json.dumps({
                "fingerprint": browser_fingerprint,
                "peerMappings": mapped,
                "pythonCanDialBrowser": bool(browser_addresses),
                "pythonDialableAddressCount": len(browser_addresses),
            }), flush=True)
        else:
            raise ValueError("Expected BOOTSTRAP <HTTPS source> <browser fingerprint> or LOOKUP <browser fingerprint>")

        authenticated_peer = await asyncio.wait_for(authenticated.get(), timeout=60)
        browser_peer_id = next((transport_peer_id for transport_peer_id, (fingerprint, _) in node.libp2p_transport_peers.items() if fingerprint == browser_fingerprint), None)
        if browser_peer_id is None:
            raise RuntimeError("no authenticated transport Peer ID mapping for browser")

        async def open_python_initiated_identify_streams():
            import trio
            from libp2p.identity.identify import ID as IDENTIFY_PROTOCOL
            from libp2p.identity.identify.identify import parse_identify_response
            from libp2p.peer.id import ID as TransportPeerID

            results = []
            for _ in range(10):
                stream = await node.libp2p_transport._host.new_stream(
                    TransportPeerID.from_string(browser_peer_id), [IDENTIFY_PROTOCOL]
                )
                try:
                    with trio.fail_after(10):
                        payload = await stream.read(64 * 1024)
                    identify = parse_identify_response(payload)
                    if not identify.public_key:
                        raise RuntimeError("browser Identify response omitted public key")
                    results.append({"bytes": len(payload), "protocolCount": len(identify.protocols)})
                finally:
                    await stream.close()
            return results

        identify_results = await node.libp2p_transport._submit(
            open_python_initiated_identify_streams, timeout=120
        )
        print("PYTHON_IDENTIFY_STREAM_RESULT " + json.dumps({
            "ok": len(identify_results) == 10,
            "attempts": identify_results,
        }, separators=(",", ":")), flush=True)
        result = {
            "attempt": 1,
            "fingerprint": authenticated_peer,
            "publicKeyAuthenticated": authenticated_peer == browser_fingerprint
            and browser_fingerprint in node.authenticated
            and isinstance(node.remote_keys.get(browser_fingerprint), str),
        }
        print("AUTHENTICATED " + json.dumps(result), flush=True)
        deadline = asyncio.get_running_loop().time() + 60
        while asyncio.get_running_loop().time() < deadline:
            link = node.links.get(browser_fingerprint)
            if link is None or link.closed:
                break
            await asyncio.sleep(0.05)
        else:
            raise TimeoutError("Python did not observe the browser session closing")
        print("CLOSED " + json.dumps({"fingerprint": browser_fingerprint}), flush=True)
        reverse_command = await asyncio.to_thread(sys.stdin.readline)
        if reverse_command.strip() != "REVERSE_DIAL":
            raise ValueError("Expected REVERSE_DIAL after the browser-initiated session closed")
        if not browser_peer_id or not reverse_dial_address:
            raise RuntimeError("Verified browser relay address was not retained from bootstrap")

        import importlib.util
        experiment_dir = Path(__file__).resolve().parent
        module_spec = importlib.util.spec_from_file_location(
            "mycelium_experimental_private_dial", experiment_dir / "transport.py"
        )
        if module_spec is None or module_spec.loader is None:
            raise RuntimeError("Could not load isolated private WebRTC dial prototype")
        module = importlib.util.module_from_spec(module_spec)
        module_spec.loader.exec_module(module)
        from multiaddr import Multiaddr
        host = node.libp2p_transport._host
        address = Multiaddr(reverse_dial_address)

        async def install_private_transport():
            from libp2p.peer.id import ID
            remote_id = ID.from_string(browser_peer_id)
            await host.get_network().close_peer(remote_id)
            remaining = host.get_network().get_connections(remote_id)
            if remaining:
                raise RuntimeError(f"Old browser connection did not close before private dial: {len(remaining)}")
            private_transport = module.install_experimental_private_dial(host)
            manager = host.get_network().transport_manager
            peerstore_addrs = host.get_peerstore().addrs(remote_id)
            print("PRIVATE_DIAL_TRANSPORT_SELECTION " + json.dumps({
                "address": str(address),
                "canDial": private_transport.can_dial(address),
                "selected": type(manager.transport_for_dialing(address)).__name__ if manager.transport_for_dialing(address) else None,
                "registered": [type(item).__name__ for item in manager._transports],
                "peerstoreAddresses": [str(item) for item in peerstore_addrs],
                "peerstoreSelections": [type(manager.transport_for_dialing(item)).__name__ if manager.transport_for_dialing(item) else None for item in peerstore_addrs],
                "connectionMapEntries": len(host.get_network().connections.get(remote_id, [])),
                "swarmRelayFilterUnmodified": True,
            }, separators=(",", ":")), flush=True)
            return private_transport
        private_transport = await node.libp2p_transport._submit(install_private_transport)
        async def open_private_connection():
            connection = await private_transport.dial(address)
            await host.get_network().add_conn(connection, direction="outbound")
        await node.libp2p_transport._submit(
            open_private_connection,
            timeout=90,
        )
        try:
            reverse_link = await node.libp2p_transport.dial(
                browser_peer_id, reverse_dial_address, browser_fingerprint
            )
        except Exception as error:
            cause = error.__cause__
            nested = getattr(cause, "exceptions", None)
            print("PYTHON_REVERSE_DIAL_ERROR " + json.dumps({
                "type": type(error).__name__, "error": str(error),
                "causeType": type(cause).__name__ if cause else None,
                "cause": str(cause) if cause else None,
                "nested": [repr(item) for item in nested] if nested else None,
            }, separators=(",", ":")), flush=True)
            raise
        reverse_authenticated_peer = await asyncio.wait_for(authenticated.get(), timeout=60)
        reverse_result = {
            "ok": reverse_authenticated_peer == browser_fingerprint
                and browser_fingerprint in node.authenticated
                and reverse_link.is_open,
            "fingerprint": reverse_authenticated_peer,
            "browserTransportPeerId": browser_peer_id,
            "relayAddressUsed": reverse_dial_address,
            "applicationSessionOpen": reverse_link.is_open,
        }
        print("PYTHON_REVERSE_DIAL_RESULT " + json.dumps(reverse_result, separators=(",", ":")), flush=True)
        if not reverse_result["ok"]:
            raise RuntimeError("Python private-to-private relay dial did not authenticate the browser")

        stop_command = await asyncio.to_thread(sys.stdin.readline)
        if stop_command.strip() != "STOP":
            raise ValueError("Expected STOP after the reverse-dial test")
        print("STOPPING", flush=True)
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
