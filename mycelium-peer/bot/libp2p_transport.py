"""Optional py-libp2p WebRTC Direct transport hosted inside the asyncio peer."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import stat
from pathlib import Path
from typing import Any, Callable

from .protocol import MAX_PACKET_BYTES
from .stream_framing import FrameDecoder, FrameError, encode_frame

PROTOCOL = "/mycelium/peer-session/1.0.0"
READ_CHUNK_BYTES = 64 * 1024
DIAL_TIMEOUT_SECONDS = 15
RELAY_DIAL_TIMEOUT_SECONDS = 90
MAX_CONCURRENT_LIBP2P_DIALS = 4
STREAM_WRITE_TIMEOUT_SECONDS = 15
STREAM_CLOSE_TIMEOUT_SECONDS = 5
BINDING_HANDSHAKE_TIMEOUT_SECONDS = 10
MAX_BINDING_HANDSHAKE_BYTES = 16 * 1024
BINDING_HANDSHAKE_TYPE = "MYCELIUM_BINDING_HANDSHAKE"


class Libp2pUnavailable(RuntimeError):
    pass


class Libp2pTransport:
    """Runs Trio as a guest in the peer's existing asyncio event loop."""

    def __init__(
        self,
        data_dir: Path,
        listen_host: str,
        port: int,
        *,
        on_link: Callable[[str, "Libp2pPeerLink"], None],
        on_message: Callable[[str, str, "Libp2pPeerLink"], None],
        resolve_peer: Callable[[str], str | None],
        get_local_binding: Callable[[], dict[str, Any] | None],
        verify_remote_binding: Callable[[str, dict[str, Any], str | None], str],
        advertise_ip: str | None = None,
        relay_multiaddr: str | None = None,
    ):
        self.data_dir = data_dir
        self.listen_host = listen_host
        self.port = port
        self.on_link = on_link
        self.on_message = on_message
        self.resolve_peer = resolve_peer
        self.get_local_binding = get_local_binding
        self.verify_remote_binding = verify_remote_binding
        self.advertise_ip = advertise_ip
        self.relay_multiaddr = relay_multiaddr
        self.loop = asyncio.get_running_loop()
        self._ready: asyncio.Future[tuple[str, list[str]]] = self.loop.create_future()
        self._stopped: asyncio.Future[None] = self.loop.create_future()
        self._trio_token: Any = None
        self._nursery: Any = None
        self._cancel_scope: Any = None
        self._host: Any = None
        self._private_dialer: Any = None
        self._dial_locks: dict[str, Any] = {}
        self._dial_semaphore: Any = None
        self._started = False
        self._stopping = False

    async def start(self) -> tuple[str, list[str]]:
        if self._started:
            raise RuntimeError("libp2p transport is already started")
        try:
            import trio
        except ImportError as error:
            raise Libp2pUnavailable(
                "Install the optional mycelium-peer/requirements-libp2p.txt dependencies"
            ) from error
        self._started = True
        try:
            trio.lowlevel.start_guest_run(
                self._run_guest,
                run_sync_soon_threadsafe=self.loop.call_soon_threadsafe,
                done_callback=self._guest_done,
            )
        except BaseException:
            self._started = False
            raise
        try:
            return await asyncio.wait_for(self._ready, timeout=30)
        except BaseException:
            await self.stop()
            raise

    async def _run_guest(self) -> None:
        import trio
        from multiaddr import Multiaddr
        from libp2p import new_host
        from libp2p.custom_types import TProtocol
        from libp2p.identity.identify import (
            ID as IDENTIFY_PROTOCOL,
            identify_handler_for,
        )
        from libp2p.crypto.ed25519 import create_new_key_pair
        from libp2p.identity_utils import identity_exists, load_identity, save_identity
        from libp2p.transport.webrtc.config import WebRTCTransportConfig
        from libp2p.transport.webrtc.transport import WebRTCDirectTransport

        if self.data_dir.is_symlink():
            raise ValueError("libp2p transport-key directory must not be a symbolic link")
        self.data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            self.data_dir.chmod(0o700)
        except OSError as error:
            raise PermissionError(
                "Could not restrict libp2p transport-key directory permissions"
            ) from error
        identity_path = self.data_dir / "libp2p-ed25519.key"
        if identity_path.is_symlink():
            raise ValueError("libp2p transport identity file must not be a symbolic link")
        if identity_exists(identity_path):
            try:
                os.chmod(identity_path, 0o600)
            except OSError as error:
                raise PermissionError(
                    "Could not restrict libp2p transport-key file permissions"
                ) from error
            if stat.S_IMODE(identity_path.stat().st_mode) != 0o600:
                raise PermissionError("libp2p transport-key file must have owner-only permissions")
            key_pair = load_identity(identity_path)
        else:
            key_pair = create_new_key_pair()
            save_identity(key_pair, identity_path)
            os.chmod(identity_path, 0o600)
        transport = WebRTCDirectTransport(
            private_key=key_pair.private_key,
            config=WebRTCTransportConfig(enable_sdp_http_harness=False, ice_servers=[]),
        )
        addrs_factory = None
        if self.advertise_ip is not None:
            import re

            def addrs_factory(addresses: Any) -> list[Any]:
                rewritten = []
                for address in addresses:
                    text = str(address)
                    if "/webrtc-direct/" not in text:
                        continue
                    if text.startswith("/ip4/"):
                        text = re.sub(r"^/ip4/[^/]+", f"/ip4/{self.advertise_ip}", text, count=1)
                        rewritten.append(Multiaddr(text))
                return rewritten

        host = new_host(
            key_pair=key_pair,
            transports=[transport],
            addrs_factory=addrs_factory,
            enable_tcp=False,
            enable_quic=False,
            enable_websocket=False,
        )
        # js-libp2p opens Identify immediately after transport negotiation.
        # py-libp2p does not install this handler automatically, so register it
        # explicitly before accepting browser connections.
        host.set_stream_handler(IDENTIFY_PROTOCOL, identify_handler_for(host))
        host.set_stream_handler(TProtocol(PROTOCOL), self._handle_stream)
        listen_addr = Multiaddr(f"/ip4/{self.listen_host}/udp/{self.port}/webrtc-direct")
        self._trio_token = trio.lowlevel.current_trio_token()
        async with trio.open_nursery() as nursery:
            self._nursery = nursery
            async with host.run(listen_addrs=[listen_addr]):
                self._host = host
                self._dial_locks = {}
                self._dial_semaphore = trio.Semaphore(MAX_CONCURRENT_LIBP2P_DIALS)
                if self.relay_multiaddr is not None:
                    from .private_webrtc import install_private_webrtc_dialer

                    self._private_dialer = install_private_webrtc_dialer(host)
                addresses = [str(address) for address in host.get_addrs()]
                peer_id = host.get_id().to_string()
                self.loop.call_soon_threadsafe(self._set_ready, peer_id, addresses)
                with trio.CancelScope() as cancel_scope:
                    self._cancel_scope = cancel_scope
                    await trio.sleep_forever()
            self._host = None
            self._nursery = None

    def _set_ready(self, peer_id: str, addresses: list[str]) -> None:
        if not self._ready.done():
            self._ready.set_result((peer_id, addresses))

    def _guest_done(self, result: Any) -> None:
        try:
            result.unwrap()
        except BaseException as error:

            def fail(error: BaseException = error) -> None:
                if not self._ready.done():
                    self._ready.set_exception(error)
                if not self._stopped.done():
                    self._stopped.set_result(None)

            self.loop.call_soon_threadsafe(fail)
        else:
            self.loop.call_soon_threadsafe(self._resolve_stopped)

    def _resolve_stopped(self) -> None:
        if not self._stopped.done():
            self._stopped.set_result(None)

    async def _submit(
        self, operation: Callable[[], Any], *, timeout: float | None = None
    ) -> Any:
        if self._trio_token is None or self._nursery is None or self._stopping:
            raise ConnectionError("libp2p transport is not running")
        future = self.loop.create_future()
        operation_scope: dict[str, Any] = {}
        cancel_requested = False

        async def run_operation() -> None:
            import trio

            with trio.CancelScope() as cancel_scope:
                operation_scope["scope"] = cancel_scope
                if cancel_requested:
                    cancel_scope.cancel()
                try:
                    if timeout is None:
                        value = await operation()
                    else:
                        with trio.fail_after(timeout):
                            value = await operation()
                except BaseException as error:
                    self.loop.call_soon_threadsafe(
                        self._set_future_exception, future, error
                    )
                else:
                    self.loop.call_soon_threadsafe(
                        self._set_future_result, future, value
                    )
                finally:
                    if operation_scope.get("scope") is cancel_scope:
                        operation_scope.pop("scope", None)

        def schedule() -> None:
            if self._nursery is None:
                self._set_future_exception(
                    future, ConnectionError("libp2p transport stopped")
                )
                return
            self._nursery.start_soon(run_operation)

        self._trio_token.run_sync_soon(schedule)
        try:
            return await future
        except asyncio.CancelledError:
            cancel_requested = True
            cancel_scope = operation_scope.get("scope")
            if cancel_scope is not None and self._trio_token is not None:
                try:
                    self._trio_token.run_sync_soon(cancel_scope.cancel)
                except RuntimeError:
                    pass
            raise

    @staticmethod
    def _set_future_result(future: asyncio.Future[Any], value: Any) -> None:
        if not future.done():
            future.set_result(value)

    @staticmethod
    def _set_future_exception(future: asyncio.Future[Any], error: BaseException) -> None:
        if not future.done():
            future.set_exception(error)

    async def _call_on_asyncio(self, callback: Callable[[], Any]) -> Any:
        import trio

        async def invoke() -> Any:
            return callback()

        future = asyncio.run_coroutine_threadsafe(invoke(), self.loop)
        try:
            return await trio.to_thread.run_sync(future.result)
        except BaseException:
            future.cancel()
            raise

    async def _exchange_binding_handshake(
        self, stream: Any, local_binding: dict[str, Any]
    ) -> dict[str, Any]:
        import trio

        payload = json.dumps(
            {
                "type": BINDING_HANDSHAKE_TYPE,
                "binding": local_binding,
            },
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
        if not payload or len(payload) > MAX_BINDING_HANDSHAKE_BYTES:
            raise FrameError("signed transport-binding handshake exceeds the configured limit")
        await stream.write(encode_frame(payload, max_frame_bytes=MAX_BINDING_HANDSHAKE_BYTES))

        decoder = FrameDecoder(max_frame_bytes=MAX_BINDING_HANDSHAKE_BYTES)
        with trio.fail_after(BINDING_HANDSHAKE_TIMEOUT_SECONDS):
            while True:
                chunk = await stream.read(READ_CHUNK_BYTES)
                if not chunk:
                    decoder.finish()
                    raise ConnectionError(
                        "peer closed before its signed transport-binding handshake"
                    )
                frames = decoder.feed(chunk)
                if not frames:
                    continue
                if len(frames) != 1:
                    raise FrameError(
                        "unexpected extra frames before the transport-binding handshake"
                    )
                try:
                    message = json.loads(frames[0].decode("utf-8", errors="strict"))
                except (
                    UnicodeDecodeError,
                    json.JSONDecodeError,
                    RecursionError,
                ) as error:
                    raise FrameError("transport-binding handshake is not valid JSON") from error
                if (
                    not isinstance(message, dict)
                    or set(message) != {"type", "binding"}
                    or message.get("type") != BINDING_HANDSHAKE_TYPE
                    or not isinstance(message.get("binding"), dict)
                ):
                    raise FrameError(
                        "stream did not begin with a signed Mycelium transport-binding handshake"
                    )
                return message["binding"]

    async def _with_peer_dial_lock(
        self, transport_peer_id: str, operation: Callable[[], Any]
    ) -> Any:
        import trio

        if self._dial_semaphore is None:
            raise ConnectionError("libp2p dial coordinator is not running")
        # Acquire the peer lock before a global dial slot. Duplicate attempts
        # must not occupy every slot while waiting for the same peer.
        dial_lock = self._dial_locks.setdefault(transport_peer_id, trio.Lock())
        async with dial_lock:
            async with self._dial_semaphore:
                return await operation()

    async def _ensure_private_connection(
        self, remote_id: Any, remote_address: Any
    ) -> None:
        import trio

        if self._private_dialer is None:
            raise ConnectionError(
                "Relay-assisted WebRTC is not enabled; configure the trusted relay multiaddr"
            )
        swarm = self._host.get_network()
        existing = [
            connection
            for connection in swarm.get_connections(remote_id)
            if not connection.is_closed
        ]
        if existing:
            return

        connection = await self._private_dialer.dial(remote_address)
        try:
            await swarm.add_conn(connection, direction="outbound")
        except BaseException:
            # add_conn closes connections on its known admission failures;
            # close again defensively for unexpected errors.
            with trio.CancelScope(shield=True):
                try:
                    await connection.close()
                except Exception as cleanup_error:
                    logging.debug(
                        "Could not close private WebRTC connection after registration failure: %s",
                        cleanup_error,
                    )
            raise

    async def dial(
        self, transport_peer_id: str, address: str, mycelium_peer_id: str
    ) -> "Libp2pPeerLink":
        from multiaddr import Multiaddr
        from libp2p.custom_types import TProtocol
        from libp2p.peer.id import ID
        from libp2p.peer.peerinfo import PeerInfo

        remote_id = ID.from_string(transport_peer_id)
        remote_address = Multiaddr(address)

        local_binding = self.get_local_binding()
        if not isinstance(local_binding, dict):
            raise ConnectionError("Local signed transport binding is unavailable")

        async def open_stream() -> tuple[Any, dict[str, Any]]:
            async def connect_and_open_stream() -> tuple[Any, dict[str, Any]]:
                if "/p2p-circuit/" in address:
                    await self._ensure_private_connection(remote_id, remote_address)
                else:
                    await self._host.connect(PeerInfo(remote_id, [remote_address]))
                stream = await self._host.new_stream(remote_id, [TProtocol(PROTOCOL)])
                try:
                    remote_binding = await self._exchange_binding_handshake(
                        stream, local_binding
                    )
                    return stream, remote_binding
                except BaseException:
                    await stream.reset()
                    raise

            return await self._with_peer_dial_lock(
                transport_peer_id, connect_and_open_stream
            )

        dial_timeout = (
            RELAY_DIAL_TIMEOUT_SECONDS if "/p2p-circuit/" in address else DIAL_TIMEOUT_SECONDS
        )
        stream, remote_binding = await self._submit(
            open_stream,
            timeout=dial_timeout + BINDING_HANDSHAKE_TIMEOUT_SECONDS + 1,
        )
        try:
            verified_peer = self.verify_remote_binding(
                transport_peer_id, remote_binding, mycelium_peer_id
            )
            if verified_peer != mycelium_peer_id:
                raise ConnectionError(
                    "Signed peer-session binding does not match the requested Mycelium identity"
                )
            link = Libp2pPeerLink(self, mycelium_peer_id, stream, outgoing=True)

            async def start_reader() -> None:
                self._nursery.start_soon(self._read_stream, stream, link)

            await self._submit(start_reader)
            self.on_link(mycelium_peer_id, link)
            return link
        except BaseException:
            try:
                await self._submit(lambda: stream.reset())
            except Exception:
                pass
            raise

    async def _handle_stream(self, stream: Any) -> None:
        import trio

        transport_peer_id = str(stream.muxed_conn.peer_id)
        try:
            local_binding = await self._call_on_asyncio(self.get_local_binding)
            if not isinstance(local_binding, dict):
                raise ConnectionError("Local signed transport binding is unavailable")
            remote_binding = await self._exchange_binding_handshake(stream, local_binding)
            expected_fingerprint = await self._call_on_asyncio(
                lambda: self.resolve_peer(transport_peer_id)
            )
            mycelium_peer_id = await self._call_on_asyncio(
                lambda: self.verify_remote_binding(
                    transport_peer_id, remote_binding, expected_fingerprint
                )
            )
            link = Libp2pPeerLink(self, mycelium_peer_id, stream, outgoing=False)
            self.loop.call_soon_threadsafe(self.on_link, mycelium_peer_id, link)
            await self._read_stream(stream, link)
        except trio.Cancelled:
            raise
        except Exception as error:
            logging.warning(
                "Rejected libp2p peer-session handshake from transport peer %s: %s",
                transport_peer_id,
                error,
            )
            try:
                await stream.reset()
            except Exception:
                pass

    async def _read_stream(self, stream: Any, link: "Libp2pPeerLink") -> None:
        import trio

        decoder = FrameDecoder(max_frame_bytes=MAX_PACKET_BYTES)
        try:
            while True:
                chunk = await stream.read(READ_CHUNK_BYTES)
                if not chunk:
                    decoder.finish()
                    break
                for frame in decoder.feed(chunk):
                    try:
                        raw = frame.decode("utf-8", errors="strict")
                    except UnicodeDecodeError as error:
                        raise FrameError("packet frame is not valid UTF-8") from error
                    self.loop.call_soon_threadsafe(self.on_message, link.peer_id, raw, link)
        except trio.Cancelled:
            raise
        except Exception as error:
            logging.debug("libp2p stream closed for %s: %s", link.peer_id, error)
            try:
                await stream.reset()
            except Exception:
                pass
        finally:
            link._mark_closed()
            with trio.CancelScope(shield=True):
                try:
                    await stream.close()
                except Exception:
                    pass

    async def stop(self) -> None:
        if not self._started or self._stopping:
            if self._started and not self._stopped.done():
                await self._stopped
            return
        self._stopping = True
        token, scope = self._trio_token, self._cancel_scope
        if token is not None and scope is not None:
            token.run_sync_soon(scope.cancel)
        if not self._stopped.done():
            try:
                await asyncio.wait_for(self._stopped, timeout=15)
            except asyncio.TimeoutError:
                logging.warning("Timed out waiting for py-libp2p Trio guest shutdown")
        self._host = None
        self._private_dialer = None
        self._dial_locks = {}
        self._dial_semaphore = None
        self._nursery = None
        self._trio_token = None
        self._cancel_scope = None


class Libp2pPeerLink:
    def __init__(self, transport: Libp2pTransport, peer_id: str, stream: Any, outgoing: bool):
        self.transport = transport
        self.peer_id = peer_id
        self.stream = stream
        self.outgoing = outgoing
        self.closed = False
        self.open_handled = False
        self.send_lock = asyncio.Lock()
        self.pending_ping: tuple[str, float] | None = None
        self.liveness_task: asyncio.Task[None] | None = None

    @property
    def is_open(self) -> bool:
        return not self.closed

    async def send(self, message: str) -> None:
        # Trio streams permit only one concurrent writer. Application packets can
        # arrive while the initial HELLO/profile handshake is still being sent,
        # so serialize every frame on this link.
        async with self.send_lock:
            if self.closed:
                raise ConnectionError(f"peer {self.peer_id} is unavailable")
            payload = message.encode("utf-8")
            frame = encode_frame(payload, max_frame_bytes=MAX_PACKET_BYTES)
            try:
                await self.transport._submit(
                    lambda: self.stream.write(frame),
                    timeout=STREAM_WRITE_TIMEOUT_SECONDS,
                )
            except Exception as error:
                await self.close()
                raise ConnectionError(f"libp2p send to {self.peer_id} failed") from error

    def start_liveness(self) -> None:
        if self.liveness_task is None or self.liveness_task.done():
            self.liveness_task = asyncio.create_task(self._liveness_loop())

    def record_pong(self, ping_id: Any) -> None:
        if self.pending_ping and ping_id == self.pending_ping[0]:
            self.pending_ping = None

    async def _liveness_loop(self) -> None:
        await asyncio.sleep(15)
        node = getattr(self, "node", None)
        if node is None or self.peer_id not in node.authenticated:
            await self.close()
            return
        while self.is_open:
            await asyncio.sleep(30)
            if not self.is_open:
                return
            if self.pending_ping:
                if asyncio.get_running_loop().time() - self.pending_ping[1] >= 60:
                    await self.close()
                    return
                continue
            import time
            import uuid
            from datetime import datetime, timezone

            ping_id = str(uuid.uuid4())
            self.pending_ping = (ping_id, time.monotonic())
            try:
                await node.send_packet(
                    self.peer_id,
                    "PING",
                    {
                        "pingId": ping_id,
                        "sentAt": datetime.now(timezone.utc)
                        .isoformat(timespec="milliseconds")
                        .replace("+00:00", "Z"),
                    },
                )
            except (ConnectionError, ValueError):
                await self.close()
                return

    def _mark_closed(self, *, schedule_cleanup: bool = True) -> None:
        if self.closed:
            return
        self.closed = True
        task = self.liveness_task
        if task is not None and task is not asyncio.current_task():
            self.transport.loop.call_soon_threadsafe(task.cancel)
        node = getattr(self, "node", None)
        if node is not None and schedule_cleanup:
            self.transport.loop.call_soon_threadsafe(self._cleanup_node)

    def _cleanup_node(self) -> None:
        node = getattr(self, "node", None)
        if node is None or node.links.get(self.peer_id) is not self:
            # A replaced link may close after its successor is registered. Its
            # cleanup must not erase the successor's authenticated peer state.
            return
        node.authenticated.discard(self.peer_id)
        node.remote_keys.pop(self.peer_id, None)
        node.feed_sync_started.discard(self.peer_id)
        feed_sync = node.feed_syncs.pop(self.peer_id, None)
        if feed_sync:
            node._cancel_feed_sync_timer(feed_sync)
        node.rate_windows.pop(self.peer_id, None)
        node.find_rate_windows.pop(self.peer_id, None)
        node._fail_parent_lookups(self.peer_id)
        node.links.pop(self.peer_id, None)
        node.libp2p_direct_wait_until.pop(self.peer_id, None)
        node.libp2p_relay_retry.pop(self.peer_id, None)

    async def close(self) -> None:
        if self.closed:
            return
        self._mark_closed(schedule_cleanup=False)
        self._cleanup_node()
        try:
            await self.transport._submit(
                lambda: self.stream.close(), timeout=STREAM_CLOSE_TIMEOUT_SECONDS
            )
        except Exception:
            pass
