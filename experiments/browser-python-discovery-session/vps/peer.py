"""Run an isolated Mycelium libp2p test peer on the Strato VPS."""
from __future__ import annotations

import asyncio
import json
import logging
import signal
import sys
from pathlib import Path

SERVER_SITE = Path('/home/ig/mycelium-server/.venv/lib/python3.11/site-packages')
if str(SERVER_SITE) not in sys.path:
    sys.path.append(str(SERVER_SITE))

from bot.peer import PeerNode
from bot.protocol import Identity
from bot.store import PeerStore

SIGNAL_URL = 'wss://discover.unfilter.ing:8443'
PUBLIC_IPV4 = '217.154.78.152'
LISTEN_PORT = 32000
DATA_DIR = Path('/home/ig/mycelium-libp2p-test/state')


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format='[%(asctime)s] %(levelname)s %(message)s')
    DATA_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    identity = Identity.create()
    store = PeerStore(DATA_DIR / 'peer.sqlite3')
    node = PeerNode(
        identity,
        store,
        mode='hoarder',
        display_name='Mycelium VPS Interop Test',
        bio='Temporary public-network libp2p interoperability peer.',
        libp2p_enabled=True,
        libp2p_listen_host='0.0.0.0',
        libp2p_port=LISTEN_PORT,
        libp2p_data_dir=DATA_DIR / 'transport',
        libp2p_advertise_ip=PUBLIC_IPV4,
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)

    try:
        await node._start_libp2p_transport()
        print('READY ' + json.dumps({
            'fingerprint': identity.node_id,
            'peerId': node.libp2p_peer_id,
            'addresses': node.libp2p_addresses,
            'listenPort': LISTEN_PORT,
        }, separators=(',', ':')), flush=True)
        run_task = asyncio.create_task(node.run(SIGNAL_URL))
        stop_task = asyncio.create_task(stop.wait())
        done, _ = await asyncio.wait({run_task, stop_task}, return_when=asyncio.FIRST_COMPLETED)
        if run_task in done:
            await run_task
        else:
            run_task.cancel()
            await asyncio.gather(run_task, return_exceptions=True)
    finally:
        await node.close()
        store.close()
        print('STOPPED', flush=True)


if __name__ == '__main__':
    asyncio.run(main())
