"""Experimental py-libp2p private-to-private dialer for Mycelium staging.

This intentionally lives under experiments/: it is not wired into PeerNode's
production transport defaults. It mirrors current js-libp2p signaling
(SDP_OFFER/ANSWER + JSON ICE_CANDIDATE messages; no ICE_DONE).
"""
from __future__ import annotations

import asyncio
import json
import logging
import traceback
from typing import Any

import trio
from multiaddr import Multiaddr

from libp2p.peer.id import ID
from libp2p.peer.peerinfo import PeerInfo
from libp2p.transport.webrtc.private_transport import WebRTCPrivateTransport
from libp2p.transport.webrtc.signaling import read_signaling_message, write_signaling_message
from libp2p.transport.webrtc.constants import WEBRTC_SIGNALING_PROTOCOL_ID
from libp2p.transport.webrtc.exceptions import WebRTCConnectionError
from libp2p.utils.varint import encode_uvarint

log = logging.getLogger(__name__)


def _remote_peer_id(address: Multiaddr) -> ID:
    # Multiaddr.protocols() returns protocol descriptors, not value-bearing
    # components. get_peer_id() intentionally selects the final /p2p component
    # (the destination, after the relay's own Peer ID).
    value = address.get_peer_id()
    if not value:
        raise WebRTCConnectionError("Private WebRTC address has no destination Peer ID")
    return ID.from_string(value)


def _circuit_address(address: Multiaddr, remote_peer: ID) -> Multiaddr:
    prefix, marker, _ = str(address).partition("/p2p-circuit/webrtc")
    # Browser/js-libp2p uses the canonical /tls/ws stack. py-libp2p's
    # WebsocketTransport currently accepts the equivalent /wss shorthand.
    prefix = prefix.replace("/tls/ws", "/wss")
    if not marker or not prefix:
        raise WebRTCConnectionError(f"Not a relay-based WebRTC address: {address}")
    if not Multiaddr(prefix).get_peer_id():
        raise WebRTCConnectionError("Relay portion of private WebRTC address has no Peer ID")
    return Multiaddr(f"{prefix}/p2p-circuit/p2p/{remote_peer.to_base58()}")


def _local_ice_candidates(sdp: str) -> list[dict[str, Any]]:
    from aiortc.sdp import candidate_from_sdp, candidate_to_sdp
    candidates: list[dict[str, Any]] = []
    media_index = -1
    media_id: str | None = None
    for line in sdp.splitlines():
        if line.startswith("m="):
            media_index += 1
            media_id = None
        elif line.startswith("a=mid:"):
            media_id = line[6:]
        elif line.startswith("a=candidate:"):
            candidate = candidate_from_sdp(line[len("a=candidate:"):])
            candidate.sdpMid = media_id
            candidate.sdpMLineIndex = media_index
            candidates.append({
                "candidate": "candidate:" + candidate_to_sdp(candidate),
                "sdpMid": media_id,
                "sdpMLineIndex": media_index,
            })
    return candidates


def _remote_ice_candidate(value: bytes):
    from aiortc.sdp import candidate_from_sdp
    try:
        payload = json.loads(value.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise WebRTCConnectionError("Remote ICE candidate is not valid JSON") from error
    if payload is None or payload == "":
        return None
    if not isinstance(payload, dict):
        raise WebRTCConnectionError("Remote ICE candidate must be a JSON object")
    candidate_text = payload.get("candidate")
    if not isinstance(candidate_text, str) or not candidate_text.startswith("candidate:"):
        raise WebRTCConnectionError("Remote ICE candidate has no candidate attribute")
    candidate = candidate_from_sdp(candidate_text[len("candidate:"):])
    candidate.sdpMid = payload.get("sdpMid")
    candidate.sdpMLineIndex = payload.get("sdpMLineIndex")
    return candidate


async def _wait_channel_state(bridge: Any, channel: Any, state: str, timeout: float) -> None:
    async def wait() -> None:
        print("PRIVATE_WEBRTC_CHANNEL_WAIT " + json.dumps({
            "wanted": state, "readyState": channel.readyState,
            "channelId": getattr(channel, "id", None),
            "label": getattr(channel, "label", None),
        }, separators=(",", ":")), flush=True)
        if channel.readyState == state:
            return
        loop = asyncio.get_running_loop()
        changed = loop.create_future()
        def resolve() -> None:
            if not changed.done():
                changed.set_result(None)
        def reject() -> None:
            if not changed.done():
                changed.set_exception(ConnectionError(f"WebRTC init channel closed before {state}"))
        event_name = "close" if state == "closed" else state
        channel.on(event_name, resolve)
        if state != "closed":
            channel.on("close", reject)
        await asyncio.wait_for(changed, timeout=timeout)
        print("PRIVATE_WEBRTC_CHANNEL_WAIT_DONE " + state + " " + str(channel.readyState), flush=True)
    await bridge.run_coro(wait())


class ExperimentalWebRTCPrivateDialer(WebRTCPrivateTransport):
    """Staging-only /webrtc dial implementation interoperable with js-libp2p."""

    async def dial(self, maddr: Multiaddr):
        if not self.can_dial(maddr):
            raise WebRTCConnectionError(f"Not a relay-based WebRTC multiaddr: {maddr}")
        if self._host is None:
            raise WebRTCConnectionError("Private WebRTC dialer requires its libp2p host")

        from aiortc import RTCSessionDescription
        from libp2p.transport.webrtc._aiortc_helpers import (
            close_peer_connection, create_peer_connection,
            wait_for_connected, wire_pc_to_connection,
        )
        from libp2p.transport.webrtc.connection import WebRTCConnection
        from libp2p.transport.webrtc.signaling_pb.signaling_pb2 import SignalingMessage

        remote_peer = _remote_peer_id(maddr)
        print("PRIVATE_WEBRTC_DIAL_ENTER " + str(maddr), flush=True)
        circuit_addr = _circuit_address(maddr, remote_peer)
        host = self._host
        bridge = await self._ensure_bridge()
        stream = None
        relay_raw = None
        relay_connection = None
        pc = None
        connection = None
        try:
            relay_prefix = str(maddr).partition("/p2p-circuit")[0]
            relay_prefix = relay_prefix.replace("/tls/ws", "/wss")
            relay_addr = Multiaddr(relay_prefix)
            relay_peer_text = relay_addr.get_peer_id()
            if not relay_peer_text:
                raise WebRTCConnectionError("Relay address has no Peer ID")
            relay_peer = ID.from_string(relay_peer_text)
            print("PRIVATE_WEBRTC_RELAY_CONNECT " + relay_addr.get_peer_id(), flush=True)
            websocket_transport = host.get_network().transport_manager.transport_for_dialing(relay_addr)
            tls_config = getattr(getattr(websocket_transport, "_config", None), "tls_client_config", None)
            print("PRIVATE_WEBRTC_RELAY_TRANSPORT " + json.dumps({
                "address": str(relay_addr),
                "selected": type(websocket_transport).__name__ if websocket_transport else None,
                "canDial": websocket_transport.can_dial(relay_addr) if websocket_transport else False,
                "tlsContextType": type(tls_config).__name__ if tls_config else None,
                "tlsCaCount": len(tls_config.get_ca_certs()) if tls_config else None,
                "tlsVerifyMode": tls_config.verify_mode if tls_config else None,
                "tlsCheckHostname": tls_config.check_hostname if tls_config else None,
            }, separators=(",", ":")), flush=True)
            try:
                relay_transport = host.get_network().transport_manager.transport_for_dialing(relay_addr)
                relay_raw_connection = await relay_transport.dial(relay_addr)
                print("PRIVATE_WEBRTC_RELAY_WEBSOCKET_READY " + relay_peer.to_string(), flush=True)
                await host.upgrade_outbound_connection(relay_raw_connection, relay_peer)
                print("PRIVATE_WEBRTC_RELAY_HOST_CONNECTED " + relay_peer.to_string(), flush=True)
            except BaseException as error:
                print("PRIVATE_WEBRTC_RELAY_HOST_CONNECT_ERROR " + repr(error)
                    + " cause=" + repr(error.__cause__)
                    + " attrs=" + repr(getattr(error, "__dict__", {})), flush=True)
                raise
            try:
                relay_raw = await self._relay_transport.dial_peer_info(
                    PeerInfo(remote_peer, [circuit_addr]),
                    relay_info=PeerInfo(relay_peer, [relay_addr]),
                )
            except BaseException as error:
                print("PRIVATE_WEBRTC_RELAY_ERROR " + repr(error), flush=True)
                raise
            print("PRIVATE_WEBRTC_RELAY_RAW_READY " + remote_peer.to_string(), flush=True)
            # Use the host's normal outbound-upgrade path. In addition to
            # Noise + Yamux, it registers/starts the muxer in the Swarm and
            # makes the connection available to BasicHost.new_stream(). A raw
            # upgrader.upgrade_connection() result alone is not a live Swarm
            # connection, so opening streams directly on it can silently stall.
            relay_connection = await host.upgrade_outbound_connection(relay_raw, remote_peer)
            relay_raw = None
            print("PRIVATE_WEBRTC_RELAY_AUTHENTICATED " + remote_peer.to_string(), flush=True)
            stream = await host.new_stream(remote_peer, [WEBRTC_SIGNALING_PROTOCOL_ID])
            print("PRIVATE_WEBRTC_SIGNALING_PROTOCOL_SELECTED " + remote_peer.to_string(), flush=True)
            rtc_cert = getattr(self._certificate, "_rtc_certificate", None)
            if rtc_cert is None:
                raise WebRTCConnectionError("aiortc-backed WebRTC certificate is unavailable")
            print("PRIVATE_WEBRTC_CERTIFICATE_READY", flush=True)

            pc = await bridge.run_coro(
                create_peer_connection(rtc_cert, ice_servers=self._config.ice_servers)
            )
            print("PRIVATE_WEBRTC_PEER_CONNECTION_CREATED", flush=True)
            # Install the native data-channel muxer callbacks before SDP/ICE
            # completes. js-libp2p starts opening libp2p data channels as soon
            # as its RTCPeerConnection becomes connected; attaching this only
            # after the init channel closes loses those early inbound streams.
            connection = WebRTCConnection(
                peer_id=remote_peer, bridge=bridge, is_initiator=True,
                config=self._config, remote_addrs=[maddr],
            )
            wire_pc_to_connection(pc, connection)
            @pc.on("datachannel")
            def _log_incoming_datachannel(channel):
                print("PRIVATE_WEBRTC_INCOMING_DATA_CHANNEL " + json.dumps({
                    "id": channel.id, "label": channel.label,
                    "readyState": channel.readyState,
                }, separators=(",", ":")), flush=True)
            print("PRIVATE_WEBRTC_DATA_CHANNEL_MUXER_READY", flush=True)
            async def create_init_channel():
                return pc.createDataChannel("init")
            init_channel = await bridge.run_coro(create_init_channel())
            print("PRIVATE_WEBRTC_INIT_CHANNEL_CREATED " + json.dumps({
                "id": init_channel.id, "label": init_channel.label,
                "readyState": init_channel.readyState,
            }, separators=(",", ":")), flush=True)

            # js-libp2p closes its temporary "init" channel as soon as ICE is
            # connected. Attach this listener before SDP negotiation so we do
            # not miss the brief open window while the browser is starting its
            # muxer and its 10-second early-stream negotiation timeout begins.
            async def close_init_channel_on_open():
                if init_channel.readyState == "open":
                    print("PRIVATE_WEBRTC_INIT_CHANNEL_OPEN", flush=True)
                    init_channel.close()
                    return
                def on_open():
                    print("PRIVATE_WEBRTC_INIT_CHANNEL_OPEN", flush=True)
                    init_channel.close()
                init_channel.on("open", on_open)
            await bridge.run_coro(close_init_channel_on_open())

            offer = await bridge.run_coro(pc.createOffer())
            print("PRIVATE_WEBRTC_SDP_OFFER_CREATED", flush=True)
            offer_message = SignalingMessage(
                type=SignalingMessage.SDP_OFFER, data=offer.sdp.encode("utf-8")
            )
            # Python's proto3 encoder omits enum value 0. The current JS
            # protons-runtime decoder leaves an omitted enum as undefined,
            # although proto3 defines its default as zero. Emit field 1
            # explicitly (08 00) so js-libp2p recognizes SDP_OFFER.
            offer_payload = b"\x08\x00" + offer_message.SerializeToString()
            await stream.write(encode_uvarint(len(offer_payload)) + offer_payload)
            print("PRIVATE_WEBRTC_SDP_OFFER_SENT", flush=True)
            await bridge.run_coro(pc.setLocalDescription(offer))
            print("PRIVATE_WEBRTC_LOCAL_DESCRIPTION_SET", flush=True)

            answer_message = await read_signaling_message(stream)
            print("PRIVATE_WEBRTC_SDP_ANSWER_RECEIVED", flush=True)
            if answer_message.type != SignalingMessage.SDP_ANSWER:
                raise WebRTCConnectionError("Browser did not respond with SDP_ANSWER")
            answer_sdp = answer_message.data.decode("utf-8", errors="strict")
            await bridge.run_coro(
                pc.setRemoteDescription(RTCSessionDescription(sdp=answer_sdp, type="answer"))
            )

            for candidate in _local_ice_candidates(pc.localDescription.sdp):
                await write_signaling_message(stream, SignalingMessage(
                    type=SignalingMessage.ICE_CANDIDATE,
                    data=json.dumps(candidate, separators=(",", ":")).encode("utf-8"),
                ))

            connected = trio.Event()
            connection_error: list[BaseException] = []
            async def wait_for_ice_connection() -> None:
                try:
                    await bridge.run_coro(
                        wait_for_connected(pc, timeout=self._config.handshake_timeout)
                    )
                except BaseException as error:
                    connection_error.append(error)
                finally:
                    connected.set()

            async with trio.open_nursery() as nursery:
                nursery.start_soon(wait_for_ice_connection)
                try:
                    with trio.fail_after(self._config.handshake_timeout + 2):
                        while not connected.is_set():
                            message = await read_signaling_message(stream)
                            if message.type == SignalingMessage.ICE_DONE:
                                continue
                            if message.type != SignalingMessage.ICE_CANDIDATE:
                                raise WebRTCConnectionError("Expected ICE_CANDIDATE from browser")
                            candidate = _remote_ice_candidate(message.data)
                            if candidate is not None:
                                await bridge.run_coro(pc.addIceCandidate(candidate))
                except Exception:
                    if not connected.is_set():
                        raise
                finally:
                    nursery.cancel_scope.cancel()

            if connection_error:
                raise WebRTCConnectionError(f"WebRTC ICE connection failed: {connection_error[0]}")
            print("PRIVATE_WEBRTC_ICE_CONNECTED", flush=True)

            await _wait_channel_state(bridge, init_channel, "closed", self._config.handshake_timeout)
            print("PRIVATE_WEBRTC_INIT_CHANNEL_CLOSED", flush=True)
            await stream.close()
            stream = None
            await relay_connection.close()
            relay_connection = None

            # The relay circuit was Noise-authenticated against remote_peer
            # before SDP exchange. js-libp2p therefore upgrades the resulting
            # WebRTC connection with skipProtection + skipEncryption: DTLS
            # protects the data channels and the authenticated relay context
            # binds the remote Peer ID. Do not start a second Noise handshake
            # on channel 0; current js-libp2p treats that channel as a stream.
            await connection.start()
            print("PRIVATE_WEBRTC_DIAL_CONNECTED " + remote_peer.to_string(), flush=True)
            return connection
        except BaseException as error:
            print("PRIVATE_WEBRTC_DIAL_STAGE_ERROR " + type(error).__name__ + ": " + repr(error), flush=True)
            traceback.print_exc()
            if stream is not None:
                with trio.CancelScope(shield=True):
                    try:
                        await stream.reset()
                    except Exception:
                        pass
            with trio.CancelScope(shield=True):
                try:
                    if relay_connection is not None:
                        await relay_connection.close()
                    elif relay_raw is not None:
                        await relay_raw.close()
                except Exception:
                    pass
            if connection is not None:
                with trio.CancelScope(shield=True):
                    await connection.close()
            elif pc is not None:
                with trio.CancelScope(shield=True):
                    try:
                        await bridge.run_coro(close_peer_connection(pc))
                    except Exception:
                        pass
            if isinstance(error, (WebRTCConnectionError, trio.Cancelled)):
                raise
            raise WebRTCConnectionError(f"Private WebRTC dial failed: {error}") from error


def install_experimental_private_dial(host: Any):
    """Register WebSocket, Circuit Relay v2 and the experimental /webrtc dialer."""
    from libp2p.relay.circuit_v2 import CircuitV2Protocol, CircuitV2Transport
    from libp2p.relay.circuit_v2.config import RelayConfig, RelayRole
    from libp2p.transport.websocket.transport import WebsocketTransport, WebsocketConfig
    import ssl
    import certifi

    network = host.get_network()
    manager = network.transport_manager
    private_transport = ExperimentalWebRTCPrivateDialer(
        private_key=host.get_private_key(), host=host,
    )
    relay_protocol = CircuitV2Protocol(host, allow_hop=False)
    relay_transport = CircuitV2Transport(
        host, relay_protocol, RelayConfig(roles=RelayRole.CLIENT),
    )
    websocket_transport = WebsocketTransport(
        network.upgrader,
        config=WebsocketConfig(proxy_url=""),
        tls_client_config=ssl.create_default_context(cafile=certifi.where()),
    )
    # This host is already running. TransportManager.add_transport() does not
    # replay Swarm's initial nursery hook for late-added transports, so perform
    # the WebSocket transport's no-AutoTLS initialization explicitly.
    websocket_transport.set_background_nursery(network.background_nursery)
    private_transport._relay_transport = relay_transport
    manager.add_transport(private_transport)
    manager.add_transport(websocket_transport)

    # Do not patch Swarm.is_relay_address globally. py-libp2p filters all
    # /p2p-circuit addresses before consulting TransportManager, so the
    # experiment calls this narrowly scoped transport directly and registers
    # the completed muxed connection through Swarm.add_conn().
    return private_transport
