import { describe, expect, it, vi, beforeEach } from 'vitest';
import { webcrypto } from 'node:crypto';
import type { DistributedObject, FeedCursor, FeedPageMetadata, ObjectPacket } from '../object-layer/types';
import type { PeerSignalMessage } from './signalling';
import type { PeerMetadata } from '../types';
import { canonicalize, type MyceliumPacket, type PacketSigner } from './protocol';
import {
  deriveFingerprint,
  exportPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair,
  signString,
  verifySignedString
} from '../crypto/identity';
import { authenticateProfileMetadataWithDiagnostics } from './profile-auth';
import {
  configureIceServers,
  PeerConnectionManager,
  POST_REQUEST_LIMIT_MAX
} from './webrtc';
import { closeAndRemovePeerManager } from './peer-manager-registry';
import { FALLBACK_ICE_SERVERS } from '../services/metered-turn';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

class FakeDataChannel {
  readonly label = 'chat';
  readonly id: number;
  readyState: RTCDataChannelState = 'connecting';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = 'closed';
    this.onclose?.();
  });

  activate() {
    if (this.readyState === 'open') return;
    this.readyState = 'open';
    this.onopen?.();
  }

  constructor(id: number) {
    this.id = id;
  }
}

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  static activeRemoteDescriptionCalls = 0;
  static maxActiveRemoteDescriptionCalls = 0;
  static createDataChannelCalls = 0;
  lastDataChannel: FakeDataChannel | null = null;
  configuration: RTCConfiguration;

  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  signalingState: RTCSignalingState = 'stable';
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  onicecandidateerror: ((event: RTCPeerConnectionIceErrorEvent) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  onsignalingstatechange: (() => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null;
  stats = new Map<string, any>();

  constructor(configuration: RTCConfiguration) {
    this.configuration = configuration;
    FakePeerConnection.instances.push(this);
  }

  createDataChannel() {
    FakePeerConnection.createDataChannelCalls += 1;
    this.lastDataChannel = new FakeDataChannel(FakePeerConnection.createDataChannelCalls);
    return this.lastDataChannel;
  }

  async createOffer() {
    return { type: 'offer' as const, sdp: 'offer' };
  }

  async createAnswer() {
    return { type: 'answer' as const, sdp: 'answer' };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit) {
    if (description.type === 'rollback') {
      this.signalingState = 'stable';
    } else if (description.type === 'offer') {
      this.signalingState = 'have-local-offer';
    } else if (description.type === 'answer') {
      this.signalingState = 'stable';
    }
    this.onsignalingstatechange?.();
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    FakePeerConnection.activeRemoteDescriptionCalls += 1;
    FakePeerConnection.maxActiveRemoteDescriptionCalls = Math.max(
      FakePeerConnection.maxActiveRemoteDescriptionCalls,
      FakePeerConnection.activeRemoteDescriptionCalls
    );
    await Promise.resolve();
    FakePeerConnection.activeRemoteDescriptionCalls -= 1;
    if (description.type === 'offer') {
      this.signalingState = 'have-remote-offer';
      this.remoteDescription = description;
    } else if (description.type === 'answer') {
      if (this.signalingState !== 'have-local-offer') throw new DOMException('wrong state', 'InvalidStateError');
      this.signalingState = 'stable';
      this.remoteDescription = description;
    }
    this.onsignalingstatechange?.();
  }

  async addIceCandidate() {}
  async getStats() { return this.stats; }
  close() {
    this.connectionState = 'closed';
  }
}

const noop = () => {};
const fakeSocket = () => ({ send: vi.fn() } as unknown as WebSocket);

function createManager(options: {
  localId?: string;
  localCapabilities?: string[];
  onRequestPosts?: (peerId: string, since?: string | null, limit?: number, after?: FeedCursor | null, requestId?: string) => void;
  onMetadata?: (peerId: string, metadata: PeerMetadata, packet?: MyceliumPacket) => void;
  onEvent?: (peerId: string, event: string) => void;
  onSignal?: (message: PeerSignalMessage, socket?: WebSocket) => void | Promise<void>;
  onClose?: (peerId: string) => void;
  packetSigner?: PacketSigner;
  onIdentityProfileRequest?: (peerId: string, requestId: string) => void;
  onIdentityProfileResponse?: (peerId: string, requestId: string, object: unknown) => void;
  externalTransport?: boolean;
  onObject?: (peerId: string, object: DistributedObject) => void;
  onObjectsBatch?: (peerId: string, objects: DistributedObject[], page?: FeedPageMetadata) => void;
  onObjectPacket?: (peerId: string, packet: ObjectPacket) => void;
  onPeerIntroductionsPacket?: (peerId: string, packet: MyceliumPacket) => void;
} = {}) {
  return new PeerConnectionManager(
    options.localId ?? 'peer-a',
    noop,
    options.onSignal ?? ((message, socket) => {
      socket?.send(JSON.stringify(message));
    }),
    options.onObject ?? noop,
    options.onMetadata ?? noop,
    options.onRequestPosts ?? noop,
    options.onObjectsBatch ?? noop,
    noop,
    options.onClose ?? noop,
    options.onEvent ?? noop,
    noop,
    options.packetSigner,
    options.localCapabilities ?? ['profiles', 'posts', 'messages', 'relay-v1'],
    undefined,
    options.onObjectPacket,
    options.onIdentityProfileRequest,
    options.onIdentityProfileResponse,
    {
      externalTransport: options.externalTransport,
      onPeerIntroductionsPacket: options.onPeerIntroductionsPacket
    }
  );
}

function signal(type: PeerSignalMessage['type'], from = 'peer-b', to = 'peer-a'): PeerSignalMessage {
  return { type, from, to, payload: { type, sdp: type, negotiationId: 'negotiation-test' } } as PeerSignalMessage;
}

async function openDataChannel(
  manager: PeerConnectionManager,
  localId = 'peer-a',
  remoteId = 'peer-b'
): Promise<FakeDataChannel> {
  const peerConnection = FakePeerConnection.instances[FakePeerConnection.instances.length - 1]!;
  const socket = fakeSocket();
  await manager.createOffer(remoteId, socket);
  await manager.handleSignal(signal('answer', remoteId, localId), socket);
  const channel = peerConnection.lastDataChannel!;
  channel.readyState = 'open';
  channel.onopen?.();
  return channel;
}

function helloPacket(payload: Record<string, unknown>, sender = 'peer-b', recipient = 'peer-a'): MyceliumPacket {
  return {
    protocol: 'mycelium',
    version: 1,
    id: 'hello-test',
    type: 'HELLO',
    timestamp: new Date(0).toISOString(),
    sender,
    recipient,
    payload,
    signature: 'packet-signature'
  };
}

function receivePacket(channel: FakeDataChannel, packet: MyceliumPacket) {
  channel.onmessage?.({ data: JSON.stringify(packet) } as MessageEvent);
}

describe('external peer data-channel mode', () => {
  it('initializes an external channel that is already open before the manager attaches', async () => {
    const manager = createManager({ externalTransport: true });
    const channel = new FakeDataChannel(700);
    channel.readyState = 'open';

    manager.attachExternalDataChannel('peer-b', channel);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(channel.send).toHaveBeenCalled();
    const sentTypes = channel.send.mock.calls
      .map(([value]) => JSON.parse(String(value)).type);
    expect(sentTypes).toContain('HELLO');
    expect(sentTypes).toContain('PROFILE_REQUEST');
  });

  it('dispatches peer-introduction request and response packets to the external-session handler', () => {
    const received: MyceliumPacket[] = [];
    const manager = createManager({
      externalTransport: true,
      onPeerIntroductionsPacket: (_peerId, packet) => received.push(packet)
    });
    const channel = new FakeDataChannel(699);
    manager.attachExternalDataChannel('peer-b', channel);
    for (const type of ['PEER_INTRODUCTIONS_REQUEST', 'PEER_INTRODUCTIONS_RESPONSE'] as const) {
      receivePacket(channel, {
        ...helloPacket({ request_id: 'a'.repeat(32) }),
        id: `intro-${type}`,
        type,
        timestamp: new Date().toISOString()
      });
    }

    expect(received.map((packet) => packet.type)).toEqual([
      'PEER_INTRODUCTIONS_REQUEST',
      'PEER_INTRODUCTIONS_RESPONSE'
    ]);
  });

  it('refuses to send unsigned or oversized peer-introduction packets', async () => {
    const manager = createManager({
      externalTransport: true,
      packetSigner: async () => 'unsigned-v1'
    });
    const channel = new FakeDataChannel(698);
    manager.attachExternalDataChannel('peer-b', channel);
    await new Promise((resolve) => setTimeout(resolve, 0));
    channel.send.mockClear();
    const payload = {
      schema_version: 1,
      request_id: 'a'.repeat(32),
      expires_at: new Date(Date.now() + 60_000).toISOString()
    };

    await expect(manager.sendPeerIntroductionsPacket('PEER_INTRODUCTIONS_REQUEST', payload))
      .rejects.toThrow('must be signed');
    expect(channel.send).not.toHaveBeenCalled();

    const signedManager = createManager({
      externalTransport: true,
      packetSigner: async () => 'signature'
    });
    const signedChannel = new FakeDataChannel(697);
    signedManager.attachExternalDataChannel('peer-b', signedChannel);
    await new Promise((resolve) => setTimeout(resolve, 0));
    signedChannel.send.mockClear();
    await expect(signedManager.sendPeerIntroductionsPacket('PEER_INTRODUCTIONS_RESPONSE', {
      ...payload,
      records: [],
      padding: 'x'.repeat(33 * 1024)
    })).rejects.toThrow('size limit');
    expect(signedChannel.send).not.toHaveBeenCalled();
  });

  it('routes all object packet types through an external transport without creating an RTCPeerConnection', () => {
    const receivedObjects: DistributedObject[] = [];
    const receivedBatches: DistributedObject[][] = [];
    const receivedPackets: ObjectPacket[] = [];
    const manager = createManager({
      externalTransport: true,
      onObject: (_peerId: string, object: DistributedObject) => receivedObjects.push(object),
      onObjectsBatch: (_peerId: string, objects: DistributedObject[]) => receivedBatches.push(objects),
      onObjectPacket: (_peerId: string, packet: ObjectPacket) => receivedPackets.push(packet),
    });

    expect(FakePeerConnection.instances).toHaveLength(0);
    expect(manager.getDataChannelState()).toBe('connecting');
    expect(manager.isNegotiating()).toBe(true);
    expect(manager.needsReplacement()).toBe(false);
    expect(manager.isUnused()).toBe(false);

    const channel = new FakeDataChannel(700);
    manager.attachExternalDataChannel('peer-b', channel);
    expect(channel.readyState).toBe('open');
    expect(manager.isDataChannelOpen()).toBe(true);
    expect(manager.isNegotiating()).toBe(false);
    expect(manager.getDataChannelState()).toBe('open');

    receivePacket(channel, helloPacket({ nickname: 'Peer B', capabilities: ['posts', 'profiles'] }));
    expect(manager.supportsCapability('posts')).toBe(true);

    const object: DistributedObject = {
      object_id: 'a'.repeat(64),
      object_type: 'mycelium.post',
      author: 'peer-b',
      created_at: new Date().toISOString(),
      payload: { content: 'external transport object' },
      signature: 'object-signature',
      replication_policy: {}
    };
    const basePacket = {
      protocol: 'mycelium' as const,
      version: 1 as const,
      timestamp: new Date().toISOString(),
      sender: 'peer-a',
      recipient: 'peer-b',
      signature: 'packet-signature'
    };
    const outboundPackets: ObjectPacket[] = [
      { ...basePacket, id: 'object-store-via-libp2p', type: 'OBJECT_STORE', payload: { object } },
      { ...basePacket, id: 'object-batch-via-libp2p', type: 'OBJECT_BATCH', payload: { objects: [object] } },
      { ...basePacket, id: 'find-via-libp2p', type: 'FIND', payload: { query_id: 'q1' } },
      { ...basePacket, id: 'find-response-via-libp2p', type: 'FIND_RESPONSE', payload: { requestId: 'q1', objects: [object] } }
    ] as unknown as ObjectPacket[];
    outboundPackets.forEach((packet) => manager.sendObjectPacket(packet));
    expect(channel.send).toHaveBeenCalledTimes(outboundPackets.length);
    expect(channel.send.mock.calls.slice(-outboundPackets.length).map(([raw]) => JSON.parse(raw as string).type))
      .toEqual(['OBJECT_STORE', 'OBJECT_BATCH', 'FIND', 'FIND_RESPONSE']);

    const inboundPackets = outboundPackets.map((packet, index) => ({
      ...packet,
      id: `inbound-${index}`,
      sender: 'peer-b',
      recipient: 'peer-a'
    })) as unknown as MyceliumPacket[];
    inboundPackets.forEach((packet) => receivePacket(channel, packet));
    expect(receivedObjects).toEqual([object]);
    expect(receivedBatches).toEqual([[object]]);
    expect(receivedPackets.map((packet) => packet.type)).toEqual(['FIND', 'FIND_RESPONSE']);

    const socket = fakeSocket();
    void manager.createOffer('peer-b', socket);
    void manager.handleSignal(signal('offer'), socket);
    expect(FakePeerConnection.instances).toHaveLength(0);

    manager.closeConnection();
    expect(channel.close).toHaveBeenCalledOnce();
    expect(manager.needsReplacement()).toBe(true);
  });

  it('rejects attaching an external channel to the normal WebRTC manager', () => {
    const manager = createManager();
    const channel = new FakeDataChannel(701);
    expect(() => manager.attachExternalDataChannel('peer-b', channel)).toThrow(
      'External data channels require external transport mode'
    );
    manager.closeConnection();
  });
});

describe('signed identity profile exchange', () => {
  it('correlates one request per connection and permits a retry after reconnection', async () => {
    const received: Array<{ peerId: string; requestId: string; object: unknown }> = [];
    const manager = createManager({
      onIdentityProfileResponse: (peerId, requestId, object) => received.push({ peerId, requestId, object })
    });
    const channel = await openDataChannel(manager);

    await expect(manager.requestIdentityProfile('request-1')).resolves.toBe(true);
    await expect(manager.requestIdentityProfile('request-2')).resolves.toBe(false);
    expect(JSON.parse(channel.send.mock.calls[channel.send.mock.calls.length - 1]?.[0] as string)).toMatchObject({
      type: 'IDENTITY_PROFILE_REQUEST',
      payload: { requestId: 'request-1' }
    });

    receivePacket(channel, {
      protocol: 'mycelium',
      version: 1,
      id: 'response-1',
      type: 'IDENTITY_PROFILE_RESPONSE',
      timestamp: new Date().toISOString(),
      sender: 'peer-b',
      recipient: 'peer-a',
      payload: { requestId: 'request-1', object: { object_id: 'signed-profile' } },
      signature: 'packet-signature'
    });
    expect(received).toEqual([{
      peerId: 'peer-b',
      requestId: 'request-1',
      object: { object_id: 'signed-profile' }
    }]);
    await expect(manager.requestIdentityProfile('request-3')).resolves.toBe(false);

    channel.close();
    const reconnectedChannel = new FakeDataChannel(999);
    (manager as any).attachDataChannel(reconnectedChannel);
    reconnectedChannel.readyState = 'open';
    reconnectedChannel.onopen?.();
    await expect(manager.requestIdentityProfile('request-4')).resolves.toBe(true);
    expect(JSON.parse(reconnectedChannel.send.mock.calls[reconnectedChannel.send.mock.calls.length - 1]?.[0] as string)).toMatchObject({
      type: 'IDENTITY_PROFILE_REQUEST',
      payload: { requestId: 'request-4' }
    });
    manager.closeConnection();
  });

  it('identifies only never-used managers as safe to discard after a deferred dial', async () => {
    const manager = createManager();
    expect(manager.isUnused()).toBe(true);

    await manager.createOffer('peer-b', fakeSocket());
    expect(manager.isUnused()).toBe(false);
    manager.closeConnection();
    expect(manager.isUnused()).toBe(false);
  });

  it('forwards well-formed incoming requests to the responder callback', () => {
    const requests: Array<{ peerId: string; requestId: string }> = [];
    const manager = createManager({
      onIdentityProfileRequest: (peerId, requestId) => requests.push({ peerId, requestId })
    });

    (manager as any).handleMyceliumPacket({
      type: 'IDENTITY_PROFILE_REQUEST',
      sender: 'peer-b',
      payload: { requestId: 'request-1' }
    });
    (manager as any).handleMyceliumPacket({
      type: 'IDENTITY_PROFILE_REQUEST',
      sender: 'peer-b',
      payload: { requestId: ' ' }
    });

    expect(requests).toEqual([{ peerId: 'peer-b', requestId: 'request-1' }]);
    manager.closeConnection();
  });
});

async function flushMicrotasks() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

beforeEach(() => {
  configureIceServers(FALLBACK_ICE_SERVERS);
  FakePeerConnection.instances = [];
  FakePeerConnection.activeRemoteDescriptionCalls = 0;
  FakePeerConnection.maxActiveRemoteDescriptionCalls = 0;
  FakePeerConnection.createDataChannelCalls = 0;
  Object.defineProperty(globalThis, 'RTCPeerConnection', { value: FakePeerConnection, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: { setInterval, clearInterval, setTimeout, clearTimeout }, configurable: true });
});

describe('PROFILE_UPDATE metadata forwarding', () => {
  it('sends a signed profile update without waiting for a remote HELLO', async () => {
    const packetSigner = vi.fn(async () => 'test-signature');
    const manager = createManager({ packetSigner });
    const channel = await openDataChannel(manager);
    await flushMicrotasks();
    const metadata: PeerMetadata = {
      author: 'peer-a',
      publicKey: 'public-key',
      displayName: 'Peer A',
      following: false,
      timestamp: new Date(0).toISOString(),
      sequence: 1
    };

    manager.sendMetadata(metadata);
    await flushMicrotasks();

    const sentProfileUpdate = channel.send.mock.calls[channel.send.mock.calls.length - 1]?.[0] as string;
    expect(JSON.parse(sentProfileUpdate)).toMatchObject({
      protocol: 'mycelium',
      type: 'PROFILE_UPDATE',
      payload: { profile: metadata },
      signature: 'test-signature'
    });
    manager.closeConnection();
  });

  it('sends only a signed public-key and sequence authentication profile to external peers', async () => {
    const keys = await generateIdentityKeyPair();
    const publicKey = await exportPublicKey(keys.publicKey);
    const privateKey = await exportPrivateKey(keys.privateKey);
    const peerId = await deriveFingerprint(publicKey);
    const packetSigner: PacketSigner = (packet) => signString(privateKey, canonicalize(packet));
    const manager = createManager({ localId: peerId, externalTransport: true, packetSigner });
    const channel = new FakeDataChannel(700);
    manager.attachExternalDataChannel('peer-b', channel);

    await manager.sendAuthenticationProfile(publicKey, 17);

    const sentPacket = JSON.parse(
      channel.send.mock.calls[channel.send.mock.calls.length - 1]?.[0] as string
    ) as MyceliumPacket;
    expect(sentPacket).toMatchObject({
      type: 'PROFILE_UPDATE',
      sender: peerId,
      recipient: 'peer-b',
      payload: { profile: { publicKey, sequence: 17 } }
    });
    expect(sentPacket.payload.profile).toEqual({ publicKey, sequence: 17 });
    const { signature, ...unsignedPacket } = sentPacket;
    await expect(verifySignedString(publicKey, canonicalize(unsignedPacket), signature)).resolves.toBe(true);
    await expect(authenticateProfileMetadataWithDiagnostics(peerId, sentPacket))
      .resolves.toMatchObject({ metadata: { publicKey, sequence: 17 } });
    manager.closeConnection();
  });

  it('does not allow authentication profiles on legacy managers or disconnected external sessions', async () => {
    const legacyManager = createManager({ packetSigner: async () => 'signature' });
    await expect(legacyManager.sendAuthenticationProfile('public-key', 1))
      .rejects.toThrow('external transport mode');

    const externalManager = createManager({
      externalTransport: true,
      packetSigner: async () => 'signature'
    });
    await expect(externalManager.sendAuthenticationProfile('public-key', 1))
      .rejects.toThrow('Peer is unavailable');
    legacyManager.closeConnection();
    externalManager.closeConnection();
  });

  it('allows clearing ICE servers for host-only peers', () => {
    configureIceServers([]);

    createManager();

    expect(FakePeerConnection.instances[0].configuration.iceServers).toEqual([]);
  });

  it('preserves the original packet at the metadata callback boundary', () => {
    const received: Array<{ peerId: string; metadata: PeerMetadata; packet?: MyceliumPacket }> = [];
    const manager = createManager({
      onMetadata: (peerId, metadata, packet) => received.push({ peerId, metadata, packet })
    });
    const metadata: PeerMetadata = {
      author: 'peer-b',
      publicKey: 'public-key',
      displayName: 'Peer B',
      following: false,
      timestamp: new Date(0).toISOString(),
      sequence: 1
    };
    const packet: MyceliumPacket = {
      protocol: 'mycelium',
      version: 1,
      id: 'profile-update-1',
      type: 'PROFILE_UPDATE',
      timestamp: new Date(0).toISOString(),
      sender: 'peer-b',
      recipient: 'peer-a',
      payload: { profile: metadata },
      signature: 'packet-signature'
    };

    (manager as any).handleMyceliumPacket(packet);

    expect(received).toEqual([{ peerId: 'peer-b', metadata, packet }]);
  });
});

describe('POST_REQUEST limit handling', () => {
  it('clamps the incoming POST_REQUEST limit above the max', () => {
    const requests: Array<{ limit?: number }> = [];
    const manager = createManager({ onRequestPosts: (_peerId, _since, limit) => requests.push({ limit }) });

    (manager as any).handleMyceliumPacket({
      type: 'POST_REQUEST',
      sender: 'peer-b',
      payload: { since: null, limit: 9999 }
    });

    expect(requests).toEqual([{ limit: POST_REQUEST_LIMIT_MAX }]);
  });

  it('falls back to the default POST_REQUEST limit for invalid values', () => {
    const requests: Array<{ limit?: number }> = [];
    const manager = createManager({ onRequestPosts: (_peerId, _since, limit) => requests.push({ limit }) });

    (manager as any).handleMyceliumPacket({
      type: 'POST_REQUEST',
      sender: 'peer-b',
      payload: { since: null, limit: 0 }
    });
    (manager as any).handleMyceliumPacket({
      type: 'POST_REQUEST',
      sender: 'peer-b',
      payload: { since: null, limit: Number.NaN }
    });
    (manager as any).handleMyceliumPacket({
      type: 'POST_REQUEST',
      sender: 'peer-b',
      payload: { since: null }
    });

    expect(requests).toEqual([{ limit: 100 }, { limit: 100 }, { limit: 100 }]);
  });

  it('passes through a valid POST_REQUEST limit under the max', () => {
    const requests: Array<{ limit?: number }> = [];
    const manager = createManager({ onRequestPosts: (_peerId, _since, limit) => requests.push({ limit }) });

    (manager as any).handleMyceliumPacket({
      type: 'POST_REQUEST',
      sender: 'peer-b',
      payload: { since: null, limit: 42 }
    });

    expect(requests).toEqual([{ limit: 42 }]);
  });

  it('clamps POST_REQUEST limits to the feed page maximum of 200', () => {
    const requests: Array<{ limit?: number }> = [];
    const manager = createManager({ onRequestPosts: (_peerId, _since, limit) => requests.push({ limit }) });
    (manager as any).handleMyceliumPacket({ type: 'POST_REQUEST', sender: 'peer-b', payload: { limit: 500 } });
    expect(requests).toEqual([{ limit: 200 }]);
  });

  it('round-trips after and requestId while treating malformed values as absent', async () => {
    const requests: Array<{ since?: string | null; limit?: number; after?: FeedCursor | null; requestId?: string }> = [];
    const manager = createManager({
      onRequestPosts: (_peerId, since, limit, after, requestId) => requests.push({ since, limit, after, requestId })
    });
    const sendPacket = vi.fn();
    (manager as any).sendPacket = sendPacket;
    const after = { created_at: '2026-10-07T08:00:00.000Z', object_id: 'a'.repeat(64) };

    await manager.sendRequestPosts(null, 200, { after, requestId: 'request-1' });
    expect(sendPacket).toHaveBeenCalledWith('POST_REQUEST', { since: null, limit: 200, after, requestId: 'request-1' }, true);
    (manager as any).handleMyceliumPacket({
      type: 'POST_REQUEST',
      sender: 'peer-b',
      payload: { since: 'ignored-cursor', limit: 200, after, requestId: 'request-1' }
    });
    (manager as any).handleMyceliumPacket({
      type: 'POST_REQUEST',
      sender: 'peer-b',
      payload: { after: { created_at: 'bad', object_id: 9 }, requestId: 12 }
    });

    expect(requests).toEqual([
      { since: 'ignored-cursor', limit: 200, after, requestId: 'request-1' },
      { since: null, limit: 100, after: null, requestId: undefined }
    ]);
  });

  it('forwards valid page metadata and continues handling legacy batches without it', () => {
    const batches: Array<{ objects: DistributedObject[]; page?: FeedPageMetadata }> = [];
    const manager = createManager({
      onObjectsBatch: (_peerId, objects, page) => batches.push({ objects, page })
    });
    const object = { object_id: 'a'.repeat(64) } as DistributedObject;
    const page: FeedPageMetadata = {
      request_id: 'request-2',
      next_cursor: { created_at: '2026-10-07T08:00:00.000Z', object_id: object.object_id },
      has_more: true
    };
    const sendPacket = vi.fn();
    (manager as any).sendPacket = sendPacket;

    manager.sendObjectsBatch([object]);
    manager.sendObjectsBatch([object], page);
    (manager as any).handleMyceliumPacket({ type: 'OBJECT_BATCH', sender: 'peer-b', payload: { objects: [object] } });
    (manager as any).handleMyceliumPacket({ type: 'OBJECT_BATCH', sender: 'peer-b', payload: { objects: [object], page } });

    expect(sendPacket).toHaveBeenNthCalledWith(1, 'OBJECT_BATCH', { objects: [object] });
    expect(sendPacket).toHaveBeenNthCalledWith(2, 'OBJECT_BATCH', { objects: [object], page });
    expect(batches).toEqual([{ objects: [object], page: undefined }, { objects: [object], page }]);
  });
});

describe('HELLO peer capabilities', () => {
  it('retains advertised capabilities and matches names exactly', async () => {
    const manager = createManager();
    const channel = await openDataChannel(manager);
    receivePacket(channel, helloPacket({
      nickname: 'Peer B',
      capabilities: ['profiles', 'relay-v1']
    }));

    expect(manager.supportsCapability('profiles')).toBe(true);
    expect(manager.supportsCapability('relay-v1')).toBe(true);
    expect(manager.supportsCapability('relay')).toBe(false);
    manager.closeConnection();
  });

  it('treats a missing capabilities field as unsupported without disrupting older peers', async () => {
    const events: string[] = [];
    const manager = createManager({ onEvent: (_peerId, event) => events.push(event) });
    const channel = await openDataChannel(manager);
    receivePacket(channel, helloPacket({ nickname: 'Older Peer' }));

    expect(manager.supportsCapability('relay-v1')).toBe(false);
    expect(manager.isDataChannelOpen()).toBe(true);
    expect(events).toContain('HELLO received from Older Peer capabilities=[none]');
    manager.closeConnection();
  });

  it('treats a malformed capabilities field as supporting nothing', async () => {
    const manager = createManager();
    const channel = await openDataChannel(manager);
    receivePacket(channel, helloPacket({ capabilities: ['relay-v1'] }));
    receivePacket(channel, helloPacket({ capabilities: 'relay-v1' }));

    expect(manager.supportsCapability('relay-v1')).toBe(false);
    manager.closeConnection();
  });

  it('ignores non-string entries while retaining valid string capabilities', async () => {
    const manager = createManager();
    const channel = await openDataChannel(manager);
    receivePacket(channel, helloPacket({
      capabilities: ['relay-v1', 42, null, { name: 'profiles' }, 'posts']
    }));

    expect(manager.supportsCapability('relay-v1')).toBe(true);
    expect(manager.supportsCapability('42')).toBe(false);
    expect(manager.supportsCapability('profiles')).toBe(false);
    manager.closeConnection();
  });

  it('keeps capabilities isolated to their connection manager', async () => {
    const firstManager = createManager();
    const firstChannel = await openDataChannel(firstManager);
    const secondManager = createManager();
    const secondChannel = await openDataChannel(secondManager);
    receivePacket(firstChannel, helloPacket({ capabilities: ['relay-v1'] }));

    expect(firstManager.supportsCapability('relay-v1')).toBe(true);
    expect(secondManager.supportsCapability('relay-v1')).toBe(false);
    firstManager.closeConnection();
    secondManager.closeConnection();
  });

  it('clears capabilities when the connection manager is destroyed', async () => {
    const manager = createManager();
    const channel = await openDataChannel(manager);
    receivePacket(channel, helloPacket({ capabilities: ['relay-v1'] }));
    expect(manager.supportsCapability('relay-v1')).toBe(true);

    manager.closeConnection();

    expect(manager.supportsCapability('relay-v1')).toBe(false);
  });

  it('clears capabilities when the data channel closes', async () => {
    const manager = createManager();
    const channel = await openDataChannel(manager);
    receivePacket(channel, helloPacket({ capabilities: ['relay-v1'] }));
    expect(manager.supportsCapability('relay-v1')).toBe(true);

    channel.close();

    expect(manager.supportsCapability('relay-v1')).toBe(false);
  });
});

describe('PeerConnectionManager lifecycle', () => {
  it('uses the configured Metered ICE servers when creating peer connections', () => {
    const meteredServers: RTCIceServer[] = [
      { urls: 'stun:metered.example:80' },
      { urls: 'turn:metered.example:443?transport=tcp', username: 'temporary-user', credential: 'temporary-password' }
    ];
    configureIceServers(meteredServers);

    createManager();

    expect(FakePeerConnection.instances[0].configuration.iceServers).toEqual(meteredServers);
  });

  it('sends an offer before ICE candidates raised during local description setup', async () => {
    const manager = createManager();
    const connection = FakePeerConnection.instances[0];
    const socket = fakeSocket() as WebSocket & { send: ReturnType<typeof vi.fn> };
    const setLocalDescription = connection.setLocalDescription.bind(connection);
    vi.spyOn(connection, 'setLocalDescription').mockImplementation(async (description) => {
      if (description.type === 'offer') {
        connection.onicecandidate?.({
          candidate: {
            candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host',
            toJSON: () => ({ candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host' })
          }
        } as unknown as RTCPeerConnectionIceEvent);
      }
      await setLocalDescription(description);
    });

    await manager.createOffer('peer-b', socket);

    const sentMessages = socket.send.mock.calls.map(([raw]) => JSON.parse(raw as string));
    expect(sentMessages.map((message) => message.type)).toEqual(['offer', 'ice-candidate']);
    expect(JSON.stringify(sentMessages[0])).not.toContain('192.0.2.1');
    expect(JSON.stringify(sentMessages[1])).toContain('192.0.2.1');
  });

  it('closes the negotiation when an ICE signal send fails', async () => {
    const closedPeers: string[] = [];
    const manager = createManager({
      onSignal: async (message) => {
        if (message.type === 'ice-candidate') throw new Error('simulated send failure');
      },
      onClose: (peerId) => closedPeers.push(peerId)
    });
    const connection = FakePeerConnection.instances[0];
    await manager.createOffer('peer-b', fakeSocket());

    connection.onicecandidate?.({
      candidate: {
        candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host',
        toJSON: () => ({ candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host' })
      }
    } as unknown as RTCPeerConnectionIceEvent);
    await vi.waitFor(() => expect(closedPeers).toEqual(['peer-b']));
  });

  it('handles synchronous signalling callback failures as rejected sends', async () => {
    const closedPeers: string[] = [];
    const manager = createManager({
      onSignal: (message) => {
        if (message.type === 'ice-candidate') throw new Error('simulated synchronous send failure');
      },
      onClose: (peerId) => closedPeers.push(peerId)
    });
    const connection = FakePeerConnection.instances[0];
    await manager.createOffer('peer-b', fakeSocket());

    connection.onicecandidate?.({
      candidate: {
        candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host',
        toJSON: () => ({ candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host' })
      }
    } as unknown as RTCPeerConnectionIceEvent);
    await vi.waitFor(() => expect(closedPeers).toEqual(['peer-b']));
  });

  it('logs ICE pair state without exposing candidate addresses', async () => {
    const events: string[] = [];
    const manager = createManager({ onEvent: (peerId, event) => events.push(`${peerId} ${event}`) });
    const connection = FakePeerConnection.instances[0];
    connection.stats = new Map([
      ['local-1', { id: 'local-1', type: 'local-candidate', foundation: 'local-foundation', candidateType: 'host', protocol: 'udp', address: '192.0.2.1', port: 5000, relatedAddress: '10.0.0.1', relatedPort: 5000 }],
      ['remote-1', { id: 'remote-1', type: 'remote-candidate', foundation: 'remote-foundation', candidateType: 'host', protocol: 'udp', address: '198.51.100.1', port: 6000 }],
      ['pair-1', { id: 'pair-1', type: 'candidate-pair', localCandidateId: 'local-1', remoteCandidateId: 'remote-1', state: 'succeeded', nominated: true, selected: true, priority: 100, currentRoundTripTime: 0.025 }],
      ['pair-2', { id: 'pair-2', type: 'candidate-pair', localCandidateId: 'local-1', remoteCandidateId: 'remote-1', state: 'failed', nominated: false, priority: 50, requestsSent: 4, requestsReceived: 2, responsesSent: 1, responsesReceived: 0, error: 'timeout', errorCode: 701 }]
    ]);

    connection.iceConnectionState = 'checking';
    connection.oniceconnectionstatechange?.();
    await Promise.resolve();
    expect(events.some((event) => event.includes('ICE stats snapshot state=checking candidatePairs=2'))).toBe(true);
    expect(events.some((event) => event.includes('ICE stats state=checking') && event.includes('id=pair-1') && event.includes('priority=100'))).toBe(true);
    expect(events.some((event) => event.includes('ICE stats state=checking') && event.includes('id=pair-2') && event.includes('state=failed'))).toBe(true);

    connection.iceConnectionState = 'connected';
    connection.oniceconnectionstatechange?.();
    await Promise.resolve();
    expect(events.some((event) => event.includes('ICE stats snapshot state=connected candidatePairs=2'))).toBe(true);
    expect(events.some((event) => event.includes('ICE stats state=connected selected candidate pair id=pair-1') && event.includes('rtt=0.025s'))).toBe(true);
    expect(events.join('\n')).not.toContain('192.0.2.1');
    expect(events.join('\n')).not.toContain('198.51.100.1');

    connection.iceConnectionState = 'disconnected';
    connection.oniceconnectionstatechange?.();
    await Promise.resolve();
    expect(events.some((event) => event.includes('ICE stats snapshot state=disconnected candidatePairs=2'))).toBe(true);

    connection.iceConnectionState = 'failed';
    connection.oniceconnectionstatechange?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(events.some((event) => event.includes('ICE stats snapshot state=failed candidatePairs=2'))).toBe(true);
    expect(events.some((event) => event.includes('ICE stats state=failed selected candidate pair id=pair-1 state=succeeded'))).toBe(true);
    expect(events.some((event) => event.includes('ICE stats state=failed candidate pair id=pair-2 state=failed') && event.includes('nominated=false') && event.includes('requestsSent=4') && event.includes('requestsReceived=2') && event.includes('responsesSent=1') && event.includes('error=timeout(701)'))).toBe(true);
  });

  it('logs queued and successful remote ICE candidate application', async () => {
    const events: string[] = [];
    const manager = createManager({ onEvent: (peerId, event) => events.push(`${peerId} ${event}`) });
    const candidate = { candidate: 'candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    const socket = fakeSocket() as WebSocket & { send: ReturnType<typeof vi.fn> };
    await manager.createOffer('peer-b', socket);
    const localConnectionId = manager.getConnectionId();
    await manager.handleSignal({ type: 'ice-candidate', from: 'peer-b', to: 'peer-a', payload: { negotiationId: manager.getActiveNegotiationId(), candidate } }, socket);
    expect(events.some((event) => event.includes('ICE addIceCandidate queued') && event.includes('queued=true'))).toBe(true);

    const connection = FakePeerConnection.instances[0];
    connection.remoteDescription = { type: 'answer', sdp: 'answer' };
    await manager.handleSignal({ type: 'ice-candidate', from: 'peer-b', to: 'peer-a', payload: { negotiationId: manager.getActiveNegotiationId(), candidate } }, socket);
    expect(events.some((event) => event.includes('ICE addIceCandidate succeeded') && event.includes('queued=false'))).toBe(true);
    expect(events.join('\n')).not.toContain('192.168.1.20');
  });

  it('ignores signalling messages from a stale connection generation', async () => {
    const events: string[] = [];
    const manager = createManager({ onEvent: (peerId, event) => events.push(`${peerId} ${event}`) });
    const socket = fakeSocket();
    await manager.createOffer('peer-b', socket);
    const activeId = manager.getConnectionId();
    const staleId = `${activeId}-stale`;
    const connection = FakePeerConnection.instances[0];
    const setRemoteDescription = vi.spyOn(connection, 'setRemoteDescription');
    await manager.handleSignal({ type: 'answer', from: 'peer-b', to: 'peer-a', payload: { type: 'answer', sdp: 'stale', negotiationId: staleId } }, socket);
    await manager.handleSignal({ type: 'ice-candidate', from: 'peer-b', to: 'peer-a', payload: { negotiationId: staleId, candidate: { candidate: 'candidate:1 1 udp 1 192.168.1.21 54322 typ host' } } }, socket);
    expect(setRemoteDescription).not.toHaveBeenCalled();
    expect(events.some((event) => event.includes('ignored stale answer') && event.includes(staleId))).toBe(true);
    expect(events.some((event) => event.includes('ignored stale ICE') && event.includes(staleId))).toBe(true);
  });

  it('shares the offerer negotiation ID across peers with different local connection IDs', async () => {
    const offerer = createManager();
    const answerer = createManager({ localId: 'peer-b' });
    const socket = fakeSocket() as WebSocket & { send: ReturnType<typeof vi.fn> };
    await offerer.createOffer('peer-b', socket);
    expect(offerer.didInitiateConnection()).toBe(true);
    const offer = JSON.parse(socket.send.mock.calls[0][0]) as PeerSignalMessage;
    await answerer.handleSignal({ ...offer, from: 'peer-a', to: 'peer-b' }, socket);

    expect(answerer.didInitiateConnection()).toBe(false);
    expect(offerer.getConnectionId()).not.toBe(answerer.getConnectionId());
    expect(offerer.getActiveNegotiationId()).toBe(offer.payload.negotiationId);
    expect(answerer.getActiveNegotiationId()).toBe(offer.payload.negotiationId);
    const answer = JSON.parse(socket.send.mock.calls[1][0]) as PeerSignalMessage;
    expect(answer.type).toBe('answer');
    expect(answer.payload.negotiationId).toBe(offer.payload.negotiationId);
    expect(answer.payload.connectionId).toBeUndefined();
  });

  it('resolves simultaneous offers deterministically and rejects ICE from the abandoned negotiation', async () => {
    const aEvents: string[] = [];
    const bEvents: string[] = [];
    const a = createManager({ onEvent: (peerId, event) => aEvents.push(`${peerId} ${event}`) });
    const b = createManager({ localId: 'peer-b', onEvent: (peerId, event) => bEvents.push(`${peerId} ${event}`) });
    const aSocket = fakeSocket() as WebSocket & { send: ReturnType<typeof vi.fn> };
    const bSocket = fakeSocket() as WebSocket & { send: ReturnType<typeof vi.fn> };
    const aOfferSocket = fakeSocket() as WebSocket & { send: ReturnType<typeof vi.fn> };
    const bOfferSocket = fakeSocket() as WebSocket & { send: ReturnType<typeof vi.fn> };
    await a.createOffer('peer-b', aSocket);
    await b.createOffer('peer-a', bSocket);
    const aOffer = JSON.parse(aSocket.send.mock.calls[0][0]) as PeerSignalMessage;
    const bOffer = JSON.parse(bSocket.send.mock.calls[0][0]) as PeerSignalMessage;
    const aBefore = FakePeerConnection.instances[0];
    const bBefore = FakePeerConnection.instances[1];
    const aSetRemote = vi.spyOn(aBefore, 'setRemoteDescription');
    const bSetRemote = vi.spyOn(bBefore, 'setRemoteDescription');

    await a.handleSignal({ ...bOffer, from: 'peer-b', to: 'peer-a' }, aOfferSocket);
    await b.handleSignal({ ...aOffer, from: 'peer-a', to: 'peer-b' }, bOfferSocket);
    const bAnswer = JSON.parse(bOfferSocket.send.mock.calls[0][0]) as PeerSignalMessage;
    await a.handleSignal({ ...bAnswer, from: 'peer-b', to: 'peer-a' }, aOfferSocket);

    expect(aSetRemote).toHaveBeenCalledOnce();
    expect(bSetRemote).toHaveBeenCalledOnce();
    expect(bAnswer.payload.negotiationId).toBe(aOffer.payload.negotiationId);
    expect(a.getActiveNegotiationId()).toBe(aOffer.payload.negotiationId);
    expect(b.getActiveNegotiationId()).toBe(aOffer.payload.negotiationId);
    expect(aBefore.signalingState).toBe('stable');
    expect(bBefore.signalingState).toBe('stable');

    const addIce = vi.spyOn(bBefore, 'addIceCandidate');
    await b.handleSignal({ type: 'ice-candidate', from: 'peer-a', to: 'peer-b', payload: { negotiationId: bOffer.payload.negotiationId, candidate: { candidate: 'candidate:stale 1 udp 1 192.168.1.2 5000 typ host' } } }, bOfferSocket);
    expect(addIce).not.toHaveBeenCalled();

    expect(a.getConnectionId()).not.toBe(b.getConnectionId());
    expect(aEvents.some((event) => event.includes('glare collision: impolite peer ignored'))).toBe(true);
    expect(bEvents.some((event) => event.includes('glare collision: polite peer rolling back'))).toBe(true);
  });

  it('does not replace an active or established negotiation with a competing offer', async () => {
    const events: string[] = [];
    const manager = createManager({ onEvent: (peerId, event) => events.push(`${peerId} ${event}`) });
    const socket = fakeSocket() as WebSocket & { send: ReturnType<typeof vi.fn> };
    const peerConnection = FakePeerConnection.instances[0]!;
    await manager.createOffer('peer-b', socket);
    const negotiationId = manager.getActiveNegotiationId();
    const setRemoteDescription = vi.spyOn(peerConnection, 'setRemoteDescription');

    await manager.handleSignal({
      type: 'answer',
      from: 'peer-b',
      to: 'peer-a',
      payload: { type: 'answer', sdp: 'answer', negotiationId }
    }, socket);
    await manager.handleSignal({
      type: 'offer',
      from: 'peer-b',
      to: 'peer-a',
      payload: { type: 'offer', sdp: 'competing', negotiationId: 'stale-offer' }
    }, socket);

    expect(manager.getActiveNegotiationId()).toBe(negotiationId);
    expect(setRemoteDescription).toHaveBeenCalledOnce();
    expect(events.some((event) => event.includes('ignored competing offer'))).toBe(true);

    const channel = peerConnection.lastDataChannel!;
    channel.readyState = 'open';
    channel.onopen?.();
    await manager.handleSignal({
      type: 'offer',
      from: 'peer-b',
      to: 'peer-a',
      payload: { type: 'offer', sdp: 'replacement', negotiationId: 'new-offer' }
    }, socket);
    expect(manager.getActiveNegotiationId()).toBe(negotiationId);
    expect(setRemoteDescription).toHaveBeenCalledOnce();
    manager.closeConnection();
  });

  it('does not create another channel for repeated offers', async () => {
    const manager = createManager();
    const socket = fakeSocket();

    await manager.createOffer('peer-b', socket);
    await manager.createOffer('peer-b', socket);

    expect(FakePeerConnection.createDataChannelCalls).toBe(1);
  });

  it('recovers a non-polite glare collision after the local offer becomes stale', async () => {
    vi.useFakeTimers();
    const manager = createManager();
    const socket = fakeSocket();

    await manager.createOffer('peer-b', socket);
    await manager.handleSignal(signal('offer'), socket);
    expect(FakePeerConnection.createDataChannelCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(10001);
    await manager.createOffer('peer-b', socket);

    expect(FakePeerConnection.createDataChannelCalls).toBe(2);
    vi.useRealTimers();
  });

  it('replaces a stale connecting channel once signalling is stable', async () => {
    const manager = createManager();
    const socket = fakeSocket();
    const peerConnection = FakePeerConnection.instances[0];

    await manager.createOffer('peer-b', socket);
    await peerConnection.setLocalDescription({ type: 'rollback' });
    await manager.createOffer('peer-b', socket);

    expect(FakePeerConnection.createDataChannelCalls).toBe(2);
  });

  it('lets the answerer accept the incoming chat channel without creating one', async () => {
    const manager = createManager();
    const peerConnection = FakePeerConnection.instances[0];

    await manager.handleSignal(signal('offer'), fakeSocket());
    expect(FakePeerConnection.createDataChannelCalls).toBe(0);

    const channel = new FakeDataChannel(0);
    peerConnection.ondatachannel?.({ channel } as unknown as RTCDataChannelEvent);
    channel.readyState = 'open';
    channel.onopen?.();

    expect(manager.getDataChannelState()).toBe('open');
  });

  it('opens the normal offer-answer data channel path without creating a duplicate', async () => {
    const manager = createManager();
    const peerConnection = FakePeerConnection.instances[0];
    const socket = fakeSocket();

    await manager.createOffer('peer-b', socket);
    await manager.handleSignal(signal('answer'), socket);
    const channel = peerConnection.lastDataChannel!;
    channel.readyState = 'open';
    channel.onopen?.();
    await manager.createOffer('peer-b', socket);

    expect(manager.getDataChannelState()).toBe('open');
    expect(FakePeerConnection.createDataChannelCalls).toBe(1);
  });

  it('sends canonical object packets and ignores removed legacy post payloads', async () => {
    const receivedObjects: DistributedObject[] = [];
    const receivedBatches: DistributedObject[][] = [];
    const manager = createManager({
      onObject: (_peerId, object) => receivedObjects.push(object),
      onObjectsBatch: (_peerId, objects) => receivedBatches.push(objects)
    });
    const peerConnection = FakePeerConnection.instances[0];
    const socket = fakeSocket();
    await manager.createOffer('peer-b', socket);
    await manager.handleSignal(signal('answer'), socket);
    const channel = peerConnection.lastDataChannel!;
    channel.readyState = 'open';
    channel.onopen?.();

    const object = {
      object_id: 'a'.repeat(64),
      object_type: 'mycelium.post',
      author: 'author',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { content: 'wire object' },
      replication_policy: {},
      signature: 'object-signature'
    } as DistributedObject;
    manager.sendObject(object);
    manager.sendObjectsBatch([object]);
    const directObjectPacket = {
      protocol: 'mycelium',
      version: 1,
      id: 'direct-object-packet',
      type: 'OBJECT_STORE',
      timestamp: '2026-10-05T12:00:00.000Z',
      sender: 'peer-a',
      recipient: 'peer-b',
      payload: { object },
      signature: 'packet-signature'
    } as ObjectPacket;
    manager.sendObjectPacket(directObjectPacket);
    await Promise.resolve();

    expect(channel.send).toHaveBeenCalledWith(JSON.stringify(directObjectPacket));
    const sentTypes = channel.send.mock.calls.map(([payload]) => JSON.parse(payload).type);
    expect(sentTypes).toContain('OBJECT_STORE');
    expect(sentTypes).toContain('OBJECT_BATCH');
    expect(sentTypes).not.toContain('POST');
    expect(sentTypes).not.toContain('POST_BATCH');

    channel.onmessage?.({ data: JSON.stringify({ type: 'signed-post', post: object }) } as MessageEvent);
    channel.onmessage?.({ data: JSON.stringify({ type: 'posts-batch', posts: [object] }) } as MessageEvent);
    channel.onmessage?.({ data: JSON.stringify({ type: 'request-posts', since: null }) } as MessageEvent);
    expect(receivedObjects).toEqual([]);
    expect(receivedBatches).toEqual([]);
  });

  it('silently ignores inbound legacy MESSAGE packets without calling persistence handlers', () => {
    const receivedObjects: DistributedObject[] = [];
    const events: string[] = [];
    const manager = createManager({
      onObject: (_peerId, object) => receivedObjects.push(object),
      onEvent: (_peerId, event) => events.push(event)
    });
    events.length = 0;

    expect(() => (manager as any).handleMyceliumPacket({
      protocol: 'mycelium',
      version: 1,
      id: 'legacy-message',
      type: 'MESSAGE',
      timestamp: '2026-10-06T00:00:00.000Z',
      sender: 'peer-b',
      recipient: 'peer-a',
      payload: { message: { text: 'legacy plaintext' } },
      signature: 'signature'
    })).not.toThrow();

    expect(receivedObjects).toEqual([]);
    expect(events).toEqual([]);
  });

  it('rejects object packet sends when the channel is not open or send throws', async () => {
    const manager = createManager();
    const peerConnection = FakePeerConnection.instances[0];
    const objectPacket = { type: 'OBJECT_STORE' } as ObjectPacket;

    await expect(async () => manager.sendObjectPacket(objectPacket)).rejects.toThrow('Object packet send failed');

    await manager.createOffer('peer-b', fakeSocket());
    await manager.handleSignal(signal('answer'), fakeSocket());
    const channel = peerConnection.lastDataChannel!;
    channel.readyState = 'open';
    channel.onopen?.();
    channel.send.mockImplementationOnce(() => {
      throw new Error('channel failure');
    });

    expect(() => manager.sendObjectPacket(objectPacket)).toThrow('Object packet send failed');
  });

  it('keeps an answerer waiting for ondatachannel after signalling returns to stable', async () => {
    const manager = createManager();
    const peerConnection = FakePeerConnection.instances[0];

    await manager.handleSignal(signal('offer'), fakeSocket());
    expect(peerConnection.signalingState).toBe('stable');
    expect(manager.isNegotiating()).toBe(true);

    await manager.createOffer('peer-b', fakeSocket());
    expect(FakePeerConnection.createDataChannelCalls).toBe(0);
  });

  it('ignores an answer received after the connection is stable', async () => {
    const manager = createManager();
    const peerConnection = FakePeerConnection.instances[0];

    await expect(manager.handleSignal(signal('answer'), fakeSocket())).resolves.toBeUndefined();
    expect(peerConnection.remoteDescription).toBeNull();
  });

  it.each([
    ['new', 'new', 'stable'],
    ['connecting', 'connecting', 'stable'],
    ['answerer with remote offer', 'new', 'have-remote-offer']
  ] as const)('does not mark %s manager for replacement while it is active or negotiating', async (_name, connectionState, signalingState) => {
    const manager = createManager();
    const peerConnection = FakePeerConnection.instances[0];
    peerConnection.connectionState = connectionState;
    peerConnection.signalingState = signalingState;

    expect(manager.needsReplacement()).toBe(false);
    expect(manager.isNegotiating()).toBe(signalingState === 'have-remote-offer' || connectionState === 'connecting');
  });

  it.each(['failed', 'closed'] as const)('marks a %s manager for replacement', (connectionState) => {
    const manager = createManager();
    const peerConnection = FakePeerConnection.instances[0];
    peerConnection.connectionState = connectionState;

    expect(manager.needsReplacement()).toBe(true);
  });

  it('serializes concurrent signalling messages for one manager', async () => {
    const manager = createManager();

    await Promise.all([
      manager.handleSignal(signal('offer', 'peer-b'), fakeSocket()),
      manager.handleSignal(signal('offer', 'peer-c'), fakeSocket())
    ]);

    expect(FakePeerConnection.maxActiveRemoteDescriptionCalls).toBe(1);
  });

  it('closes a manager before removing it from the registry', () => {
    const manager = createManager();
    const managers = { 'peer-b': manager };
    const connection = FakePeerConnection.instances[0];

    expect(closeAndRemovePeerManager(managers, 'peer-b', manager)).toBe(true);
    expect(connection.connectionState).toBe('closed');
    expect(managers['peer-b']).toBeUndefined();
  });
});
