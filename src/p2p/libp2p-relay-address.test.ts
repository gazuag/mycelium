import { describe, expect, it } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { parseSecureRelayAddress } from './libp2p-relay-address';

describe('parseSecureRelayAddress', () => {
  it('accepts a pinned WSS relay multiaddr and returns only its origin for CSP', async () => {
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const parsed = parseSecureRelayAddress(`/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`);

    expect(parsed.address.toString()).toContain('/tls/ws/p2p/');
    expect(parsed.origin).toBe('wss://relay.example.net');
  });

  it('rejects insecure, incomplete, and malformed relay multiaddrs', async () => {
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    for (const address of [
      `/dns4/relay.example.net/tcp/443/ws/p2p/${relayPeerId}`,
      `/dns4/relay.example.net/tcp/443/tls/ws`,
      '/dns4/relay.example.net/tcp/not-a-port/tls/ws/p2p/peer',
      'not-a-multiaddr'
    ]) {
      expect(() => parseSecureRelayAddress(address)).toThrow(/relay address|multiaddr/i);
    }
  });
});
