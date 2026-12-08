import { describe, expect, it } from 'vitest';
import {
  classifyTransportAddressScope,
  parseTransportAddress,
  validateTransportAddress
} from './transport-address-policy';

const PEER = 'peerDeviceA';
const HASH = 'uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A';

function direct(hostProtocol: string, host: string, peerId = PEER, port = '41000', hash = HASH): string {
  return `/${hostProtocol}/${host}/udp/${port}/webrtc-direct/certhash/${hash}/p2p/${peerId}`;
}

function relay(hostProtocol: string, host: string, peerId = PEER): string {
  return `/${hostProtocol}/${host}/tcp/443/tls/ws/p2p/relayPeerA/p2p-circuit/webrtc/p2p/${peerId}`;
}

describe('shared transport address policy', () => {
  it('parses supported direct IPv4/IPv6 and relay DNS/IP forms', () => {
    expect(parseTransportAddress(direct('ip4', '8.8.8.8'), PEER)).toMatchObject({
      type: 'webrtc-direct', hostProtocol: 'ip4', scope: 'public'
    });
    expect(parseTransportAddress(direct('ip4', '8.8.8.8', PEER, '443'), PEER))
      .toMatchObject({ type: 'webrtc-direct', port: 443 });
    expect(parseTransportAddress(direct('ip6', '2001:4860:4860::8888'), PEER)).toMatchObject({
      type: 'webrtc-direct', hostProtocol: 'ip6', scope: 'public'
    });
    expect(parseTransportAddress(relay('dns4', 'relay.example.test'), PEER)).toMatchObject({
      type: 'relay-webrtc', hostProtocol: 'dns4', scope: 'unknown'
    });
    expect(parseTransportAddress(relay('ip4', '192.0.2.10'), PEER)).toMatchObject({
      type: 'relay-webrtc', hostProtocol: 'ip4', scope: 'reserved'
    });
    expect(parseTransportAddress(direct('ip4', '192.168.1.10'), PEER).scope).toBe('private');
  });

  it('enforces exact protocol order, terminal peer ID, ports, and SHA-256 certhashes', () => {
    const invalid = [
      [direct('ip4', '8.8.8.8', 'otherPeer'), 'PEER_ID_MISMATCH'],
      [direct('ip4', '8.8.8.8').slice(0, -PEER.length - 5) + 'x', 'INVALID_ADDRESS'],
      [direct('ip4', '8.8.8.8', PEER, '0'), 'INVALID_ADDRESS'],
      [direct('ip4', '8.8.8.8', PEER, '00443'), 'INVALID_ADDRESS'],
      [direct('ip4', '8.8.8.8', PEER, '65536'), 'INVALID_ADDRESS'],
      [`/ip4/8.8.8.8/udp/41000/webrtc/p2p/${PEER}`, 'INVALID_ADDRESS'],
      [relay('dns4', 'relay.example.test').replace('/p2p-circuit/', '/'), 'INVALID_ADDRESS'],
      [direct('ip4', '8.8.8.8').replace('/udp/41000/', '/webrtc-direct/udp/41000/'), 'INVALID_ADDRESS'],
      [direct('ip4', '8.8.8.8', PEER, '41000', 'uEiTest'), 'INVALID_ADDRESS'],
      [direct('ip4', '2001:4860::1'), 'INVALID_ADDRESS'],
      [relay('dns4', '192.0.2.1'), 'INVALID_ADDRESS'],
      [direct('ip4', '8.8.8.8') + 'x'.repeat(2049), 'INVALID_ADDRESS']
    ] as const;
    for (const [address, code] of invalid) {
      expect(() => parseTransportAddress(address, PEER)).toThrow(
        expect.objectContaining({ code })
      );
    }
  });

  it('applies public/local policy and exposes scope for literal and DNS hosts', () => {
    expect(() => validateTransportAddress(direct('ip4', '192.0.2.1'), PEER, 'public'))
      .toThrow(expect.objectContaining({ code: 'ADDRESS_POLICY' }));
    expect(() => validateTransportAddress(relay('dns4', 'relay.example.test'), PEER, 'public'))
      .toThrow(expect.objectContaining({ code: 'ADDRESS_POLICY' }));
    for (const host of ['localhost', 'relay.local', 'relay.test', 'relay.invalid', 'relay.example']) {
      expect(() => validateTransportAddress(relay('dns4', host), PEER, 'public'))
        .toThrow(expect.objectContaining({ code: 'ADDRESS_POLICY' }));
    }
    expect(() => validateTransportAddress(direct('ip4', '8.8.8.8'), PEER, 'local'))
      .toThrow(expect.objectContaining({ code: 'ADDRESS_POLICY' }));
    expect(validateTransportAddress(direct('ip4', '192.168.1.10'), PEER, 'local').scope)
      .toBe('private');
    expect(classifyTransportAddressScope(relay('dns4', 'relay.example.test'), PEER)).toBe('unknown');

    const vectors: Array<[string, string, string]> = [
      ['ip4', '8.8.8.8', 'public'],
      ['ip4', '10.0.0.1', 'private'],
      ['ip4', '127.0.0.1', 'loopback'],
      ['ip4', '169.254.1.1', 'link-local'],
      ['ip4', '100.64.0.1', 'reserved'],
      ['ip4', '192.0.2.1', 'reserved'],
      ['ip4', '224.0.0.1', 'reserved'],
      ['ip6', '2001:4860:4860::8888', 'public'],
      ['ip6', 'fd12::1', 'private'],
      ['ip6', '::1', 'loopback'],
      ['ip6', 'fe80::1', 'link-local'],
      ['ip6', '2001:db8::1', 'reserved'],
      ['ip6', '2002:c000:201::1', 'reserved'],
      ['ip6', '3fff::1', 'reserved'],
      ['ip6', 'ff02::1', 'reserved']
    ];
    for (const [protocol, host, scope] of vectors) {
      expect(classifyTransportAddressScope(direct(protocol, host), PEER)).toBe(scope);
    }
  });
});
