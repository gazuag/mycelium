#!/usr/bin/env python3
import argparse
import ipaddress
import json
import logging
import re
import uuid
from pathlib import Path
from typing import Sequence

import trio
from multiaddr import Multiaddr

from libp2p import new_host
from libp2p.abc import IHost
from libp2p.custom_types import TProtocol
from libp2p.crypto.ed25519 import create_new_key_pair
from libp2p.identity_utils import identity_exists, load_identity, save_identity
from libp2p.network.exceptions import SwarmException
from libp2p.network.stream.exceptions import StreamError, StreamEOF
from libp2p.network.stream.net_stream import INetStream
from libp2p.peer.id import ID
from libp2p.protocol_muxer.exceptions import MultiselectClientError
from libp2p.transport.webrtc.config import WebRTCTransportConfig
from libp2p.transport.webrtc.transport import WebRTCDirectTransport

PROTOCOL = '/mycelium-interop-test/1.0.0'
REVERSE_PROTOCOL = '/mycelium-interop-reverse/1.0.0'
MAX_MESSAGE_BYTES = 1024 * 1024
LOGGER = logging.getLogger('webrtc_direct_poc')


def parse_args() -> argparse.Namespace:
    project_dir = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description='WebRTC Direct-only Python echo peer')
    parser.add_argument(
        '--listen-host',
        default='127.0.0.1',
        help='local bind address (default: loopback; use 0.0.0.0 only when needed)',
    )
    parser.add_argument(
        '--port',
        type=int,
        default=0,
        help='UDP port (default: OS-assigned; use a fixed port for remote tests)',
    )
    parser.add_argument(
        '--advertise-ip',
        help='replace the first advertised IPv4 address, e.g. a manually verified public IP',
    )
    parser.add_argument(
        '--data-dir',
        type=Path,
        default=project_dir / 'data',
        help='isolated identity directory (default: <project>/data)',
    )
    parser.add_argument('--debug', action='store_true', help='enable debug logging')
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error('--port must be between 0 and 65535')
    try:
        listen_ip = ipaddress.ip_address(args.listen_host)
    except ValueError as error:
        parser.error(f'--listen-host must be an IPv4 address: {error}')
    if listen_ip.version != 4:
        parser.error('--listen-host currently supports IPv4 only')
    args.listen_host = str(listen_ip)
    if args.advertise_ip is not None:
        try:
            ip = ipaddress.ip_address(args.advertise_ip)
        except ValueError as error:
            parser.error(f'--advertise-ip must be an IP address: {error}')
        if ip.version != 4:
            parser.error('--advertise-ip currently supports IPv4 only')
        if args.port == 0:
            parser.error('--advertise-ip requires a fixed --port')
        if args.listen_host not in ('0.0.0.0', args.advertise_ip):
            parser.error(
                '--advertise-ip requires --listen-host 0.0.0.0 or the same IPv4 address'
            )
    return args


def create_addrs_factory(advertise_ip: str | None):
    def addrs_factory(addresses: Sequence[Multiaddr]) -> list[Multiaddr]:
        direct_addresses = [
            address for address in addresses if '/webrtc-direct/' in str(address)
        ]
        if not direct_addresses:
            return []
        if advertise_ip is None:
            return direct_addresses
        for address in direct_addresses:
            text = str(address)
            if text.startswith('/ip4/'):
                return [
                    Multiaddr(re.sub(r'^/ip4/[^/]+', f'/ip4/{advertise_ip}', text, count=1))
                ]
        raise RuntimeError('No IPv4 WebRTC Direct listen address is available to advertise')

    return addrs_factory


async def read_json_line(stream: INetStream) -> dict[str, object]:
    data = bytearray()
    while len(data) <= MAX_MESSAGE_BYTES:
        remaining = MAX_MESSAGE_BYTES + 1 - len(data)
        chunk = await stream.read(min(4096, remaining))
        if not chunk:
            raise ValueError('Stream ended before the newline-delimited message')
        data.extend(chunk)
        newline_index = data.find(b'\n')
        if newline_index >= 0:
            if newline_index + 1 != len(data):
                raise ValueError('Unexpected trailing data after the message')
            value = json.loads(data[:newline_index].decode('utf-8'))
            if not isinstance(value, dict):
                raise ValueError('Message must be a JSON object')
            return value
    raise ValueError(f'Message exceeded {MAX_MESSAGE_BYTES} bytes')


async def send_reverse_exchange(
    host: IHost, remote_peer: ID, server_peer_id: str
) -> None:
    request_id = uuid.uuid4().hex
    payload = f'Hello from Python {request_id[:8]}'
    reverse_stream: INetStream | None = None
    try:
        with trio.fail_after(15):
            reverse_stream = await host.new_stream(
                remote_peer, [TProtocol(REVERSE_PROTOCOL)]
            )
        LOGGER.info(
            'REVERSE_STREAM_OPEN peer=%s protocol=%s',
            remote_peer,
            reverse_stream.get_protocol(),
        )
        request = {
            'type': 'reverse-request',
            'id': request_id,
            'payload': payload,
            'pythonPeerId': server_peer_id,
        }
        await reverse_stream.write(
            (json.dumps(request, separators=(',', ':')) + '\n').encode('utf-8')
        )
        LOGGER.info(
            'REVERSE_REQUEST_SENT peer=%s id=%s payload=%s',
            remote_peer,
            request_id,
            payload,
        )
        with trio.fail_after(15):
            response = await read_json_line(reverse_stream)
        LOGGER.info(
            'REVERSE_RESPONSE_RECEIVED peer=%s response=%s', remote_peer, response
        )
        expected_payload = f'Browser received: {payload}'
        if (
            response.get('type') != 'reverse-response'
            or response.get('id') != request_id
            or response.get('payload') != expected_payload
            or response.get('pythonPeerId') != server_peer_id
            or response.get('browserPeerId') != str(remote_peer)
        ):
            raise ValueError(f'Unexpected reverse response: {response}')
        LOGGER.info(
            'REVERSE_EXCHANGE_OK peer=%s id=%s response=%s',
            remote_peer,
            request_id,
            response['payload'],
        )
    except (
        MultiselectClientError,
        StreamError,
        SwarmException,
        ValueError,
        trio.TooSlowError,
    ) as error:
        LOGGER.exception('REVERSE_EXCHANGE_FAILED peer=%s error=%s', remote_peer, error)
    finally:
        if reverse_stream is not None:
            await reverse_stream.close()


def create_stream_handler(host: IHost):
    server_peer_id = host.get_id().to_string()

    async def handle_stream(stream: INetStream) -> None:
        remote_peer = str(stream.muxed_conn.peer_id)
        reverse_peer: ID | None = None
        addresses = [
            str(address) for address in stream.muxed_conn.get_transport_addresses()
        ]
        connection_type = stream.muxed_conn.get_connection_type()
        LOGGER.info(
            'INBOUND_STREAM peer=%s protocol=%s transport=webRTC-direct '
            'connection_type=%s transport_addresses=%s',
            remote_peer,
            stream.get_protocol(),
            connection_type,
            addresses,
        )
        try:
            try:
                data = await stream.read(MAX_MESSAGE_BYTES + 1)
                if not data:
                    raise ValueError('Browser closed the stream without a request')
                if len(data) > MAX_MESSAGE_BYTES:
                    raise ValueError(f'Request exceeded {MAX_MESSAGE_BYTES} bytes')
                request = json.loads(data.decode('utf-8'))
                if not isinstance(request, dict):
                    raise ValueError('Request must be a JSON object')
                if request.get('type') != 'echo' or not isinstance(request.get('id'), str):
                    raise ValueError('Request must contain type="echo" and a string id')
                if not isinstance(request.get('payload'), str):
                    raise ValueError('Request payload must be a string')
            except (
                StreamEOF,
                UnicodeDecodeError,
                json.JSONDecodeError,
                ValueError,
            ) as error:
                LOGGER.warning('INVALID_REQUEST peer=%s error=%s', remote_peer, error)
                return

            response = {
                'type': 'echo',
                'id': request['id'],
                'payload': request['payload'],
                'serverPeerId': server_peer_id,
                'authenticatedRemotePeerId': remote_peer,
            }
            await stream.write(
                json.dumps(response, separators=(',', ':')).encode('utf-8')
            )
            reverse_peer = stream.muxed_conn.peer_id
            LOGGER.info(
                'ECHO_OK peer=%s id=%s payload_bytes=%d',
                remote_peer,
                request['id'],
                len(request['payload'].encode('utf-8')),
            )
        finally:
            await stream.close()
        LOGGER.debug('STREAM_CLOSED peer=%s', remote_peer)
        if reverse_peer is not None:
            await send_reverse_exchange(host, reverse_peer, server_peer_id)

    return handle_stream


async def run(args: argparse.Namespace) -> None:
    args.data_dir.mkdir(parents=True, exist_ok=True)
    identity_path = args.data_dir / 'webrtc-direct-identity.key'
    if identity_exists(identity_path):
        key_pair = load_identity(identity_path)
        LOGGER.info('Loaded persistent identity from %s', identity_path)
    else:
        key_pair = create_new_key_pair()
        save_identity(key_pair, identity_path)
        LOGGER.info('Created persistent identity at %s', identity_path)

    transport = WebRTCDirectTransport(
        private_key=key_pair.private_key,
        config=WebRTCTransportConfig(
            enable_sdp_http_harness=False,
            ice_servers=[],
        ),
    )
    host = new_host(
        key_pair=key_pair,
        transports=[transport],
        addrs_factory=create_addrs_factory(args.advertise_ip),
    )
    host.set_stream_handler(TProtocol(PROTOCOL), create_stream_handler(host))
    listen_addr = Multiaddr(
        f'/ip4/{args.listen_host}/udp/{args.port}/webrtc-direct'
    )

    async with host.run(listen_addrs=[listen_addr]):
        advertised_addresses = host.get_addrs()
        if not advertised_addresses:
            raise RuntimeError('No WebRTC Direct listen address was advertised')
        if args.advertise_ip is not None:
            expected_prefix = (
                f'/ip4/{args.advertise_ip}/udp/{args.port}/webrtc-direct/'
            )
            if not any(
                str(address).startswith(expected_prefix)
                for address in advertised_addresses
            ):
                raise RuntimeError(
                    'No advertised WebRTC Direct address matches the requested '
                    'public IPv4 and UDP port'
                )
        print(f'PEER_ID {host.get_id().to_string()}', flush=True)
        print(f'PROTOCOL {PROTOCOL}', flush=True)
        for address in advertised_addresses:
            print(f'LISTEN_MULTIADDR {address}', flush=True)
        LOGGER.info(
            'READY transport=webRTC-direct sdp_http_harness=false '
            'tcp=false relay=false data_dir=%s',
            args.data_dir,
        )
        await trio.sleep_forever()


def main() -> None:
    args = parse_args()
    logging.basicConfig(
        level=logging.DEBUG if args.debug else logging.INFO,
        format='%(asctime)s %(levelname)s %(name)s %(message)s',
    )
    try:
        trio.run(run, args)
    except KeyboardInterrupt:
        LOGGER.info('Stopping Python peer')


if __name__ == '__main__':
    main()
