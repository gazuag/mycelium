import type { PrivateKey } from '@libp2p/interface';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { multiaddr } from '@multiformats/multiaddr';
import { identify } from '@libp2p/identify';
import { noise } from '@libp2p/noise';
import { webRTC, webRTCDirect } from '@libp2p/webrtc';
import { webSockets } from '@libp2p/websockets';
import { yamux } from '@libp2p/yamux';
import { createLibp2p } from 'libp2p';

export async function createLocalBrowserLibp2pNode(privateKey: PrivateKey) {
  return createLibp2p({
    privateKey,
    addresses: { listen: ['/p2p-circuit', '/webrtc'] },
    transports: [webSockets(), webRTC(), webRTCDirect(), circuitRelayTransport()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify() },
    // Localhost is intentionally allowed only in this test factory.
    connectionGater: { denyDialMultiaddr: async () => false }
  });
}


export function createLocalBrowserSessionNode<T extends { dial: unknown }>(node: T): T {
  return new Proxy(node, {
    get(target, property) {
      if (property === 'dial') {
        return (address: unknown, options?: unknown) => {
          const raw = typeof address === 'string' ? address : String(address);
          const rewritten = raw.replace(/\/ip4\/8\.8\.8\.8(?=\/)/g, '/ip4/127.0.0.1');
          const dial = target.dial as (address: unknown, options?: unknown) => unknown;
          return dial.call(target, rewritten === raw ? address : multiaddr(rewritten), options);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}
