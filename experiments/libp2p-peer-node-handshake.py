"""Loopback test harness for a real PeerNode over the optional libp2p adapter."""
import asyncio
import json
import sys
import tempfile
import types
from pathlib import Path
# The harness does not open discovery WebSockets; the optional peer transport is tested in isolation.
websockets = types.ModuleType("websockets")
websockets.connect = None
websockets.ConnectionClosed = type("ConnectionClosed", (Exception,), {})
sys.modules.setdefault("websockets", websockets)
from bot.peer import PeerNode
from bot.protocol import Identity
from bot.store import PeerStore

async def main():
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        peer_identity = Identity.create()
        browser_identity = Identity.create()
        store = PeerStore(root / "peer.sqlite")
        node = PeerNode(
            peer_identity,
            store,
            mode="social",
            libp2p_enabled=True,
            libp2p_data_dir=root / "transport",
            libp2p_listen_host="127.0.0.1",
            libp2p_port=0,
        )
        # Test-only resolver: production resolves this from a verified signed binding.
        node._resolve_libp2p_peer = lambda _transport_peer_id: browser_identity.node_id
        authenticated = asyncio.Event()
        original_authenticate = node._authenticate_profile
        def track_authentication(peer_id, packet):
            valid = original_authenticate(peer_id, packet)
            if valid and peer_id == browser_identity.node_id:
                authenticated.set()
            return valid
        node._authenticate_profile = track_authentication
        try:
            await node._start_libp2p_transport()
            print("READY", json.dumps({
                "peerId": node.libp2p_peer_id,
                "addresses": node.libp2p_addresses,
                "browserIdentity": {
                    "fingerprint": browser_identity.node_id,
                    "publicKey": browser_identity.public_key,
                    "privateKey": browser_identity.private_key,
                },
            }), flush=True)
            await asyncio.wait_for(authenticated.wait(), timeout=60)
            print("AUTHENTICATED", browser_identity.node_id,
                  "publicKeyVerified=" + str(node.remote_keys.get(browser_identity.node_id) == browser_identity.public_key),
                  flush=True)
            await asyncio.sleep(0.5)
        finally:
            await node.close()
            store.close()
            print("STOPPED", flush=True)

asyncio.run(main())
