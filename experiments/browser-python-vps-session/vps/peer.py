"""Run an isolated Mycelium libp2p test peer on the Strato VPS."""
from __future__ import annotations

import asyncio
import json
import logging
import sys
from pathlib import Path

SERVER_SITE = Path('/home/ig/mycelium-server/.venv/lib/python3.11/site-packages')
PEER_SITE = Path('/home/ig/mycelium-peer/.venv/lib/python3.11/site-packages')
for site in (SERVER_SITE, PEER_SITE):
    if str(site) not in sys.path:
        sys.path.append(str(site))

from bot.peer import PeerNode
from bot.protocol import Identity
from bot.store import PeerStore
import websockets

SIGNAL_URL = 'wss://discover.unfilter.ing:8443'
PUBLIC_IPV4 = '217.154.78.152'
LISTEN_PORT = 32000
DATA_DIR = Path('/home/ig/mycelium-libp2p-test/state-public')
LOOKUP_FILE = DATA_DIR / 'lookup.json'
STOP_FILE = DATA_DIR / 'stop'


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format='[%(asctime)s] %(levelname)s %(message)s')
    DATA_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    identity_path = DATA_DIR / 'identity.json'
    if identity_path.exists():
        saved_identity = json.loads(identity_path.read_text())
        identity = Identity.load(saved_identity['public_key'], saved_identity['private_key'])
    else:
        identity = Identity.create()
        identity_path.write_text(json.dumps({
            'public_key': identity.public_key,
            'private_key': identity.private_key,
        }, separators=(',', ':')))
        identity_path.chmod(0o600)
    store = PeerStore(DATA_DIR / 'peer.sqlite3')
    node = PeerNode(
        identity, store, mode='hoarder',
        display_name='Mycelium VPS Interop Test',
        bio='Temporary public-network libp2p interoperability peer.',
        libp2p_enabled=True,
        libp2p_listen_host='0.0.0.0',
        libp2p_port=LISTEN_PORT,
        libp2p_data_dir=DATA_DIR / 'transport',
        libp2p_advertise_ip=PUBLIC_IPV4,
    )
    original_authenticate = node._authenticate_profile

    def report_authentication(peer_id, packet):
        authenticated = original_authenticate(peer_id, packet)
        if authenticated:
            print('AUTHENTICATION_EVENT ' + json.dumps({
                'fingerprint': peer_id,
                'packetType': packet.get('type'),
                'publicKey': node.remote_keys.get(peer_id),
            }, separators=(',', ':')), flush=True)
        return authenticated

    node._authenticate_profile = report_authentication
    stop = asyncio.Event()
    expected_keys: dict[str, str] = {}
    authenticated_reported: set[str] = set()
    socket = None
    reader_task = None
    control_task = None

    try:
        await node._start_libp2p_transport()
        socket = await websockets.connect(
            SIGNAL_URL, ping_interval=20, ping_timeout=20,
            close_timeout=5, max_size=1_048_576,
        )
        node.signalling = socket

        async def read_discovery() -> None:
            async for raw in socket:
                try:
                    message = json.loads(raw)
                except (TypeError, json.JSONDecodeError):
                    continue
                await node._handle_discovery_packet(message)

        async def control_loop() -> None:
            while not stop.is_set():
                if STOP_FILE.exists():
                    STOP_FILE.unlink(missing_ok=True)
                    stop.set()
                    break
                if LOOKUP_FILE.exists():
                    try:
                        request = json.loads(LOOKUP_FILE.read_text())
                        LOOKUP_FILE.unlink(missing_ok=True)
                        fingerprint = request['fingerprint']
                        expected_keys[fingerprint] = request['publicKey']
                        await node._load_libp2p_addresses(fingerprint)
                        mappings = {
                            transport_id: bound_fingerprint
                            for transport_id, (bound_fingerprint, _) in node.libp2p_transport_peers.items()
                            if bound_fingerprint == fingerprint
                        }
                        print('MAPPED ' + json.dumps({
                            'fingerprint': fingerprint,
                            'peerMappings': mappings,
                            'publicDialAddresses': 0,
                        }, separators=(',', ':')), flush=True)
                    except Exception as error:
                        logging.exception('Binding lookup control failed: %s', error)
                for fingerprint, public_key in list(expected_keys.items()):
                    if fingerprint in node.authenticated and fingerprint not in authenticated_reported:
                        authenticated_reported.add(fingerprint)
                        print('AUTHENTICATED ' + json.dumps({
                            'fingerprint': fingerprint,
                            'publicKey': node.remote_keys.get(fingerprint),
                            'publicKeyMatchesExpected': node.remote_keys.get(fingerprint) == public_key,
                        }, separators=(',', ':')), flush=True)
                await asyncio.sleep(0.25)

        reader_task = asyncio.create_task(read_discovery())
        await node._publish_libp2p_binding()
        print('READY ' + json.dumps({
            'fingerprint': identity.node_id,
            'peerId': node.libp2p_peer_id,
            'addresses': node.libp2p_addresses,
            'listenPort': LISTEN_PORT,
        }, separators=(',', ':')), flush=True)
        control_task = asyncio.create_task(control_loop())
        await stop.wait()
    finally:
        node.signalling = None
        if control_task is not None:
            control_task.cancel()
            await asyncio.gather(control_task, return_exceptions=True)
        if reader_task is not None:
            reader_task.cancel()
            await asyncio.gather(reader_task, return_exceptions=True)
        if socket is not None:
            await socket.close()
        await node.close()
        store.close()
        print('STOPPED', flush=True)


if __name__ == '__main__':
    asyncio.run(main())
