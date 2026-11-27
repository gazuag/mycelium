"""Three independent Python PeerNodes over loopback libp2p WebRTC Direct."""
from __future__ import annotations
import asyncio, hashlib, json, logging, sys, tempfile, time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

sys.path.append(str(Path(__file__).resolve().parents[1] / "mycelium-server/.venv/lib/python3.11/site-packages"))
from bot.peer import PeerNode
from bot.protocol import Identity, canonicalize, canonicalize_v3
from bot.store import PeerStore

logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(message)s")


def emit(value: dict[str, Any]) -> None:
    print(json.dumps(value, separators=(",", ":")), flush=True)


def make_post(identity: Identity) -> dict[str, Any]:
    immutable = {
        "object_type": "mycelium.post",
        "author": identity.public_key,
        "created_at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "payload": {"content": "three-peer replication and tombstone test"},
        "replication_policy": {"replication_budget": 3},
    }
    content_hash = hashlib.sha256(canonicalize_v3(immutable).encode()).hexdigest()
    object_id = hashlib.sha256((content_hash + str(time.time_ns())).encode()).hexdigest()
    proof = canonicalize_v3({"domain": "mycelium.object-signature.v3", "object_id": object_id, "content_hash": content_hash})
    return {**immutable, "object_id": object_id, "object_id_version": 3, "content_hash": content_hash, "signature": identity.sign(proof)}


def make_delete_request(identity: Identity, target: dict[str, Any]) -> dict[str, Any]:
    created = datetime.now(timezone.utc)
    immutable = {
        "object_type": "mycelium.delete-request", "author": identity.public_key,
        "created_at": created.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "expires_at": (created + timedelta(minutes=2)).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "payload": {
            "command": "delete", "target_object_id": target["object_id"],
            "target_object_type": target["object_type"], "target_author": target["author"],
            "target_created_at": target["created_at"], "target_object_id_version": 3,
            "target_content_hash": target["content_hash"], "target_author_proof": target["signature"],
        },
        "replication_policy": {"replication_budget": 3},
    }
    canonical = canonicalize(immutable)
    return {**immutable, "object_id": hashlib.sha256(canonical.encode()).hexdigest(), "signature": identity.sign(canonical)}


async def wait_for(predicate, label: str, timeout: float = 15.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.025)
    raise TimeoutError("Timed out waiting for " + label)


async def peer_process(data_dir: Path) -> None:
    data_dir.mkdir(parents=True, exist_ok=True)
    identity = Identity.create()
    store = PeerStore(data_dir / "objects.sqlite3")
    node = PeerNode(identity, store, mode="hoarder", libp2p_enabled=True,
                    libp2p_data_dir=data_dir / "transport", libp2p_listen_host="127.0.0.1", libp2p_port=0)
    original_receive = node.receive_object_from
    original_send = node.send
    original_find_response = node._handle_find_response

    async def track_receive(peer_id: str, value: Any):
        result = await original_receive(peer_id, value)
        emit({"event": "OBJECT_RECEIVED", "objectId": value.get("object_id") if isinstance(value, dict) else None, "result": result})
        return result

    async def track_send(peer_id: str, packet: dict[str, Any]):
        emit({"event": "PACKET_SENT", "peerId": peer_id, "type": packet.get("type"), "payload": packet.get("payload", {})})
        await original_send(peer_id, packet)

    async def track_find_response(peer_id: str, packet: dict[str, Any]):
        emit({"event": "FIND_RESPONSE_RECEIVED", "peerId": peer_id, "payload": packet.get("payload", {})})
        await original_find_response(peer_id, packet)

    node.receive_object_from = track_receive
    node.send = track_send
    node._handle_find_response = track_find_response
    await node._start_libp2p_transport()
    address = next(value for value in node.libp2p_addresses if "/webrtc-direct/" in value)
    emit({"event": "READY", "fingerprint": identity.node_id, "peerId": node.libp2p_peer_id, "address": address})

    async def handle(command: dict[str, Any]) -> None:
        command_id = command.get("id")
        op = command.get("op")
        try:
            if op == "DIAL":
                remote_transport = command["peerId"]
                remote_fingerprint = command["fingerprint"]
                node.libp2p_transport_peers[remote_transport] = (remote_fingerprint, time.time() + 3600)
                await node.libp2p_transport.dial(remote_transport, command["address"], remote_fingerprint)
                await wait_for(lambda: remote_fingerprint in node.authenticated, "outbound peer authentication")
                emit({"reply": command_id, "ok": True, "authenticated": remote_fingerprint in node.authenticated})
            elif op == "MAP":
                node.libp2p_transport_peers[command["peerId"]] = (command["fingerprint"], time.time() + 3600)
                emit({"reply": command_id, "ok": True})
            elif op == "MAKE_POST":
                value = make_post(identity)
                result = await node.receive_object_from("external-test-source", value)
                emit({"reply": command_id, "ok": True, "result": result, "object": value})
            elif op == "MAKE_DELETE":
                value = make_delete_request(identity, command["target"])
                result = await node.receive_object_from("external-test-source", value)
                emit({"reply": command_id, "ok": True, "result": result, "object": value})
            elif op == "STORE":
                result = await node.receive_object_from("external-test-source", command["object"])
                emit({"reply": command_id, "ok": True, "result": result})
            elif op == "SEND":
                await node.send_packet(command["peerId"], command["type"], command["payload"])
                emit({"reply": command_id, "ok": True})
            elif op == "DROP":
                link = node.links.get(command["peerId"])
                if link:
                    await link.close()
                emit({"reply": command_id, "ok": True})
            elif op == "REMOVE_OBJECT":
                with store.db:
                    store.db.execute("DELETE FROM objects WHERE object_id = ?", (command["objectId"],))
                emit({"reply": command_id, "ok": True})
            elif op == "GC":
                store.object_cache_limit_bytes = int(command.get("limit", 1))
                store._prune_objects()
                emit({"reply": command_id, "ok": True, "usage": store.usage()})
            elif op == "STATE":
                object_id = command.get("objectId")
                emit({"reply": command_id, "ok": True,
                      "authenticated": sorted(node.authenticated),
                      "object": bool(object_id and store.get_object(object_id)),
                      "tombstoned": bool(object_id and store.is_tombstoned(object_id)),
                      "deleteRequest": bool(command.get("deleteRequestId") and store.get_object(command["deleteRequestId"])),
                      "connected": node.connected_peers()})
            elif op == "STOP":
                emit({"reply": command_id, "ok": True})
                raise EOFError
            else:
                raise ValueError("unknown operation")
        except EOFError:
            raise
        except Exception as error:
            emit({"reply": command_id, "ok": False, "error": type(error).__name__ + ": " + str(error)})

    try:
        while True:
            raw = await asyncio.get_running_loop().run_in_executor(None, sys.stdin.readline)
            if not raw:
                break
            try:
                await handle(json.loads(raw))
            except EOFError:
                break
    finally:
        await node.close()
        store.close()


class PeerClient:
    def __init__(self, process: asyncio.subprocess.Process, name: str):
        self.process, self.name = process, name
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.events: list[dict[str, Any]] = []
        self.sequence = 0
        self.reader = asyncio.create_task(self._read())

    async def _read(self) -> None:
        assert self.process.stdout
        async for raw in self.process.stdout:
            try:
                value = json.loads(raw)
            except json.JSONDecodeError:
                continue
            await self.queue.put(value)

    async def next_message(self, timeout: float = 15.0) -> dict[str, Any]:
        value = await asyncio.wait_for(self.queue.get(), timeout)
        if "event" in value:
            self.events.append(value)
        return value

    async def ready(self) -> dict[str, Any]:
        while True:
            value = await self.next_message(45)
            if value.get("event") == "READY":
                return value

    async def command(self, op: str, **kwargs: Any) -> dict[str, Any]:
        assert self.process.stdin
        self.sequence += 1
        command_id = f"{self.name}-{self.sequence}"
        self.process.stdin.write((json.dumps({"id": command_id, "op": op, **kwargs}) + "\n").encode())
        await self.process.stdin.drain()
        while True:
            value = await self.next_message(20)
            if value.get("reply") == command_id:
                if not value.get("ok"):
                    raise RuntimeError(f"{self.name} {op} failed: {value.get('error')}")
                return value

    async def wait_event(self, predicate, label: str, timeout: float = 15.0) -> dict[str, Any]:
        deadline = asyncio.get_running_loop().time() + timeout
        while asyncio.get_running_loop().time() < deadline:
            for index, event in enumerate(self.events):
                if predicate(event):
                    return self.events.pop(index)
            try:
                value = await self.next_message(max(0.01, deadline - asyncio.get_running_loop().time()))
            except asyncio.TimeoutError:
                break
            if value.get("event") and predicate(value):
                return value
        raise TimeoutError(f"{self.name} timed out waiting for {label}")

    async def close(self) -> None:
        if self.process.returncode is None:
            try:
                await self.command("STOP")
            except Exception:
                self.process.terminate()
            try:
                await asyncio.wait_for(self.process.wait(), 8)
            except asyncio.TimeoutError:
                self.process.kill()
                await self.process.wait()
        self.reader.cancel()
        await asyncio.gather(self.reader, return_exceptions=True)


async def wait_state(client, predicate, label: str, **kwargs):
    deadline = asyncio.get_running_loop().time() + 15
    while asyncio.get_running_loop().time() < deadline:
        state = await client.command("STATE", **kwargs)
        if predicate(state):
            return state
        await asyncio.sleep(0.05)
    raise TimeoutError("Timed out waiting for " + label)


async def run_test() -> None:
    script = str(Path(__file__).resolve())
    python = sys.executable
    with tempfile.TemporaryDirectory(prefix="mycelium-libp2p-three-peer-") as temp:
        clients: list[PeerClient] = []
        try:
            for name in ("A", "B", "C"):
                process = await asyncio.create_subprocess_exec(
                    python, script, "--peer", str(Path(temp) / name),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.DEVNULL,
                    env={**__import__("os").environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "mycelium-peer")},
                )
                clients.append(PeerClient(process, name))
            a, b, c = clients
            ready = await asyncio.gather(*(client.ready() for client in clients))

            # Map both identities before dialing; inbound stream authentication
            # uses the signed-binding identity mapping, represented here by
            # the test's explicit trusted mapping.
            await b.command("MAP", peerId=ready[0]["peerId"], fingerprint=ready[0]["fingerprint"])
            await a.command("DIAL", peerId=ready[1]["peerId"], fingerprint=ready[1]["fingerprint"], address=ready[1]["address"])
            await c.command("MAP", peerId=ready[1]["peerId"], fingerprint=ready[1]["fingerprint"])
            await b.command("DIAL", peerId=ready[2]["peerId"], fingerprint=ready[2]["fingerprint"], address=ready[2]["address"])

            await wait_state(a, lambda state: ready[1]["fingerprint"] in state["authenticated"], "A authenticating B")
            await wait_state(b, lambda state: ready[0]["fingerprint"] in state["authenticated"] and ready[2]["fingerprint"] in state["authenticated"], "B authenticating A and C")
            await wait_state(c, lambda state: ready[1]["fingerprint"] in state["authenticated"], "C authenticating B")
            print("PASS: three independent libp2p peer processes authenticated in an A-B-C chain")

            made = await a.command("MAKE_POST")
            target = made["object"]
            assert made["result"] == "stored"
            await wait_state(b, lambda state: state["object"], "B receiving replicated object", objectId=target["object_id"])
            await wait_state(c, lambda state: state["object"], "C receiving replicated object through B", objectId=target["object_id"])
            print("PASS: signed v3 object replicated A -> B -> C using OBJECT_STORE")

            await a.command("SEND", peerId=ready[1]["fingerprint"], type="OBJECT_STORE", payload={"object": target})
            await b.wait_event(lambda event: event.get("event") == "OBJECT_RECEIVED" and event.get("objectId") == target["object_id"] and event.get("result") == "duplicate", "duplicate OBJECT_STORE classification")
            c_stored_count = sum(event.get("event") == "OBJECT_RECEIVED" and event.get("objectId") == target["object_id"] and event.get("result") == "stored" for event in c.events)
            assert c_stored_count == 1
            print("PASS: duplicate OBJECT_STORE was idempotent and not re-replicated")

            await b.command("REMOVE_OBJECT", objectId=target["object_id"])
            request_id = "three-peer-find-" + str(time.time_ns())
            expires = (datetime.now(timezone.utc) + timedelta(seconds=4)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            await a.command("SEND", peerId=ready[1]["fingerprint"], type="FIND", payload={
                "requested_objects": [target["object_id"]], "object_id": target["object_id"],
                "requestId": request_id, "ttl": 1, "expiresAt": expires, "origin": ready[0]["fingerprint"],
            })
            response_event = await a.wait_event(
                lambda event: event.get("event") == "FIND_RESPONSE_RECEIVED"
                and event.get("payload", {}).get("requestId") == request_id,
                "multi-hop FIND response from C via B to A",
            )
            returned = response_event["payload"].get("objects", [])
            assert any(item.get("object_id") == target["object_id"] for item in returned)
            await b.wait_event(
                lambda event: event.get("event") == "PACKET_SENT" and event.get("type") == "FIND"
                and event.get("payload", {}).get("requestId") == request_id
                and event.get("payload", {}).get("ttl") == 0,
                "B forwarding FIND to C",
            )
            await wait_state(b, lambda state: state["object"], "B caching FIND result", objectId=target["object_id"])
            print("PASS: FIND traversed A -> B -> C; B aggregated C's result and returned it to A")

            await b.command("DROP", peerId=ready[2]["fingerprint"])
            await wait_state(b, lambda state: ready[2]["fingerprint"] not in state["connected"], "B observing C disconnect")
            await wait_state(c, lambda state: ready[1]["fingerprint"] not in state["connected"], "C observing B disconnect")
            print("PASS: C disconnected while A-B remained online")

            deleted = await a.command("MAKE_DELETE", target=target)
            delete_request = deleted["object"]
            assert deleted["result"] == "stored"
            await wait_state(b, lambda state: state["tombstoned"] and state["deleteRequest"], "B accepting delete request", objectId=target["object_id"], deleteRequestId=delete_request["object_id"])
            state_c_offline = await c.command("STATE", objectId=target["object_id"])
            assert not state_c_offline["tombstoned"]
            print("PASS: signed delete request reached B while C was offline")

            await b.command("DIAL", peerId=ready[2]["peerId"], fingerprint=ready[2]["fingerprint"], address=ready[2]["address"])
            await wait_state(b, lambda state: ready[2]["fingerprint"] in state["authenticated"], "B re-authenticating C")
            await wait_state(c, lambda state: ready[1]["fingerprint"] in state["authenticated"], "C re-authenticating B")
            print("PASS: C reconnected and re-authenticated to B")

            # Add a direct A-C edge so C can act as an intermediate FIND
            # aggregator: A asks C, C forwards to B, and B returns the signed
            # delete request that C missed while offline.
            await a.command("MAP", peerId=ready[2]["peerId"], fingerprint=ready[2]["fingerprint"])
            await c.command("DIAL", peerId=ready[0]["peerId"], fingerprint=ready[0]["fingerprint"], address=ready[0]["address"])
            await wait_state(a, lambda state: ready[2]["fingerprint"] in state["authenticated"], "A authenticating C")
            await wait_state(c, lambda state: ready[0]["fingerprint"] in state["authenticated"], "C authenticating A")
            sync_request_id = "three-peer-delete-sync-" + str(time.time_ns())
            sync_expires = (datetime.now(timezone.utc) + timedelta(seconds=4)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            await a.command("SEND", peerId=ready[2]["fingerprint"], type="FIND", payload={
                "requested_objects": [], "requestId": sync_request_id, "ttl": 1,
                "expiresAt": sync_expires, "origin": ready[0]["fingerprint"],
                "object_type": "mycelium.delete-request", "limit": 10,
            })
            recovered = await c.wait_event(
                lambda event: event.get("event") == "FIND_RESPONSE_RECEIVED"
                and event.get("payload", {}).get("requestId") == sync_request_id,
                "C receiving the delete request through FIND aggregation",
            )
            assert any(item.get("object_id") == delete_request["object_id"] for item in recovered["payload"].get("objects", []))
            await wait_state(c, lambda state: state["tombstoned"] and state["deleteRequest"], "C applying tombstone from FIND_RESPONSE", objectId=target["object_id"], deleteRequestId=delete_request["object_id"])
            print("PASS: returning C discovered the signed delete request and applied its tombstone")

            await c.command("GC", limit=1)
            after_gc = await c.command("STATE", objectId=target["object_id"], deleteRequestId=delete_request["object_id"])
            assert after_gc["tombstoned"] and after_gc["deleteRequest"] and not after_gc["object"]
            print("PASS: tombstone and signed delete request survived object-cache pruning")

            await b.command("SEND", peerId=ready[2]["fingerprint"], type="OBJECT_STORE", payload={"object": target})
            await c.wait_event(
                lambda event: event.get("event") == "OBJECT_RECEIVED"
                and event.get("objectId") == target["object_id"] and event.get("result") == "duplicate",
                "C refusing to store stale post after tombstone",
            )
            final_c = await c.command("STATE", objectId=target["object_id"], deleteRequestId=delete_request["object_id"])
            assert final_c["tombstoned"] and not final_c["object"] and final_c["deleteRequest"]
            print("PASS: C rejected stale object replay after tombstone propagation")

            checks = {
                "three_real_libp2p_peer_processes": True,
                "p256_authenticated_direct_sessions": True,
                "signed_object_replication_a_to_c": True,
                "duplicate_delivery_is_idempotent": True,
                "multi_hop_find_aggregation": True,
                "peer_disconnect_and_reconnect": True,
                "delete_request_retrieval_after_reconnect": True,
                "tombstone_blocks_stale_replay": True,
                "tombstone_survives_object_cache_gc": True,
            }
            emit({"event": "CHECKS", "checks": checks, "passed": sum(checks.values()), "total": len(checks)})
            print(f"PASS: {sum(checks.values())}/{len(checks)} three-peer network checks")
        finally:
            await asyncio.gather(*(client.close() for client in clients), return_exceptions=True)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--peer":
        asyncio.run(peer_process(Path(sys.argv[2])))
    else:
        asyncio.run(run_test())
