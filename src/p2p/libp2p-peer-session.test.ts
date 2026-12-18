import { webcrypto } from 'node:crypto';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { Connection, Stream } from '@libp2p/interface';
import type { Libp2p } from 'libp2p';
import { multiaddr } from '@multiformats/multiaddr';
import { describe, expect, it, vi } from 'vitest';

import { exportPrivateKey, exportPublicKey, generateIdentityKeyPair } from '../crypto/identity';
import { signTransportBinding, transportBindingFingerprint } from '../crypto/transport-binding';
import type { PeerConnectionManager } from './webrtc';
import {
  BrowserLibp2pPeerSessionAdapter,
  hasActiveTransportBindingAddress,
  selectBindingAddress
} from './libp2p-peer-session';
import { encodeLibp2pFrame, Libp2pDataChannelAdapter } from './libp2p-data-channel';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

class FakeStream extends EventTarget {
  maxReadBufferLength = 0;
  maxWriteBufferLength = 0;
  sent: Uint8Array[] = [];
  onSend?: () => void;
  abort = vi.fn((_error: Error) => this.dispatchEvent(new Event('close')));
  send = vi.fn((data: Uint8Array) => {
    this.sent.push(data);
    this.onSend?.();
    return true;
  });
  receive(data: Uint8Array) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

async function createFixture(localPeerIdOverride = '0000-local-peer') {
  const identity = await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(identity.publicKey);
  const privateKey = await exportPrivateKey(identity.privateKey);
  const fingerprint = await transportBindingFingerprint(publicKey);

  const localIdentity = await generateIdentityKeyPair();
  const localPublicKey = await exportPublicKey(localIdentity.publicKey);
  const localPrivateKey = await exportPrivateKey(localIdentity.privateKey);
  const localFingerprint = await transportBindingFingerprint(localPublicKey);
  const remoteTransportKey = await generateKeyPair('Ed25519');
  const remotePeerId = peerIdFromPrivateKey(remoteTransportKey).toString();
  let localTransportKey = await generateKeyPair('Ed25519');
  let localPeerId = peerIdFromPrivateKey(localTransportKey).toString();
  while (localPeerIdOverride === 'zzzz-local-peer' ? localPeerId < remotePeerId : localPeerId > remotePeerId) {
    localTransportKey = await generateKeyPair('Ed25519');
    localPeerId = peerIdFromPrivateKey(localTransportKey).toString();
  }
  const relayKey = await generateKeyPair('Ed25519');
  const relayPeerId = peerIdFromPrivateKey(relayKey).toString();
  const relayMultiaddr = '/dns4/relay.example.test/tcp/9443/tls/ws/p2p/' + relayPeerId;
  const address = relayMultiaddr + '/p2p-circuit/webrtc/p2p/' + remotePeerId;

  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + 23 * 60 * 60 * 1000);
  const toTimestamp = (value: Date) => value.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const record = await signTransportBinding({
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: 'mycelium:mainnet',
    mycelium_public_key: publicKey,
    mycelium_fingerprint: fingerprint,
    peer_id: remotePeerId,
    transport_key_type: 'libp2p-ed25519',
    revision: 0,
    issued_at: toTimestamp(issuedAt),
    expires_at: toTimestamp(expiresAt),
    revoked: false,
    address_leases: [{
      type: 'multiaddr',
      address,
      expires_at: toTimestamp(expiresAt)
    }]
  }, privateKey);

  const localRecord = await signTransportBinding({
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: 'mycelium:mainnet',
    mycelium_public_key: localPublicKey,
    mycelium_fingerprint: localFingerprint,
    peer_id: localPeerId,
    transport_key_type: 'libp2p-ed25519',
    revision: 0,
    issued_at: toTimestamp(issuedAt),
    expires_at: toTimestamp(expiresAt),
    revoked: false,
    address_leases: [
      {
        type: 'multiaddr',
        address: relayMultiaddr + '/p2p-circuit/webrtc/p2p/' + localPeerId,
        expires_at: toTimestamp(expiresAt)
      },
      {
        type: 'multiaddr',
        address: '/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/' + localPeerId,
        expires_at: toTimestamp(expiresAt)
      }
    ]
  }, localPrivateKey);

  const stream = new FakeStream();
  let remoteHandshakeRecord = record;
  const sendRemoteHandshake = (target: FakeStream = stream) => {
    const frame = encodeLibp2pFrame(new TextEncoder().encode(JSON.stringify({
      type: 'MYCELIUM_BINDING_HANDSHAKE',
      binding: remoteHandshakeRecord
    })));
    target.receive(frame);
  };
  stream.onSend = () => sendRemoteHandshake();
  const connection = {
    remotePeer: { toString: () => remotePeerId },
    remoteAddr: multiaddr('/ip4/203.0.113.10/udp/40000/webrtc/p2p/' + remotePeerId),
    direct: true,
    status: 'open',
    limits: undefined,
    newStream: vi.fn(async () => stream as unknown as Stream),
    close: vi.fn(async () => {}),
  } as unknown as Connection;

  let incomingHandler: ((stream: Stream, connection: Connection) => void | Promise<void>) | undefined;
  const node = {
    peerId: { toString: () => localPeerId },
    dial: vi.fn(async () => connection),
    handle: vi.fn(async (_protocol: string, handler: typeof incomingHandler) => {
      incomingHandler = handler;
    }),
    unhandle: vi.fn(async () => {})
  } as unknown as Libp2p;

  return {
    fingerprint,
    privateKey,
    localPeerId,
    localRecord,
    remotePeerId,
    sendRemoteHandshake: (target?: FakeStream) => sendRemoteHandshake(target),
    setRemoteHandshakeRecord: (value: typeof record) => { remoteHandshakeRecord = value; },
    relayMultiaddr,
    address,
    record,
    stream,
    connection,
    node,
    getIncomingHandler: () => incomingHandler
  };
}

describe('transport binding lease validity', () => {
  it('accepts a current, non-revoked binding with an unexpired multiaddr lease', async () => {
    const fixture = await createFixture();
    expect(hasActiveTransportBindingAddress(fixture.record)).toBe(true);
  });

  it('rejects a revoked binding even when its address lease has not expired', async () => {
    const fixture = await createFixture();
    const revoked = {
      ...fixture.record,
      binding: { ...fixture.record.binding, revoked: true }
    };
    expect(hasActiveTransportBindingAddress(revoked)).toBe(false);
  });

  it('rejects an expired binding and an expired address lease', async () => {
    const fixture = await createFixture();
    const expiredBinding = {
      ...fixture.record,
      binding: { ...fixture.record.binding, expires_at: '2000-01-01T00:00:00Z' }
    };
    const expiredLease = {
      ...fixture.record,
      binding: {
        ...fixture.record.binding,
        address_leases: fixture.record.binding.address_leases.map((lease) => ({
          ...lease,
          expires_at: '2000-01-01T00:00:00Z'
        }))
      }
    };
    expect(hasActiveTransportBindingAddress(expiredBinding)).toBe(false);
    expect(hasActiveTransportBindingAddress(expiredLease)).toBe(false);
  });
});

function createAdapter(fixture: Awaited<ReturnType<typeof createFixture>>, relay = fixture.relayMultiaddr) {
  return new BrowserLibp2pPeerSessionAdapter(fixture.node, relay, {
    getLocalBinding: () => fixture.localRecord
  });
}

describe('BrowserLibp2pPeerSessionAdapter', () => {
  it('waits for the previous libp2p connection to finish closing before redial', async () => {
    const fixture = await createFixture();
    const adapter = createAdapter(fixture);
    await adapter.start(() => {});
    let finishClose!: () => void;
    const closePromise = new Promise<void>((resolve) => { finishClose = resolve; });
    const connection = {
      ...fixture.connection,
      status: 'open',
      close: vi.fn(() => closePromise)
    } as unknown as Connection;
    const channel = new Libp2pDataChannelAdapter(fixture.stream as unknown as Stream);
    const internals = adapter as unknown as {
      trackSession: (peerId: string, channel: Libp2pDataChannelAdapter, connection: Connection) => void;
      waitForClosingConnection: (peerId: string) => Promise<void>;
    };

    internals.trackSession(fixture.remotePeerId, channel, connection);
    channel.close();

    let settled = false;
    const waiting = internals.waitForClosingConnection(fixture.remotePeerId).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    finishClose();
    await waiting;
    expect(settled).toBe(true);
    await adapter.stop();
  });

  it('keeps public-address policy by default and allows loopback only when explicitly requested', async () => {
    const fixture = await createFixture();
    const loopbackAddress = '/ip4/127.0.0.1/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/' + fixture.remotePeerId;
    const loopbackRecord = await signTransportBinding({
      ...fixture.record.binding,
      address_leases: [{
        type: 'multiaddr',
        address: loopbackAddress,
        expires_at: fixture.record.binding.expires_at
      }]
    }, fixture.privateKey);

    expect(() => selectBindingAddress(
      loopbackRecord, fixture.fingerprint, 'mycelium:mainnet'
    )).toThrow('Transport binding has no active WebRTC Direct or configured-relay address');
    expect(selectBindingAddress(
      loopbackRecord, fixture.fingerprint, 'mycelium:mainnet', undefined, 'local'
    ).address.toString()).toBe(loopbackAddress);
  });

  it('opens only a verified direct WebRTC stream and attaches it using the Mycelium fingerprint', async () => {
    const fixture = await createFixture();
    const adapter = createAdapter(fixture);
    await adapter.start(() => {});

    const manager = {
      attachExternalDataChannel: vi.fn((_remoteFingerprint: string, channel: { activate?: () => void }) => channel.activate?.())
    } as unknown as PeerConnectionManager;

    const channel = await adapter.connect(fixture.record, fixture.fingerprint, manager);

    expect(fixture.node.dial).toHaveBeenCalledOnce();
    expect((fixture.node.dial as any).mock.calls[0][0].toString()).toBe(fixture.address);
    expect(fixture.connection.newStream).toHaveBeenCalledWith(
      '/mycelium/peer-session/1.0.0',
      expect.objectContaining({ runOnLimitedConnection: true })
    );
    expect(manager.attachExternalDataChannel).toHaveBeenCalledWith(fixture.fingerprint, channel);
    expect(channel.readyState).toBe('open');
    expect(adapter.activeSessionCount).toBe(1);
    expect(adapter.hasSessionForTransportPeer(fixture.remotePeerId)).toBe(true);

    channel.close();
    expect(adapter.activeSessionCount).toBe(0);
    expect(adapter.hasSessionForTransportPeer(fixture.remotePeerId)).toBe(false);
    expect(fixture.connection.close).toHaveBeenCalledOnce();
    await adapter.stop();
  });

  it('dials a signed WebRTC Direct address and accepts the direct connection path', async () => {
    const fixture = await createFixture();
    const directAddress = `/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${fixture.remotePeerId}`;
    const directRecord = await signTransportBinding({
      ...fixture.record.binding,
      address_leases: [{
        type: 'multiaddr',
        address: directAddress,
        expires_at: fixture.record.binding.expires_at
      }]
    }, fixture.privateKey);
    (fixture.connection as any).remoteAddr = multiaddr(directAddress);
    const adapter = createAdapter(fixture);
    await adapter.start(() => {});
    const manager = { attachExternalDataChannel(_fingerprint: string, channel: { activate?: () => void }) { channel.activate?.(); } } as unknown as PeerConnectionManager;

    const channel = await adapter.connect(directRecord, fixture.fingerprint, manager);

    expect((fixture.node.dial as any).mock.calls[0][0].toString()).toBe(directAddress);
    expect(channel.readyState).toBe('open');
    await adapter.stop();
  });

  it('dials a public IPv6 WebRTC Direct address', async () => {
    const fixture = await createFixture();
    const directAddress = `/ip6/2606:4700:4700::1111/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${fixture.remotePeerId}`;
    const directRecord = await signTransportBinding({
      ...fixture.record.binding,
      address_leases: [{
        type: 'multiaddr',
        address: directAddress,
        expires_at: fixture.record.binding.expires_at
      }]
    }, fixture.privateKey);
    (fixture.connection as any).remoteAddr = multiaddr(directAddress);
    fixture.setRemoteHandshakeRecord(directRecord);
    const adapter = new BrowserLibp2pPeerSessionAdapter(fixture.node, undefined, { getLocalBinding: () => fixture.localRecord });
    await adapter.start(() => {});
    const manager = {
      attachExternalDataChannel(_fingerprint: string, channel: { activate?: () => void }) {
        channel.activate?.();
      }
    } as unknown as PeerConnectionManager;

    const channel = await adapter.connect(directRecord, fixture.fingerprint, manager);

    expect((fixture.node.dial as any).mock.calls[0][0].toString()).toBe(directAddress);
    expect(channel.readyState).toBe('open');
    await adapter.stop();
  });

  it('dials a verified public WebRTC Direct address without requiring a relay', async () => {
    const fixture = await createFixture();
    const directAddress = `/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${fixture.remotePeerId}`;
    const directRecord = await signTransportBinding({
      ...fixture.record.binding,
      address_leases: [{
        type: 'multiaddr',
        address: directAddress,
        expires_at: fixture.record.binding.expires_at
      }]
    }, fixture.privateKey);
    (fixture.connection as any).remoteAddr = multiaddr(directAddress);
    fixture.setRemoteHandshakeRecord(directRecord);
    const adapter = new BrowserLibp2pPeerSessionAdapter(fixture.node, undefined, { getLocalBinding: () => fixture.localRecord });
    await adapter.start(() => {});
    const manager = {
      attachExternalDataChannel(_fingerprint: string, channel: { activate?: () => void }) {
        channel.activate?.();
      }
    } as unknown as PeerConnectionManager;

    const channel = await adapter.connect(directRecord, fixture.fingerprint, manager);

    expect((fixture.node.dial as any).mock.calls[0][0].toString()).toBe(directAddress);
    expect(channel.readyState).toBe('open');
    await adapter.stop();
  });

  it('does not select a relay-only binding when no relay is configured', async () => {
    const fixture = await createFixture();
    const adapter = new BrowserLibp2pPeerSessionAdapter(fixture.node, undefined, { getLocalBinding: () => fixture.localRecord });
    await adapter.start(() => {});

    await expect(adapter.connect(fixture.record, fixture.fingerprint, {
      attachExternalDataChannel() {}
    } as unknown as PeerConnectionManager)).rejects.toThrow(
      'Transport binding has no active WebRTC Direct or configured-relay address'
    );
    expect(fixture.node.dial).not.toHaveBeenCalled();
    await adapter.stop();
  });

  it('does not dial private or reserved WebRTC Direct addresses from a signed binding', async () => {
    const fixture = await createFixture();
    const privateAddress = `/ip4/192.168.1.20/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${fixture.remotePeerId}`;
    const reservedAddress = `/ip4/192.0.2.1/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${fixture.remotePeerId}`;
    const privateRecord = await signTransportBinding({
      ...fixture.record.binding,
      address_leases: [
        { type: 'multiaddr', address: privateAddress, expires_at: fixture.record.binding.expires_at },
        { type: 'multiaddr', address: reservedAddress, expires_at: fixture.record.binding.expires_at }
      ]
    }, fixture.privateKey);
    const adapter = createAdapter(fixture);
    await adapter.start(() => {});
    const manager = { attachExternalDataChannel(_fingerprint: string, channel: { activate?: () => void }) { channel.activate?.(); } } as unknown as PeerConnectionManager;

    await expect(adapter.connect(privateRecord, fixture.fingerprint, manager))
      .rejects.toThrow('Transport binding has no active WebRTC Direct or configured-relay address');
    expect(fixture.node.dial).not.toHaveBeenCalled();
    await adapter.stop();
  });

  it('clears a closed session and permits a fresh direct session to reconnect', async () => {
    const fixture = await createFixture();
    const secondStream = new FakeStream();
    secondStream.onSend = () => fixture.sendRemoteHandshake(secondStream);
    (fixture.connection.newStream as any)
      .mockImplementationOnce(async () => fixture.stream)
      .mockImplementationOnce(async () => secondStream);
    const adapter = createAdapter(fixture);
    await adapter.start(() => {});
    const manager = {
      attachExternalDataChannel(_fingerprint: string, channel: { activate?: () => void }) { channel.activate?.(); }
    } as unknown as PeerConnectionManager;

    const first = await adapter.connect(fixture.record, fixture.fingerprint, manager);
    expect(adapter.activeSessionCount).toBe(1);
    first.close();
    expect(adapter.activeSessionCount).toBe(0);

    const second = await adapter.connect(fixture.record, fixture.fingerprint, manager);
    expect(adapter.activeSessionCount).toBe(1);
    expect(fixture.node.dial).toHaveBeenCalledTimes(2);
    second.close();
    expect(adapter.activeSessionCount).toBe(0);
    await adapter.stop();
  });

  it('releases the pending-peer reservation after a dial timeout so a later retry can succeed', async () => {
    const fixture = await createFixture();
    const dial = vi.fn((_address: unknown, options: { signal: AbortSignal }) => new Promise<Connection>((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('simulated dial timeout')), { once: true });
    }));
    (fixture.node as any).dial = dial;
    const adapter = new BrowserLibp2pPeerSessionAdapter(fixture.node, fixture.relayMultiaddr, { dialTimeoutMs: 5, getLocalBinding: () => fixture.localRecord });
    await adapter.start(() => {});
    const manager = {
      attachExternalDataChannel(_fingerprint: string, channel: { activate?: () => void }) { channel.activate?.(); }
    } as unknown as PeerConnectionManager;

    await expect(adapter.connect(fixture.record, fixture.fingerprint, manager))
      .rejects.toThrow('simulated dial timeout');
    expect(adapter.activeSessionCount).toBe(0);

    dial.mockImplementationOnce(async () => fixture.connection);
    const channel = await adapter.connect(fixture.record, fixture.fingerprint, manager);
    expect(adapter.activeSessionCount).toBe(1);
    channel.close();
    await adapter.stop();
  });

  it('rejects a binding for another Mycelium identity before dialing', async () => {
    const fixture = await createFixture();
    const adapter = createAdapter(fixture);
    await adapter.start(() => {});

    await expect(adapter.connect(fixture.record, '00:00:00:00:00:00:00:00', {
      attachExternalDataChannel() {}
    } as unknown as PeerConnectionManager)).rejects.toThrow(/expected Mycelium identity/);

    expect(fixture.node.dial).not.toHaveBeenCalled();
    await adapter.stop();
  });

  it('opens an authenticated application stream over the configured limited circuit relay', async () => {
    const fixture = await createFixture();
    (fixture.connection as any).direct = false;
    (fixture.connection as any).limits = { bytes: 1024 };
    (fixture.connection as any).remoteAddr = multiaddr(fixture.address);
    const adapter = createAdapter(fixture);
    await adapter.start(() => {});

    const manager = {
      attachExternalDataChannel(_fingerprint: string, channel: { activate?: () => void }) {
        channel.activate?.();
      }
    } as unknown as PeerConnectionManager;
    const channel = await adapter.connect(fixture.record, fixture.fingerprint, manager);

    expect(fixture.connection.newStream).toHaveBeenCalledWith(
      '/mycelium/peer-session/1.0.0',
      expect.objectContaining({ runOnLimitedConnection: true })
    );
    expect(channel.readyState).toBe('open');
    expect(adapter.activeSessionCount).toBe(1);
    await adapter.stop();
  });

  it('rejects limited connections that do not use the configured relay', async () => {
    const fixture = await createFixture();
    (fixture.connection as any).direct = false;
    (fixture.connection as any).limits = { bytes: 1024 };
    (fixture.connection as any).remoteAddr = multiaddr(
      '/dns4/other-relay.example.test/tcp/9443/tls/ws/p2p-circuit/p2p/' + fixture.remotePeerId
    );
    const adapter = createAdapter(fixture);
    await adapter.start(() => {});

    await expect(adapter.connect(fixture.record, fixture.fingerprint, {
      attachExternalDataChannel() {}
    } as unknown as PeerConnectionManager)).rejects.toThrow(/configured authenticated circuit relay/);
    expect(fixture.connection.newStream).not.toHaveBeenCalled();
    await adapter.stop();
  });

  it('enforces deterministic dialing so both peers cannot create crossed duplicate sessions', async () => {
    const fixture = await createFixture('zzzz-local-peer');
    const adapter = createAdapter(fixture);
    await adapter.start(() => {});

    expect(adapter.shouldInitiate(fixture.remotePeerId)).toBe(false);
    await expect(adapter.connect(fixture.record, fixture.fingerprint, {
      attachExternalDataChannel() {}
    } as unknown as PeerConnectionManager)).rejects.toThrow(/designated dialer/);
    expect(fixture.node.dial).not.toHaveBeenCalled();
    await adapter.stop();
  });

  it('elects the browser as dialer for a remote WebRTC Direct listener regardless of Peer ID ordering', async () => {
    const fixture = await createFixture('zzzz-local-peer');
    const adapter = createAdapter(fixture);

    expect(adapter.shouldInitiate(fixture.remotePeerId)).toBe(false);
    expect(adapter.shouldInitiate(fixture.remotePeerId, true)).toBe(true);
  });

  it('accepts only direct inbound streams and tracks their lifetime', async () => {
    const fixture = await createFixture();
    const adapter = createAdapter(fixture);
    const incoming = vi.fn(async (_peerId: string, channel: { activate: () => void }, _connection: Connection, binding: typeof fixture.record) => {
      expect(binding.binding.peer_id).toBe(fixture.remotePeerId);
      channel.activate();
    });
    await adapter.start(incoming);

    const handler = fixture.getIncomingHandler();
    expect(handler).toBeDefined();
    const incomingPromise = handler!(fixture.stream as unknown as Stream, fixture.connection);
    fixture.sendRemoteHandshake();
    await incomingPromise;
    expect(incoming).toHaveBeenCalledOnce();
    expect(incoming.mock.calls[0][0]).toBe(fixture.remotePeerId);
    expect(adapter.activeSessionCount).toBe(1);

    await adapter.stop();
    expect(fixture.node.unhandle).toHaveBeenCalledOnce();
    expect(fixture.stream.abort).toHaveBeenCalledOnce();
    expect(adapter.activeSessionCount).toBe(0);
  });

  it('accepts inbound sessions over the configured authenticated circuit relay', async () => {
    const fixture = await createFixture();
    (fixture.connection as any).direct = false;
    (fixture.connection as any).limits = { bytes: 1024 };
    (fixture.connection as any).remoteAddr = multiaddr(fixture.address);
    const adapter = createAdapter(fixture);
    const incoming = vi.fn(async (_peerId: string, channel: { activate: () => void }) => channel.activate());
    await adapter.start(incoming);

    const incomingPromise = fixture.getIncomingHandler()!(fixture.stream as unknown as Stream, fixture.connection);
    fixture.sendRemoteHandshake();
    await incomingPromise;
    expect(incoming).toHaveBeenCalledOnce();
    expect(adapter.activeSessionCount).toBe(1);
    await adapter.stop();
  });
});
