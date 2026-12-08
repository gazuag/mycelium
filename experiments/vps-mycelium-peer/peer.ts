import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { webcrypto } from 'node:crypto';
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { identify } from '@libp2p/identify';
import { noise } from '@libp2p/noise';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { webRTCDirect } from '@libp2p/webrtc';
import { yamux } from '@libp2p/yamux';
import { createLibp2p } from 'libp2p';
import {
  deriveFingerprint,
  exportPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair,
  importPrivateKey,
  signString,
  verifySignedString
} from '../../src/crypto/identity';
import {
  MAX_TRANSPORT_BINDING_LIFETIME_SECONDS,
  signTransportBinding,
  transportBindingFingerprint,
  verifyTransportBinding
} from '../../src/crypto/transport-binding';
import { validateObject } from '../../src/object-layer/envelope';
import { encodeLibp2pFrame, Libp2pFrameDecoder } from '../../src/p2p/libp2p-data-channel';
import { buildPacket, canonicalize, isMyceliumPacket } from '../../src/p2p/protocol';

if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });

const SESSION_PROTOCOL = '/mycelium/peer-session/1.0.0';
const NAMESPACE = process.env.MYCELIUM_NETWORK_NAMESPACE ?? 'mycelium:mainnet';
if (NAMESPACE === 'mycelium:mainnet') throw new Error('The experimental VPS peer must use an isolated Mycelium network namespace');
const MAX_OBJECTS = 1000;
const MAX_OBJECT_BYTES = 100 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const dataDirectory = process.env.DATA_DIR;
if (!dataDirectory) throw new Error('DATA_DIR is required');
const host = process.env.P2P_HOST ?? '0.0.0.0';
const udpPort = Number(process.env.P2P_UDP_PORT ?? 43091);
const advertiseIp = process.env.P2P_ADVERTISE_IP;
if (!Number.isInteger(udpPort) || udpPort < 1024 || udpPort > 65535) {
  throw new Error('P2P_UDP_PORT must be an unprivileged UDP port');
}
if (!advertiseIp || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(advertiseIp)) {
  throw new Error('P2P_ADVERTISE_IP must be a public IPv4 address');
}

await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
const identityPath = resolve(dataDirectory, 'identity.json');
const objectsPath = resolve(dataDirectory, 'objects.json');

type PersistedIdentity = {
  publicKey: string;
  privateKey: string;
  transportPrivateKey: string;
  bindingRevision: number;
};

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}

async function atomicWrite(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

const persisted = await readJson<PersistedIdentity | null>(identityPath, null);
let publicKey: string;
let privateKeyBase64: string;
let privateKey: CryptoKey;
let transportPrivateKey;
let bindingRevision = persisted?.bindingRevision ?? -1;

if (persisted?.publicKey && persisted.privateKey && persisted.transportPrivateKey) {
  publicKey = persisted.publicKey;
  privateKeyBase64 = persisted.privateKey;
  privateKey = await importPrivateKey(privateKeyBase64);
  transportPrivateKey = privateKeyFromProtobuf(
    new Uint8Array(Buffer.from(persisted.transportPrivateKey, 'base64'))
  );
} else {
  const identityPair = await generateIdentityKeyPair();
  publicKey = await exportPublicKey(identityPair.publicKey);
  privateKeyBase64 = await exportPrivateKey(identityPair.privateKey);
  privateKey = await importPrivateKey(privateKeyBase64);
  transportPrivateKey = await generateKeyPair('Ed25519');
}
const fingerprint = await deriveFingerprint(publicKey);
if (await transportBindingFingerprint(publicKey) !== fingerprint) {
  throw new Error('Mycelium identity fingerprint implementations disagree');
}
const peerId = peerIdFromPrivateKey(transportPrivateKey).toString();
const transportKeyBytes = privateKeyToProtobuf(transportPrivateKey);

const node = await createLibp2p({
  privateKey: transportPrivateKey,
  addresses: { listen: [`/ip4/${host}/udp/${udpPort}/webrtc-direct`] },
  transports: [webRTCDirect()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  services: { identify: identify() }
});

await node.start();
await atomicWrite(identityPath, {
  publicKey,
  privateKey: privateKeyBase64,
  transportPrivateKey: Buffer.from(transportKeyBytes).toString('base64'),
  bindingRevision
} satisfies PersistedIdentity);

const advertisedAddress = node.getMultiaddrs()
  .map((address) => address.toString())
  .find((address) => address.includes('/webrtc-direct/') && address.endsWith(`/p2p/${peerId}`));
if (!advertisedAddress) throw new Error('libp2p did not advertise a WebRTC Direct listener');
const publicAddress = advertisedAddress.replace(/^\/ip4\/[^/]+\//, `/ip4/${advertiseIp}/`);

const issuedAt = Date.now();
const expiresAt = issuedAt + MAX_TRANSPORT_BINDING_LIFETIME_SECONDS * 1000;
const timestamp = (value: number) => new Date(Math.floor(value / 1000) * 1000).toISOString().slice(0, 19) + 'Z';
bindingRevision += 1;
const binding = await signTransportBinding({
  domain: 'mycelium.transport-binding',
  schema_version: 1,
  network_namespace: NAMESPACE,
  mycelium_public_key: publicKey,
  mycelium_fingerprint: fingerprint,
  peer_id: peerId,
  transport_key_type: 'libp2p-ed25519',
  revision: bindingRevision,
  issued_at: timestamp(issuedAt),
  expires_at: timestamp(expiresAt),
  revoked: false,
  address_leases: [{
    type: 'multiaddr',
    address: publicAddress,
    expires_at: timestamp(expiresAt)
  }]
}, privateKey);
await atomicWrite(identityPath, {
  publicKey,
  privateKey: privateKeyBase64,
  transportPrivateKey: Buffer.from(transportKeyBytes).toString('base64'),
  bindingRevision
} satisfies PersistedIdentity);

const objects = new Map<string, Record<string, unknown>>();
const stored = await readJson<Record<string, Record<string, unknown>>>(objectsPath, {});
for (const [objectId, object] of Object.entries(stored)) {
  if (await validateObject(object)) objects.set(objectId, object);
}

const profile = {
  author: fingerprint,
  publicKey,
  displayName: 'Mycelium VPS bootstrap',
  following: false,
  timestamp: new Date().toISOString(),
  sequence: 1,
  bio: 'A test bootstrap peer for the Mycelium libp2p network.'
};
const signer = (packet: any) =>
  signString(privateKeyBase64, canonicalize(packet));

let persistInFlight: Promise<void> = Promise.resolve();
async function persistObjects() {
  const snapshot = Object.fromEntries(objects);
  persistInFlight = persistInFlight.then(() => atomicWrite(objectsPath, snapshot));
  await persistInFlight;
}

function enforceObjectStoreBounds() {
  while (objects.size > MAX_OBJECTS) objects.delete(objects.keys().next().value!);
  let bytes = 0;
  for (const value of objects.values()) bytes += encoder.encode(JSON.stringify(value)).byteLength;
  while (bytes > MAX_OBJECT_BYTES && objects.size > 0) {
    const oldestId = objects.keys().next().value!;
    bytes -= encoder.encode(JSON.stringify(objects.get(oldestId))).byteLength;
    objects.delete(oldestId);
  }
}

function frameSend(stream: any, packet: unknown) {
  const bytes = encoder.encode(JSON.stringify(packet));
  if (!stream.send(encodeLibp2pFrame(bytes))) {
    throw new Error('Mycelium stream is backpressured');
  }
}

async function sendPacket(stream: any, recipient: string, type: string, payload: Record<string, unknown>) {
  const packet = await buildPacket(fingerprint, recipient, type as any, payload, signer);
  frameSend(stream, packet);
  return packet;
}

async function authenticateRemoteProfile(packet: any): Promise<{ fingerprint: string; publicKey: string } | null> {
  if (!isMyceliumPacket(packet) || !['PROFILE_UPDATE', 'PROFILE_RESPONSE'].includes(packet.type)) return null;
  const metadata = packet.payload?.profile ?? packet.payload?.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const candidate = metadata as Record<string, unknown>;
  if (candidate.author !== packet.sender || typeof candidate.publicKey !== 'string'
    || !Number.isSafeInteger(candidate.sequence) || Number(candidate.sequence) < 1
    || typeof candidate.displayName !== 'string' || typeof candidate.following !== 'boolean'
    || typeof candidate.timestamp !== 'string') return null;
  const remoteFingerprint = await deriveFingerprint(candidate.publicKey);
  if (remoteFingerprint !== packet.sender) return null;
  const { signature, ...unsigned } = packet;
  if (typeof signature !== 'string'
    || !await verifySignedString(candidate.publicKey, canonicalize(unsigned), signature)) return null;
  return { fingerprint: remoteFingerprint, publicKey: candidate.publicKey };
}

async function verifyRemotePacket(packet: any, remote: { fingerprint: string; publicKey: string }) {
  if (!isMyceliumPacket(packet) || packet.sender !== remote.fingerprint
    || (packet.recipient !== fingerprint && packet.recipient !== null)) return false;
  if (packet.signature === 'unsigned-v1') {
    return ['FIND', 'PING', 'PONG', 'HELLO'].includes(packet.type);
  }
  const { signature, ...unsigned } = packet;
  return typeof signature === 'string'
    && await verifySignedString(remote.publicKey, canonicalize(unsigned), signature);
}

async function handleSession(stream: any, connection: any) {
  const remoteAddress = connection.remoteAddr?.toString?.() ?? '';
  if (connection.direct !== true || connection.limits != null
    || (!remoteAddress.includes('/webrtc/') && !remoteAddress.includes('/webrtc-direct/'))) {
    stream.abort(new Error('Mycelium VPS peer accepts only direct WebRTC sessions'));
    await connection.close().catch(() => {});
    return;
  }
  stream.maxReadBufferLength = 4 * 1024 * 1024;
  stream.maxWriteBufferLength = 4 * 1024 * 1024;
  const frameDecoder = new Libp2pFrameDecoder();
  let remoteFingerprint: string | null = null;
  let expectedRemotePublicKey: string | null = null;
  let remoteProfile: { fingerprint: string; publicKey: string } | null = null;
  let bindingHandshakeReceived = false;
  const pendingUnauthenticatedPackets: any[] = [];
  let profileSent = false;
  let closed = false;
  let packetQueue: Promise<void> = Promise.resolve();

  const sendProfile = async (recipient: string) => {
    await sendPacket(stream, recipient, 'PROFILE_RESPONSE', { profile });
    profileSent = true;
  };

  const handlePacket = async (packet: any) => {
    if (!isMyceliumPacket(packet)) {
      throw new Error('Invalid Mycelium packet received');
    }
    if (!/^(?:[0-9a-f]{2}:){7}[0-9a-f]{2}$/i.test(packet.sender)) {
      throw new Error('Mycelium packet sender is not a fingerprint');
    }
    if (packet.recipient !== fingerprint && packet.recipient !== null) {
      throw new Error('Mycelium packet was addressed to another identity');
    }
    if (remoteFingerprint && packet.sender !== remoteFingerprint) {
      throw new Error('Mycelium packet sender changed during a session');
    }
    remoteFingerprint ??= packet.sender;

    if (!profileSent) {
      await sendPacket(stream, remoteFingerprint, 'HELLO', {
        nodeId: fingerprint,
        nickname: 'Mycelium VPS bootstrap',
        softwareVersion: 'mycelium-libp2p-vps/0.1',
        protocolVersion: 1,
        capabilities: ['profiles', 'posts', 'messages', 'relay-v1']
      });
      await sendProfile(remoteFingerprint);
    }

    if (packet.type === 'PROFILE_REQUEST') {
      await sendProfile(remoteFingerprint);
      return;
    }
    if (packet.type === 'PROFILE_UPDATE' || packet.type === 'PROFILE_RESPONSE') {
      const authenticated = await authenticateRemoteProfile(packet);
      if (!authenticated || authenticated.fingerprint !== remoteFingerprint
        || (expectedRemotePublicKey !== null && authenticated.publicKey !== expectedRemotePublicKey)) {
        throw new Error('Remote Mycelium profile authentication failed');
      }
      remoteProfile = authenticated;
      console.info('PEER_PROFILE_AUTHENTICATED fingerprint=' + remoteFingerprint);
      const pending = pendingUnauthenticatedPackets.splice(0);
      for (const queuedPacket of pending) await handlePacket(queuedPacket);
      return;
    }
    if (!remoteProfile) {
      if (['HELLO', 'PING', 'PONG', 'FIND'].includes(packet.type)) {
        if (pendingUnauthenticatedPackets.length >= 32) {
          throw new Error('Too many Mycelium packets arrived before profile authentication');
        }
        pendingUnauthenticatedPackets.push(packet);
        return;
      }
      throw new Error('Mycelium profile must be authenticated before application data is accepted');
    }
    if (!(await verifyRemotePacket(packet, remoteProfile))) {
      throw new Error('Mycelium packet signature verification failed');
    }
    if (packet.type === 'PING') {
      await sendPacket(stream, remoteFingerprint, 'PONG', {
        pingId: packet.payload?.pingId ?? packet.id,
        sentAt: packet.payload?.sentAt ?? packet.timestamp
      });
      return;
    }
    if (packet.type === 'OBJECT_STORE') {
      const object = packet.payload?.object;
      if (!object || typeof object !== 'object' || Array.isArray(object) || !(await validateObject(object))) {
        console.warn(`OBJECT_REJECTED peer=${remoteFingerprint}`);
        return;
      }
      const objectId = String((object as any).object_id);
      objects.set(objectId, object as Record<string, unknown>);
      enforceObjectStoreBounds();
      await persistObjects();
      console.info(`OBJECT_STORED objectId=${objectId} peer=${remoteFingerprint} count=${objects.size}`);
      return;
    }
    if (packet.type === 'OBJECT_BATCH') {
      const batch = Array.isArray(packet.payload?.objects) ? packet.payload.objects : [];
      if (batch.length > 100) throw new Error('Object batch exceeds the test peer limit of 100 objects');
      let storedCount = 0;
      for (const object of batch) {
        if (!object || typeof object !== 'object' || Array.isArray(object) || !(await validateObject(object))) continue;
        const objectId = String((object as any).object_id);
        objects.set(objectId, object as Record<string, unknown>);
        storedCount += 1;
      }
      enforceObjectStoreBounds();
      await persistObjects();
      console.info(`OBJECT_BATCH_STORED count=${storedCount} peer=${remoteFingerprint}`);
      return;
    }
    if (packet.type === 'FIND') {
      const requested = Array.isArray(packet.payload?.requested_objects)
        ? packet.payload.requested_objects
        : [packet.payload?.object_id];
      const objectId = typeof requested[0] === 'string' ? requested[0] : '';
      const object = objects.get(objectId);
      const responsePayload = {
        objects: object ? [object] : [],
        object_id: objectId,
        requestId: packet.payload?.requestId,
        complete: true,
        ...(typeof packet.payload?.expiresAt === 'string' ? { expiresAt: packet.payload.expiresAt } : {}),
        ...(typeof packet.payload?.origin === 'string' ? { origin: packet.payload.origin } : {}),
        ...(object ? { object } : {})
      };
      await sendPacket(stream, remoteFingerprint, 'FIND_RESPONSE', responsePayload);
      console.info(`FIND_RESPONSE_SENT objectId=${objectId} found=${Boolean(object)} peer=${remoteFingerprint}`);
      return;
    }
  };

  stream.addEventListener('message', (event: any) => {
    try {
      const data = event.data instanceof Uint8Array ? event.data : event.data.subarray();
      for (const frame of frameDecoder.push(data)) {
        const message = JSON.parse(decoder.decode(frame));
        if (!bindingHandshakeReceived) {
          bindingHandshakeReceived = true;
          packetQueue = packetQueue.then(async () => {
            if (!message || typeof message !== 'object' || Array.isArray(message)
              || Object.keys(message).sort().join(',') !== 'binding,type'
              || message.type !== 'MYCELIUM_BINDING_HANDSHAKE') {
              throw new Error('Stream did not begin with a signed Mycelium transport-binding handshake');
            }
            const remoteBinding = await verifyTransportBinding(message.binding, {
              namespace: NAMESPACE,
              highestSeenRevision: -1
            });
            if (remoteBinding.binding.peer_id !== connection.remotePeer.toString()) {
              throw new Error('Remote transport binding does not match the authenticated libp2p Peer ID');
            }
            remoteFingerprint = remoteBinding.binding.mycelium_fingerprint;
            expectedRemotePublicKey = remoteBinding.binding.mycelium_public_key;
            frameSend(stream, { type: 'MYCELIUM_BINDING_HANDSHAKE', binding });
            console.info(`PEER_BINDING_AUTHENTICATED fingerprint=${remoteFingerprint}`);
          }).catch((error) => {
            console.warn(`SESSION_HANDSHAKE_REJECTED peer=${connection.remotePeer} error=${error.message}`);
            stream.abort(error);
          });
        } else {
          packetQueue = packetQueue.then(() => handlePacket(message)).catch((error) => {
            console.warn(`SESSION_PACKET_REJECTED peer=${remoteFingerprint ?? connection.remotePeer} error=${error.message}`);
            stream.abort(error);
          });
        }
      }
    } catch (error) {
      stream.abort(error instanceof Error ? error : new Error(String(error)));
    }
  });
  stream.addEventListener('close', () => {
    if (closed) return;
    closed = true;
    try { frameDecoder.finish(); } catch {}
    console.info(`SESSION_CLOSED peer=${remoteFingerprint ?? connection.remotePeer}`);
  });
  stream.addEventListener('message:error', (event: any) => {
    stream.abort(event.detail ?? new Error('Mycelium stream message failed'));
  });
  console.info(`SESSION_OPEN peer=${connection.remotePeer} address=${remoteAddress}`);
}

await node.handle(SESSION_PROTOCOL, (stream, connection) => {
  void handleSession(stream, connection).catch(async (error) => {
    console.warn(`SESSION_REJECTED peer=${connection.remotePeer} error=${error.message}`);
    stream.abort(error);
    await connection.close().catch(() => {});
  });
}, { maxInboundStreams: 20 });

console.info(`READY_PEER_ID=${peerId}`);
console.info(`READY_FINGERPRINT=${fingerprint}`);
console.info(`READY_PUBLIC_KEY=${publicKey}`);
console.info(`READY_MULTIADDR=${publicAddress}`);
console.info(`READY_BINDING_JSON=${JSON.stringify(binding)}`);
console.info(`READY_OBJECT_COUNT=${objects.size}`);

let stopping: Promise<void> | null = null;
async function shutdown() {
  if (stopping) return stopping;
  stopping = (async () => {
    await persistObjects();
    await node.stop();
    console.info('STOPPED');
  })();
  return stopping;
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
