import { multiaddr } from '@multiformats/multiaddr';
import { WebSocketsSecure } from '@multiformats/multiaddr-matcher';

export interface SecureRelayAddress {
  address: ReturnType<typeof multiaddr>;
  origin: string;
}

export function parseSecureRelayAddress(value: string): SecureRelayAddress {
  if (!value.trim()) throw new Error('Libp2p relay multiaddr must not be empty');

  let address: ReturnType<typeof multiaddr>;
  try {
    address = multiaddr(value.trim());
  } catch {
    throw new Error('Libp2p relay address must be a valid secure WSS multiaddr');
  }

  const components = address.getComponents();
  const names = components.map(({ name }) => name);
  if (!WebSocketsSecure.matches(address)
    || !names.includes('tls')
    || !names.includes('ws')
    || !names.includes('tcp')
    || !['dns', 'dns4', 'dns6', 'ip4', 'ip6'].some((name) => names.includes(name))
    || names[names.length - 1] !== 'p2p') {
    throw new Error('Libp2p relay address must be a secure WSS multiaddr ending in a relay Peer ID');
  }

  const host = components.find(({ name }) => ['dns', 'dns4', 'dns6', 'ip4', 'ip6'].includes(name))?.value;
  const port = components.find(({ name }) => name === 'tcp')?.value;
  if (!host || !port) throw new Error('Libp2p relay address must include a host and TCP port');

  const hostname = host.includes(':') ? `[${host}]` : host;
  const parsedPort = Number(port);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new Error('Libp2p relay address has an invalid TCP port');
  }
  const origin = new URL(`wss://${hostname}:${parsedPort}`).origin;
  return { address, origin };
}
