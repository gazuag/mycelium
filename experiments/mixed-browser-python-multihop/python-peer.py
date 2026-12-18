"""Python PeerNode fixture for a browser <-> Python A -> Python B topology."""
import asyncio
import json
import logging
import os
import ssl
import sys
import uuid
from pathlib import Path

if os.environ.get("MYCELIUM_TEST_DEBUG") == "1":
    logging.basicConfig(
        level=logging.DEBUG,
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
    )
    for _quiet_logger in ("aioice", "aiortc", "asyncio", "trio", "websockets"):
        logging.getLogger(_quiet_logger).setLevel(logging.WARNING)

from bot.peer import PeerNode
from bot.protocol import Identity
from bot.store import PeerStore

NAMESPACE = os.environ.get("MYCELIUM_NETWORK_NAMESPACE", "mycelium:mainnet")


def emit(prefix, value):
    print(prefix + " " + json.dumps(value, separators=(",", ":")), flush=True)


def install_libp2p_tracing():
    from libp2p.host.basic_host import BasicHost
    from libp2p.network.connection.swarm_connection import SwarmConn
    from libp2p.protocol_muxer.multiselect import Multiselect
    from libp2p.transport.webrtc.connection import WebRTCConnection
    from libp2p.transport.webrtc.stream import WebRTCStream

    original_host_stream_handler = BasicHost._swarm_stream_handler
    original_stream_read = WebRTCStream.read
    original_stream_write = WebRTCStream.write
    original_stream_on_data = WebRTCStream.on_data
    original_negotiate = Multiselect.negotiate
    original_on_datachannel = WebRTCConnection.on_datachannel
    original_on_channel_message = WebRTCConnection.on_channel_message
    original_connection_start = WebRTCConnection.start
    original_accept_stream = WebRTCConnection.accept_stream
    original_open_stream = WebRTCConnection.open_stream
    original_handle_new_streams = SwarmConn._handle_new_streams
    original_handle_muxed_stream = SwarmConn._handle_muxed_stream
    original_new_stream = BasicHost.new_stream

    async def traced_host_stream_handler(self, net_stream):
        peer_id = getattr(getattr(net_stream, "muxed_conn", None), "peer_id", "unknown")
        print(f"TRACE_HOST_STREAM_HANDLER_ENTER peer={peer_id}", flush=True)
        try:
            result = await original_host_stream_handler(self, net_stream)
        except Exception as error:
            print(f"TRACE_HOST_STREAM_HANDLER_ERROR error={error!r}", flush=True)
            raise
        print("TRACE_HOST_STREAM_HANDLER_DONE", flush=True)
        return result

    async def traced_negotiate(self, communicator, negotiate_timeout=30):
        print(
            f"TRACE_MULTISTREAM_NEGOTIATE_START handlers={tuple(self.handlers)}",
            flush=True,
        )
        try:
            result = await original_negotiate(self, communicator, negotiate_timeout)
        except Exception as error:
            print(f"TRACE_MULTISTREAM_NEGOTIATE_ERROR error={error!r}", flush=True)
            raise
        print(f"TRACE_MULTISTREAM_NEGOTIATE_DONE protocol={result[0]}", flush=True)
        return result

    async def traced_stream_read(self, n=None):
        print(f"TRACE_STREAM_READ_START channel={self.channel_id} n={n}", flush=True)
        try:
            data = await original_stream_read(self, n)
        except Exception as error:
            print(
                f"TRACE_STREAM_READ_ERROR channel={self.channel_id} error={error!r}",
                flush=True,
            )
            raise
        print(
            f"TRACE_STREAM_READ_DONE channel={self.channel_id} bytes={len(data)} data={data[:100]!r}",
            flush=True,
        )
        return data

    async def traced_stream_write(self, data):
        print(
            f"TRACE_STREAM_WRITE_START channel={self.channel_id} bytes={len(data)} data={data[:100]!r}",
            flush=True,
        )
        try:
            result = await original_stream_write(self, data)
        except Exception as error:
            print(
                f"TRACE_STREAM_WRITE_ERROR channel={self.channel_id} error={error!r}",
                flush=True,
            )
            raise
        print(f"TRACE_STREAM_WRITE_DONE channel={self.channel_id}", flush=True)
        return result

    def traced_stream_on_data(self, raw):
        print(
            f"TRACE_STREAM_ON_DATA channel={self.channel_id} bytes={len(raw)} data={raw[:100]!r}",
            flush=True,
        )
        return original_stream_on_data(self, raw)

    async def traced_connection_start(self):
        result = await original_connection_start(self)
        original_send = self._send_on_channel_cb
        channels = None
        for cell in getattr(original_send, "__closure__", ()) or ():
            try:
                value = cell.cell_contents
            except ValueError:
                continue
            if isinstance(value, dict):
                channels = value
                break

        async def traced_send(channel_id, data):
            channel = channels.get(channel_id) if channels is not None else None
            print(
                f"TRACE_SEND_CALLBACK_START peer={self.peer_id} localChannel={channel_id} "
                f"channelKeys={sorted(channels) if channels is not None else None} "
                f"sctpId={getattr(channel, 'id', None)} "
                f"readyState={getattr(channel, 'readyState', None)} bytes={len(data)}",
                flush=True,
            )
            try:
                sent = await original_send(channel_id, data)
            except Exception as error:
                print(
                    f"TRACE_SEND_CALLBACK_ERROR peer={self.peer_id} localChannel={channel_id} error={error!r}",
                    flush=True,
                )
                raise
            print(
                f"TRACE_SEND_CALLBACK_DONE peer={self.peer_id} localChannel={channel_id}",
                flush=True,
            )
            return sent

        if original_send is not None:
            self._send_on_channel_cb = traced_send
        return result

    def traced_on_datachannel(self, channel_id):
        print(f"TRACE_ON_DATACHANNEL peer={self.peer_id} channel={channel_id}", flush=True)
        return original_on_datachannel(self, channel_id)

    def traced_on_channel_message(self, channel_id, data):
        print(
            f"TRACE_CHANNEL_MESSAGE_CALLBACK peer={self.peer_id} channel={channel_id} "
            f"streamKeys={sorted(self._streams)} bytes={len(data)}",
            flush=True,
        )
        return original_on_channel_message(self, channel_id, data)

    async def traced_accept_stream(self):
        stream = await original_accept_stream(self)
        print(f"TRACE_ACCEPT_STREAM peer={self.peer_id} stream={stream!r}", flush=True)
        return stream

    async def traced_open_stream(self):
        stream = await original_open_stream(self)
        print(f"TRACE_OPEN_STREAM peer={self.peer_id} stream={stream!r}", flush=True)
        return stream

    async def traced_handle_new_streams(self):
        peer_id = getattr(self.muxed_conn, "peer_id", "unknown")
        print(f"TRACE_SWARM_ACCEPT_LOOP peer={peer_id}", flush=True)
        return await original_handle_new_streams(self)

    async def traced_handle_muxed_stream(self, muxed_stream):
        peer_id = getattr(self.muxed_conn, "peer_id", "unknown")
        common_handler = getattr(self.swarm, "common_stream_handler", None)
        print(
            f"TRACE_MUXED_STREAM peer={peer_id} stream={muxed_stream!r} "
            f"commonHandler={getattr(common_handler, '__qualname__', repr(common_handler))} "
            f"resourceManager={getattr(self.swarm, '_resource_manager', None)!r} "
            f"streamSemaphore={getattr(self.swarm, '_stream_semaphore', None)!r}",
            flush=True,
        )
        try:
            result = await original_handle_muxed_stream(self, muxed_stream)
        except Exception as error:
            print(f"TRACE_MUXED_STREAM_ERROR peer={peer_id} error={error!r}", flush=True)
            raise
        print(f"TRACE_MUXED_STREAM_DONE peer={peer_id}", flush=True)
        return result

    async def traced_new_stream(self, peer_id, protocol_ids):
        protocols = tuple(protocol_ids)
        print(f"TRACE_NEW_STREAM_START peer={peer_id} protocols={protocols}", flush=True)
        try:
            stream = await original_new_stream(self, peer_id, protocols)
        except Exception as error:
            print(f"TRACE_NEW_STREAM_ERROR peer={peer_id} protocols={protocols} error={error!r}", flush=True)
            raise
        print(f"TRACE_NEW_STREAM_OK peer={peer_id} protocols={protocols}", flush=True)
        return stream

    WebRTCConnection.on_datachannel = traced_on_datachannel
    WebRTCConnection.on_channel_message = traced_on_channel_message
    WebRTCConnection.start = traced_connection_start
    WebRTCConnection.accept_stream = traced_accept_stream
    WebRTCConnection.open_stream = traced_open_stream
    WebRTCStream.read = traced_stream_read
    WebRTCStream.write = traced_stream_write
    WebRTCStream.on_data = traced_stream_on_data
    SwarmConn._handle_new_streams = traced_handle_new_streams
    SwarmConn._handle_muxed_stream = traced_handle_muxed_stream
    BasicHost._swarm_stream_handler = traced_host_stream_handler
    BasicHost.new_stream = traced_new_stream
    Multiselect.negotiate = traced_negotiate


async def main():
    if os.environ.get("MYCELIUM_TEST_DEBUG") == "1":
        install_libp2p_tracing()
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
        libp2p_listen_host=os.environ.get("MYCELIUM_TEST_LISTEN_HOST", "127.0.0.1"),
        libp2p_port=0,
        libp2p_advertise_ip=os.environ.get("MYCELIUM_TEST_ADVERTISE_IP"),
        network_namespace=NAMESPACE,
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
        print("STARTING_LIBP2P", flush=True)
        await node._start_libp2p_transport()
        print("LIBP2P_READY " + str(node.libp2p_peer_id), flush=True)
        socket = await websockets_connect(signal_url)
        print("SIGNALLING_CONNECTED", flush=True)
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
            raise RuntimeError("Python PeerNode did not expose a WebRTC Direct address")
        # The signed binding must advertise the exact address selected by the listener.
        # Test-only environment overrides allow either loopback or public IPv6.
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
            print("BINDING_PUBLISHED " + str(revision), flush=True)
        finally:
            node._transport_binding_publish_requests.pop(request_id, None)

        emit("READY", {
            "fingerprint": identity.node_id,
            "peerId": node.libp2p_peer_id,
            "address": address,
            "bindingAddress": binding_address,
            "revision": revision,
            "registeredProtocols": sorted(
                str(protocol)
                for protocol in node.libp2p_transport._host.multiselect.handlers
                if protocol is not None
            ),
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
            elif command == "IDENTIFY_PREFLIGHT" and len(parts) == 3:
                import trio
                from multiaddr import Multiaddr
                from libp2p.peer.id import ID
                from libp2p.peer.peerinfo import PeerInfo

                transport_peer_id, dial_address = parts[1:]
                remote_id = ID.from_string(transport_peer_id)

                async def identify_preflight():
                    host = node.libp2p_transport._host
                    await host.connect(PeerInfo(remote_id, [Multiaddr(dial_address)]))
                    # BasicHost.connect schedules Identify in the background. Wait
                    # for that exchange instead of opening a competing Identify stream.
                    deadline = trio.current_time() + 15
                    while remote_id in host._identify_inflight and trio.current_time() < deadline:
                        await trio.sleep(0.01)
                    if remote_id in host._identify_inflight:
                        raise TimeoutError("Background Identify exchange did not finish")
                    if remote_id not in host._identified_peers:
                        raise ConnectionError("Background Identify exchange did not succeed")
                    return True

                completed = await node.libp2p_transport._submit(identify_preflight)
                emit("IDENTIFY_PREFLIGHT_OK", {
                    "transportPeerId": transport_peer_id,
                    "completed": completed,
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
            elif command == "ENABLE_RELAY" and len(parts) == 3:
                from bot.private_webrtc import install_private_webrtc_dialer
                from bot.transport_address_policy import (
                    normalize_relay_endpoint,
                    parse_relay_endpoint,
                )

                relay_multiaddr, ca_file = parts[1:]
                os.environ["MYCELIUM_LIBP2P_RELAY_CA_FILE"] = ca_file
                node.libp2p_relay_multiaddr = normalize_relay_endpoint(
                    parse_relay_endpoint(relay_multiaddr)
                )

                async def install_test_relay_dialer():
                    node.libp2p_transport._private_dialer = install_private_webrtc_dialer(
                        node.libp2p_transport._host
                    )

                await node.libp2p_transport._submit(install_test_relay_dialer)
                emit("RELAY_ENABLED", {"relay": node.libp2p_relay_multiaddr})
            elif command == "DIAL_BINDING" and len(parts) == 2:
                fingerprint = parts[1]
                addresses = await node._load_libp2p_addresses(fingerprint)
                candidates = [
                    (transport_peer_id, dial_address)
                    for transport_peer_id, dial_address in addresses
                    if node._resolve_libp2p_peer(transport_peer_id) == fingerprint
                ]
                if not candidates:
                    raise ConnectionError(
                        "No verified, mapped browser transport address is dialable"
                    )
                last_error = None
                for transport_peer_id, dial_address in candidates:
                    try:
                        await node.libp2p_transport.dial(
                            transport_peer_id, dial_address, fingerprint
                        )
                        event = auth_events.setdefault(fingerprint, asyncio.Event())
                        await asyncio.wait_for(event.wait(), timeout=30)
                        emit("DIAL_OK", {
                            "fingerprint": fingerprint,
                            "transportPeerId": transport_peer_id,
                            "address": dial_address,
                        })
                        break
                    except Exception as error:
                        last_error = error
                else:
                    raise ConnectionError(
                        f"Could not dial any verified browser binding: {last_error}"
                    )
            elif command == "STATE" and len(parts) == 2:
                object_id = parts[1]
                value = store.get_object(object_id)
                emit("STATE", {
                    "objectId": object_id,
                    "hasObject": value is not None,
                    "connectedPeers": node.connected_peers(),
                    "authenticatedPeers": sorted(node.authenticated),
                    "feedSyncInFlight": sorted(node.feed_syncs),
                })
            elif command == "REMOVE" and len(parts) == 2:
                object_id = parts[1]
                with store.db:
                    removed = store.db.execute("DELETE FROM objects WHERE object_id = ?", (object_id,)).rowcount
                emit("REMOVED", {"objectId": object_id, "removed": removed == 1})
            elif command == "DISCONNECT" and len(parts) == 2:
                from libp2p.peer.id import ID

                transport_peer_id = parts[1]
                remote_id = ID.from_string(transport_peer_id)
                await node.libp2p_transport._submit(
                    lambda: node.libp2p_transport._host.disconnect(remote_id)
                )
                emit("DISCONNECTED", {"transportPeerId": transport_peer_id})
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
