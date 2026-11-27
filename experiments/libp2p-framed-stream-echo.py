import argparse
import trio
from multiaddr import Multiaddr
from libp2p import new_host
from libp2p.custom_types import TProtocol
from libp2p.crypto.ed25519 import create_new_key_pair
from libp2p.transport.webrtc.config import WebRTCTransportConfig
from libp2p.transport.webrtc.transport import WebRTCDirectTransport
from libp2p.network.stream.exceptions import StreamError, StreamEOF
from bot.stream_framing import FrameDecoder, encode_frame

PROTOCOL = '/mycelium/peer-session/1.0.0'

async def run(port: int):
    key = create_new_key_pair()
    transport = WebRTCDirectTransport(
        private_key=key.private_key,
        config=WebRTCTransportConfig(enable_sdp_http_harness=False, ice_servers=[]),
    )
    host = new_host(key_pair=key, transports=[transport], enable_tcp=False,
                    enable_quic=False, enable_websocket=False)
    async def handle(stream):
        decoder = FrameDecoder()
        try:
            while True:
                chunk = await stream.read(65536)
                if not chunk:
                    decoder.finish()
                    break
                for frame in decoder.feed(chunk):
                    await stream.write(encode_frame(frame))
        except (StreamError, StreamEOF):
            pass
        finally:
            await stream.close()
    host.set_stream_handler(TProtocol(PROTOCOL), handle)
    async with host.run(listen_addrs=[Multiaddr(f'/ip4/127.0.0.1/udp/{port}/webrtc-direct')]):
        print('READY', host.get_id().to_string(), *(str(a) for a in host.get_addrs()), flush=True)
        await trio.sleep_forever()

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=0)
    args = parser.parse_args()
    trio.run(run, args.port)
