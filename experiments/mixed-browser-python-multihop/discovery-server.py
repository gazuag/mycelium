"""Run the real local discovery server without peer-list broadcasts for a directed topology test."""
import asyncio
import json
import os
import sys

sys.path.insert(0, os.getcwd())
import server


async def suppress_peer_list(*_args, **_kwargs):
    return None


async def empty_peer_list(message, websocket, client_id):
    request_id = message.get("requestId")
    if isinstance(request_id, str):
        await websocket.send(json.dumps({"type": "peer-list", "peers": [], "requestId": request_id}))


server.broadcast_peer_list = suppress_peer_list
server.handle_peer_list_request = empty_peer_list
asyncio.run(server.main())
