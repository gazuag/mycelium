from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
from typing import Any

import bot.peer as peer_module
from bot.peer import PeerNode
from bot.protocol import Identity
from bot.store import PeerStore


def write_json_atomic(path: Path, value: dict[str, Any]) -> None:
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, separators=(",", ":")), encoding="utf-8")
    temporary.replace(path)


async def run_worker(args: argparse.Namespace) -> None:
    data_dir = args.data_dir
    data_dir.mkdir(parents=True, exist_ok=True)
    identity = Identity.create()
    store = PeerStore(data_dir / "store.sqlite3")

    if os.environ.get("MYCELIUM_TEST_ALLOW_LOCAL_BOOTSTRAP") == "true":
        original = peer_module.validate_transport_address
        peer_module.validate_transport_address = (
            lambda address, peer_id, _policy="public": original(address, peer_id, "local")
        )
    node = PeerNode(
        identity,
        store,
        libp2p_enabled=True,
        libp2p_listen_host="127.0.0.1",
        libp2p_port=0,
        libp2p_data_dir=data_dir / "libp2p",
    )
    try:
        await node._start_libp2p_transport()
        record = node._get_local_transport_binding()
        if not isinstance(record, dict):
            raise RuntimeError("Python PeerNode did not create its local signed transport binding")
        write_json_atomic(args.ready_file, {
            "fingerprint": identity.node_id,
            "peer_id": node.libp2p_peer_id,
            "addresses": node.libp2p_addresses,
            "record": record,
        })

        deadline = asyncio.get_running_loop().time() + 60
        while not args.go_file.exists():
            if asyncio.get_running_loop().time() >= deadline:
                raise TimeoutError("test controller did not release worker")
            await asyncio.sleep(0.05)

        run_task = asyncio.create_task(node.run("ws://127.0.0.1:1"))
        try:
            while not args.stop_file.exists():
                write_json_atomic(args.status_file, {
                    "fingerprint": identity.node_id,
                    "authenticated": sorted(node.authenticated),
                    "connected": sorted(node.connected_peers()),
                })
                if run_task.done():
                    await run_task
                    raise RuntimeError("PeerNode.run exited before stop signal")
                await asyncio.sleep(0.1)
        finally:
            node.stopping = True
            try:
                await asyncio.wait_for(run_task, timeout=8)
            except asyncio.TimeoutError:
                run_task.cancel()
                await asyncio.gather(run_task, return_exceptions=True)
    finally:
        await node.close()
        store.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--ready-file", type=Path, required=True)
    parser.add_argument("--go-file", type=Path, required=True)
    parser.add_argument("--stop-file", type=Path, required=True)
    parser.add_argument("--status-file", type=Path, required=True)
    args = parser.parse_args()
    asyncio.run(run_worker(args))


if __name__ == "__main__":
    main()
