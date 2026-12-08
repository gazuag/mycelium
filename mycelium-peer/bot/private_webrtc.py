"""Relay-assisted private WebRTC dialer interoperable with js-libp2p."""

from __future__ import annotations

import asyncio
import json
import logging
import os
from typing import Any

import trio
from libp2p.peer.id import ID
from libp2p.peer.peerinfo import PeerInfo
from libp2p.transport.webrtc.constants import WEBRTC_SIGNALING_PROTOCOL_ID
from libp2p.transport.webrtc.exceptions import WebRTCConnectionError
from libp2p.transport.webrtc.private_transport import WebRTCPrivateTransport
from libp2p.transport.webrtc.signaling import (
    read_signaling_message,
    write_signaling_message,
)
from libp2p.utils.varint import encode_uvarint
from multiaddr import Multiaddr

logger = logging.getLogger(__name__)


def _remote_peer_id(address: Multiaddr) -> ID:
    value = address.get_peer_id()
    if not value:
        raise WebRTCConnectionError("Private WebRTC address has no destination Peer ID")
    return ID.from_string(value)


def _circuit_address(address: Multiaddr, remote_peer: ID) -> Multiaddr:
    prefix, marker, _ = str(address).partition("/p2p-circuit/webrtc")
    prefix = prefix.replace("/tls/ws", "/wss")
    if not marker or not prefix:
        raise WebRTCConnectionError(f"Not a relay-based WebRTC address: {address}")
    if not Multiaddr(prefix).get_peer_id():
        raise WebRTCConnectionError(
            "Relay portion of private WebRTC address has no Peer ID"
        )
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
            candidate = candidate_from_sdp(line[len("a=candidate:") :])
            candidate.sdpMid = media_id
            candidate.sdpMLineIndex = media_index
            candidates.append(
                {
                    "candidate": "candidate:" + candidate_to_sdp(candidate),
                    "sdpMid": media_id,
                    "sdpMLineIndex": media_index,
                }
            )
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
    if not isinstance(candidate_text, str) or not candidate_text.startswith(
        "candidate:"
    ):
        raise WebRTCConnectionError("Remote ICE candidate has no candidate attribute")
    candidate = candidate_from_sdp(candidate_text[len("candidate:") :])
    candidate.sdpMid = payload.get("sdpMid")
    candidate.sdpMLineIndex = payload.get("sdpMLineIndex")
    return candidate


async def _wait_channel_state(
    bridge: Any, channel: Any, state: str, timeout: float
) -> None:

    async def wait() -> None:
        if channel.readyState == state:
            return
        loop = asyncio.get_running_loop()
        changed = loop.create_future()

        def resolve() -> None:
            if not changed.done():
                changed.set_result(None)

        def reject() -> None:
            if not changed.done():
                changed.set_exception(
                    ConnectionError(f"WebRTC init channel closed before {state}")
                )

        event_name = "close" if state == "closed" else state
        channel.on(event_name, resolve)
        if state != "closed":
            channel.on("close", reject)
        await asyncio.wait_for(changed, timeout=timeout)

    await bridge.run_coro(wait())


class MyceliumWebRTCPrivateDialer(WebRTCPrivateTransport):
    """Mycelium /webrtc dial implementation interoperable with js-libp2p."""

    async def dial(self, maddr: Multiaddr):
        if not self.can_dial(maddr):
            raise WebRTCConnectionError(f"Not a relay-based WebRTC multiaddr: {maddr}")
        if self._host is None:
            raise WebRTCConnectionError(
                "Private WebRTC dialer requires its libp2p host"
            )
        from aiortc import RTCSessionDescription
        from libp2p.transport.webrtc._aiortc_helpers import (
            close_peer_connection,
            create_peer_connection,
            wait_for_connected,
            wire_pc_to_connection,
        )
        from libp2p.transport.webrtc.connection import WebRTCConnection
        from libp2p.transport.webrtc.signaling_pb.signaling_pb2 import SignalingMessage

        remote_peer = _remote_peer_id(maddr)
        circuit_addr = _circuit_address(maddr, remote_peer)
        host = self._host
        bridge = await self._ensure_bridge()
        stream = None
        relay_socket = None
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
            relay_transport = (
                host.get_network().transport_manager.transport_for_dialing(relay_addr)
            )
            relay_socket = await relay_transport.dial(relay_addr)
            await host.upgrade_outbound_connection(relay_socket, relay_peer)
            # Ownership transfers to the upgraded relay connection. Until
            # then, cancellation or upgrade failure must close the raw socket.
            relay_socket = None
            # py-libp2p's CircuitV2Transport closes its HOP stream for
            # explicit rejection and its own read timeout, but its cleanup
            # currently does not catch Trio cancellation. Defer cancellation
            # until that bounded CONNECT exchange has either returned a raw
            # connection or completed its own failure cleanup.
            with trio.CancelScope(shield=True):
                relay_raw = await self._relay_transport.dial_peer_info(
                    PeerInfo(remote_peer, [circuit_addr]),
                    relay_info=PeerInfo(relay_peer, [relay_addr]),
                )
            relay_connection = await host.upgrade_outbound_connection(
                relay_raw, remote_peer
            )
            relay_raw = None
            stream = await host.new_stream(remote_peer, [WEBRTC_SIGNALING_PROTOCOL_ID])
            rtc_cert = getattr(self._certificate, "_rtc_certificate", None)
            if rtc_cert is None:
                raise WebRTCConnectionError(
                    "aiortc-backed WebRTC certificate is unavailable"
                )
            pc = await bridge.run_coro(
                create_peer_connection(rtc_cert, ice_servers=self._config.ice_servers)
            )
            connection = WebRTCConnection(
                peer_id=remote_peer,
                bridge=bridge,
                is_initiator=True,
                config=self._config,
                remote_addrs=[maddr],
            )
            wire_pc_to_connection(pc, connection)

            async def create_init_channel():
                return pc.createDataChannel("init")

            init_channel = await bridge.run_coro(create_init_channel())

            async def close_init_channel_on_open():
                if init_channel.readyState == "open":
                    init_channel.close()
                    return

                def on_open():
                    init_channel.close()

                init_channel.on("open", on_open)

            await bridge.run_coro(close_init_channel_on_open())
            offer = await bridge.run_coro(pc.createOffer())
            offer_message = SignalingMessage(
                type=SignalingMessage.SDP_OFFER, data=offer.sdp.encode("utf-8")
            )
            offer_payload = b"\x08\x00" + offer_message.SerializeToString()
            await stream.write(encode_uvarint(len(offer_payload)) + offer_payload)
            await bridge.run_coro(pc.setLocalDescription(offer))
            answer_message = await read_signaling_message(stream)
            if answer_message.type != SignalingMessage.SDP_ANSWER:
                raise WebRTCConnectionError("Browser did not respond with SDP_ANSWER")
            answer_sdp = answer_message.data.decode("utf-8", errors="strict")
            await bridge.run_coro(
                pc.setRemoteDescription(
                    RTCSessionDescription(sdp=answer_sdp, type="answer")
                )
            )
            for candidate in _local_ice_candidates(pc.localDescription.sdp):
                await write_signaling_message(
                    stream,
                    SignalingMessage(
                        type=SignalingMessage.ICE_CANDIDATE,
                        data=json.dumps(candidate, separators=(",", ":")).encode(
                            "utf-8"
                        ),
                    ),
                )
            connected = trio.Event()
            connection_error: list[BaseException] = []

            async def wait_for_ice_connection() -> None:
                try:
                    await bridge.run_coro(
                        wait_for_connected(pc, timeout=self._config.handshake_timeout)
                    )
                except Exception as error:  # noqa: BLE001 - aiortc exposes several unrelated connection errors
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
                                raise WebRTCConnectionError(
                                    "Expected ICE_CANDIDATE from browser"
                                )
                            candidate = _remote_ice_candidate(message.data)
                            if candidate is not None:
                                await bridge.run_coro(pc.addIceCandidate(candidate))
                except Exception:
                    if not connected.is_set():
                        raise
                finally:
                    nursery.cancel_scope.cancel()
            if connection_error:
                raise WebRTCConnectionError(
                    f"WebRTC ICE connection failed: {connection_error[0]}"
                )
            await _wait_channel_state(
                bridge, init_channel, "closed", self._config.handshake_timeout
            )
            await stream.close()
            stream = None
            await relay_connection.close()
            relay_connection = None
            await connection.start()
            return connection
        except (Exception, trio.Cancelled) as error:
            if stream is not None:
                with trio.CancelScope(shield=True):
                    try:
                        await stream.reset()
                    except Exception as cleanup_error:  # noqa: BLE001
                        logger.debug(
                            "Could not reset failed private WebRTC signaling stream: %s",
                            cleanup_error,
                        )
            with trio.CancelScope(shield=True):
                try:
                    if relay_connection is not None:
                        await relay_connection.close()
                    elif relay_raw is not None:
                        await relay_raw.close()
                    elif relay_socket is not None:
                        await relay_socket.close()
                except Exception as cleanup_error:  # noqa: BLE001
                    logger.debug(
                        "Could not close failed private WebRTC relay connection: %s",
                        cleanup_error,
                    )
            if connection is not None:
                with trio.CancelScope(shield=True):
                    await connection.close()
            elif pc is not None:
                with trio.CancelScope(shield=True):
                    try:
                        await bridge.run_coro(close_peer_connection(pc))
                    except Exception as cleanup_error:  # noqa: BLE001
                        logger.debug(
                            "Could not close failed private WebRTC peer connection: %s",
                            cleanup_error,
                        )
            if isinstance(error, (WebRTCConnectionError, trio.Cancelled)):
                raise
            raise WebRTCConnectionError(
                f"Private WebRTC dial failed: {error}"
            ) from error


def install_private_webrtc_dialer(host: Any):
    """Register WebSocket, Circuit Relay v2 and the private /webrtc dialer."""
    import ssl

    import certifi
    from libp2p.relay.circuit_v2 import CircuitV2Protocol, CircuitV2Transport
    from libp2p.relay.circuit_v2.config import RelayConfig, RelayRole
    from libp2p.transport.websocket.transport import WebsocketConfig, WebsocketTransport

    network = host.get_network()
    manager = network.transport_manager
    private_transport = MyceliumWebRTCPrivateDialer(
        private_key=host.get_private_key(), host=host
    )
    relay_protocol = CircuitV2Protocol(host, allow_hop=False)
    relay_transport = CircuitV2Transport(
        host, relay_protocol, RelayConfig(roles=RelayRole(0))
    )
    relay_ca_file = os.environ.get("MYCELIUM_LIBP2P_RELAY_CA_FILE") or certifi.where()
    websocket_transport = WebsocketTransport(
        network.upgrader,
        config=WebsocketConfig(proxy_url=""),
        tls_client_config=ssl.create_default_context(cafile=relay_ca_file),
    )
    websocket_transport.set_background_nursery(network.background_nursery)
    private_transport._relay_transport = relay_transport
    manager.add_transport(private_transport)
    manager.add_transport(websocket_transport)
    return private_transport
