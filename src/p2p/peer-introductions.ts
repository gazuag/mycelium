import { publicKeysMatchByteForByte, verifySignedString } from '../crypto/identity';
import {
  verifyTransportBinding,
  type SignedTransportBinding
} from '../crypto/transport-binding';
import { validateTransportAddress } from '../crypto/transport-address-policy';
import { addTransportBindingSourceObservation } from '../storage/transport-binding-revisions';
import { TransportBindingCache } from '../services/transport-binding-discovery';
import type { BootstrapSourcesResult } from '../services/bootstrap-sources';
import { canonicalize, isMyceliumPacket, type MyceliumPacket } from './protocol';

export const PEER_INTRODUCTIONS_SCHEMA_VERSION = 1;
export const PEER_INTRODUCTIONS_MESSAGE_TTL_MS = 60_000;
export const PEER_INTRODUCTIONS_MAX_RECORDS = 8;
export const PEER_INTRODUCTIONS_MAX_RECORD_BYTES = 16 * 1024;
export const PEER_INTRODUCTIONS_MAX_TOTAL_BYTES = 32 * 1024;
export const PEER_INTRODUCTIONS_MAX_PER_PEER_PER_MINUTE = 4;
export const PEER_INTRODUCTIONS_MAX_GLOBAL_PER_MINUTE = 64;
export const PEER_INTRODUCTIONS_MAX_CACHE_ENTRIES = 128;
export const PEER_INTRODUCTIONS_CACHE_TTL_MS = 5 * 60_000;
export const PEER_INTRODUCTIONS_MAX_CONCURRENT_VALIDATIONS = 2;
const MAX_FUTURE_SKEW_MS = 5_000;
const MAX_PACKET_BYTES = PEER_INTRODUCTIONS_MAX_TOTAL_BYTES;
const RESPONSE_ENVELOPE_RESERVE_BYTES = 1024;

export interface PeerIntroductionsRequestPayload {
  schema_version: typeof PEER_INTRODUCTIONS_SCHEMA_VERSION;
  request_id: string;
  expires_at: string;
}

export interface PeerIntroductionsResponsePayload extends PeerIntroductionsRequestPayload {
  records: SignedTransportBinding[];
}

export interface PeerIntroductionsAuth {
  peerFingerprint: string;
  localFingerprint: string;
  authenticatedPublicKey: string;
  expectedRemotePublicKey: string;
}

export class PeerIntroductionsError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'PeerIntroductionsError';
  }
}

function fail(code: string, message: string): never {
  throw new PeerIntroductionsError(code, message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: unknown, fields: readonly string[]): asserts value is Record<string, unknown> {
  if (!isObject(value) || Object.keys(value).sort().join('\0') !== [...fields].sort().join('\0')) {
    fail('INVALID_PAYLOAD', 'Introduction payload has unexpected or missing fields');
  }
}

function parseIsoTimestamp(value: unknown): number {
  if (typeof value !== 'string') return fail('INVALID_TIMESTAMP', 'Timestamp must be an ISO string');
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    return fail('INVALID_TIMESTAMP', 'Timestamp must be canonical UTC');
  }
  return parsed;
}

export function createPeerIntroductionsRequestPayload(now = Date.now()): PeerIntroductionsRequestPayload {
  if (!Number.isFinite(now)) fail('INVALID_TIMESTAMP', 'Current time is invalid');
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const requestId = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return {
    schema_version: PEER_INTRODUCTIONS_SCHEMA_VERSION,
    request_id: requestId,
    expires_at: new Date(now + PEER_INTRODUCTIONS_MESSAGE_TTL_MS).toISOString()
  };
}

function parseBasePayload(
  packet: MyceliumPacket,
  now: number
): PeerIntroductionsRequestPayload {
  exactKeys(packet.payload, ['schema_version', 'request_id', 'expires_at']);
  const payload = packet.payload;
  if (payload.schema_version !== PEER_INTRODUCTIONS_SCHEMA_VERSION
    || typeof payload.request_id !== 'string'
    || !/^[0-9a-f]{32}$/.test(payload.request_id)) {
    fail('INVALID_PAYLOAD', 'Unsupported introduction schema or request ID');
  }
  const timestamp = parseIsoTimestamp(packet.timestamp);
  const expiresAt = parseIsoTimestamp(payload.expires_at);
  if (timestamp < now - PEER_INTRODUCTIONS_MESSAGE_TTL_MS
    || timestamp > now + MAX_FUTURE_SKEW_MS
    || expiresAt <= now
    || expiresAt > timestamp + PEER_INTRODUCTIONS_MESSAGE_TTL_MS
    || expiresAt > now + PEER_INTRODUCTIONS_MESSAGE_TTL_MS) {
    fail('EXPIRED_MESSAGE', 'Introduction message is expired or outside its time window');
  }
  return payload as unknown as PeerIntroductionsRequestPayload;
}

function parseResponsePayload(
  packet: MyceliumPacket,
  now: number
): PeerIntroductionsResponsePayload {
  exactKeys(packet.payload, ['schema_version', 'request_id', 'expires_at', 'records']);
  const { records } = packet.payload;
  if (!Array.isArray(records) || records.length > PEER_INTRODUCTIONS_MAX_RECORDS) {
    fail('RECORD_LIMIT', 'Introduction response exceeds the record limit');
  }
  const sizes = records.map((record) => {
    let size: number;
    try {
      size = new TextEncoder().encode(JSON.stringify(record)).byteLength;
    } catch {
      return fail('INVALID_RECORD', 'Introduction record is not JSON serializable');
    }
    if (size > PEER_INTRODUCTIONS_MAX_RECORD_BYTES) {
      fail('RECORD_SIZE_LIMIT', 'Introduction record exceeds the per-record byte limit');
    }
    return size;
  });
  if (sizes.reduce((total, size) => total + size, 0) > PEER_INTRODUCTIONS_MAX_TOTAL_BYTES) {
    fail('RESPONSE_SIZE_LIMIT', 'Introduction response exceeds the total record byte limit');
  }
  if (new TextEncoder().encode(JSON.stringify(packet.payload)).byteLength > PEER_INTRODUCTIONS_MAX_TOTAL_BYTES) {
    fail('RESPONSE_SIZE_LIMIT', 'Introduction response payload exceeds the total byte limit');
  }
  if (new TextEncoder().encode(JSON.stringify(packet)).byteLength > MAX_PACKET_BYTES) {
    fail('RESPONSE_SIZE_LIMIT', 'Introduction response packet exceeds the total byte limit');
  }
  const base = parseBasePayload({
    ...packet,
    payload: {
      schema_version: packet.payload.schema_version,
      request_id: packet.payload.request_id,
      expires_at: packet.payload.expires_at
    }
  }, now);
  return { ...base, records: records as SignedTransportBinding[] };
}

async function assertAuthenticatedPacket(
  packet: MyceliumPacket,
  auth: PeerIntroductionsAuth
): Promise<void> {
  if (!isMyceliumPacket(packet)
    || (packet.type !== 'PEER_INTRODUCTIONS_REQUEST' && packet.type !== 'PEER_INTRODUCTIONS_RESPONSE')) {
    fail('INVALID_PACKET', 'Invalid peer-introduction packet');
  }
  if (packet.signature === 'unsigned-v1') fail('UNSIGNED_PACKET', 'Unsigned peer-introduction packets are not accepted');
  if (packet.id.trim().length === 0 || packet.id.length > 128
    || packet.sender !== auth.peerFingerprint
    || packet.recipient !== auth.localFingerprint) {
    fail('IDENTITY_MISMATCH', 'Introduction packet sender or recipient does not match the session');
  }
  if (new TextEncoder().encode(JSON.stringify(packet)).byteLength > MAX_PACKET_BYTES) {
    fail('RESPONSE_SIZE_LIMIT', 'Introduction packet exceeds the total byte limit');
  }
  if (!auth.authenticatedPublicKey
    || !publicKeysMatchByteForByte(auth.authenticatedPublicKey, auth.expectedRemotePublicKey)) {
    fail('UNAUTHENTICATED_SESSION', 'Introduction session is not authenticated by its transport binding key');
  }
  const { signature, ...unsignedPacket } = packet;
  let signatureBytes: string;
  try {
    signatureBytes = atob(signature);
  } catch {
    fail('INVALID_SIGNATURE', 'Malformed introduction packet signature');
  }
  if (signatureBytes.length !== 64) fail('INVALID_SIGNATURE', 'Introduction signature must be 64-byte P-256');
  let valid: boolean;
  try {
    valid = await verifySignedString(
      auth.authenticatedPublicKey,
      canonicalize(unsignedPacket),
      signature
    );
  } catch {
    fail('INVALID_SIGNATURE', 'Could not verify the introduction packet signature');
  }
  if (!valid) fail('INVALID_SIGNATURE', 'Introduction packet signature verification failed');
}

function hasPublicDirectLease(record: SignedTransportBinding, now: number): boolean {
  const activeLeases = record.binding.address_leases.filter((lease) => Date.parse(lease.expires_at) > now);
  if (activeLeases.length === 0 || record.binding.address_leases.length === 0) return false;
  return record.binding.address_leases.every((lease) => {
    try {
      return validateTransportAddress(lease.address, record.binding.peer_id, 'public').type === 'webrtc-direct';
    } catch {
      return false;
    }
  });
}

export function isShareablePeerIntroduction(
  record: SignedTransportBinding,
  now = Date.now()
): boolean {
  return record.binding.revoked === false
    && Date.parse(record.binding.expires_at) > now
    && hasPublicDirectLease(record, now);
}

export function selectShareablePeerIntroductions(
  records: readonly SignedTransportBinding[],
  now = Date.now()
): SignedTransportBinding[] {
  const selected: SignedTransportBinding[] = [];
  let bytes = 0;
  for (const record of records) {
    if (selected.length >= PEER_INTRODUCTIONS_MAX_RECORDS || !isShareablePeerIntroduction(record, now)) continue;
    const size = new TextEncoder().encode(JSON.stringify(record)).byteLength;
    if (size > PEER_INTRODUCTIONS_MAX_RECORD_BYTES
      || bytes + size > PEER_INTRODUCTIONS_MAX_TOTAL_BYTES - RESPONSE_ENVELOPE_RESERVE_BYTES) continue;
    selected.push(structuredClone(record));
    bytes += size;
  }
  return selected;
}

export function selectShareableBootstrapIntroductions(
  result: Pick<BootstrapSourcesResult, 'fetched' | 'seed'>,
  now = Date.now()
): SignedTransportBinding[] {
  return selectShareablePeerIntroductions([...result.fetched, ...result.seed], now);
}

export function isInitialContactIntroductionPeer(
  peerFingerprint: string,
  initialContactFingerprints: ReadonlySet<string>
): boolean {
  return initialContactFingerprints.has(peerFingerprint);
}

export class PeerIntroductionsGuard {
  private readonly seen = new Map<string, { seenAt: number; packetKey: string }>();
  private readonly perPeerRequests = new Map<string, number[]>();
  private globalRequests: number[] = [];
  private activeValidations = 0;
  private activeRequestValidations = 0;
  private readonly pendingRequestsByPeer = new Map<string, number>();
  private pendingGlobalRequests = 0;

  constructor(private readonly now: () => number = Date.now) {}

  async acceptRequest(packet: MyceliumPacket, auth: PeerIntroductionsAuth): Promise<PeerIntroductionsRequestPayload> {
    const now = this.now();
    if (!isMyceliumPacket(packet) || packet.type !== 'PEER_INTRODUCTIONS_REQUEST') {
      fail('INVALID_PACKET', 'Invalid peer-introduction request');
    }
    const payload = parseBasePayload(packet, now);
    this.rejectSeen(packet, payload.request_id, now);
    if (this.activeRequestValidations >= PEER_INTRODUCTIONS_MAX_CONCURRENT_VALIDATIONS) {
      fail('VALIDATION_LIMIT', 'Too many peer-introduction requests are being authenticated');
    }
    if (!this.reserveRequest(auth.peerFingerprint, now)) {
      fail('RATE_LIMIT', 'Peer-introduction request limit exceeded');
    }
    this.activeRequestValidations += 1;
    try {
      await assertAuthenticatedPacket(packet, auth);
      if (!this.recordRequest(auth.peerFingerprint, now)) {
        fail('RATE_LIMIT', 'Peer-introduction request limit exceeded');
      }
      this.remember(packet, payload.request_id, now);
      return payload;
    } finally {
      this.activeRequestValidations -= 1;
      this.releaseRequest(auth.peerFingerprint);
    }
  }

  tryRecordOutgoingRequest(peerFingerprint: string, now = this.now()): boolean {
    return this.recordRequest(peerFingerprint, now);
  }

  async acceptResponse(
    packet: MyceliumPacket,
    auth: PeerIntroductionsAuth,
    expectedRequestId: string,
    namespace: string,
    isCurrentSession: () => boolean = () => true
  ): Promise<SignedTransportBinding[]> {
    const now = this.now();
    if (!isMyceliumPacket(packet) || packet.type !== 'PEER_INTRODUCTIONS_RESPONSE') {
      fail('INVALID_PACKET', 'Invalid peer-introduction response');
    }
    const payload = parseResponsePayload(packet, now);
    if (!expectedRequestId || payload.request_id !== expectedRequestId) {
      fail('REQUEST_MISMATCH', 'Introduction response does not match a pending request');
    }
    this.rejectSeen(packet, payload.request_id, now);
    if (this.activeValidations >= PEER_INTRODUCTIONS_MAX_CONCURRENT_VALIDATIONS) {
      fail('VALIDATION_LIMIT', 'Too many introduction responses are being validated');
    }
    this.activeValidations += 1;
    try {
      await assertAuthenticatedPacket(packet, auth);
      this.remember(packet, payload.request_id, now);
      const verified: SignedTransportBinding[] = [];
      const duplicateSubjects = new Set<string>();
      for (const candidate of payload.records) {
        const size = new TextEncoder().encode(JSON.stringify(candidate)).byteLength;
        if (size > PEER_INTRODUCTIONS_MAX_RECORD_BYTES) {
          fail('RECORD_SIZE_LIMIT', 'Introduction record exceeds the per-record byte limit');
        }
        const record = await verifyTransportBinding(candidate, {
          namespace,
          highestSeenRevision: -1,
          now,
          addressPolicy: 'any'
        });
        if (record.binding.revoked
          || record.binding.transport_key_type !== 'libp2p-ed25519'
          || !isShareablePeerIntroduction(record, now)) {
          fail('INVALID_RECORD', 'Introduced binding must have an active public WebRTC Direct lease');
        }
        const scope = `${record.binding.mycelium_fingerprint}\0${record.binding.peer_id}`;
        if (duplicateSubjects.has(scope)) fail('DUPLICATE_RECORD', 'Response contains duplicate subject transport records');
        duplicateSubjects.add(scope);
        verified.push(record);
      }
      if (!isCurrentSession()) {
        fail('UNAUTHENTICATED_SESSION', 'Introduction session is no longer current and connected');
      }

      const byFingerprint = new Map<string, SignedTransportBinding[]>();
      for (const record of verified) {
        const fingerprint = record.binding.mycelium_fingerprint;
        byFingerprint.set(fingerprint, [...(byFingerprint.get(fingerprint) ?? []), record]);
      }
      const observedAt = new Date(now).toISOString();
      for (const [fingerprint, records] of byFingerprint) {
        await new TransportBindingCache(namespace, fingerprint).apply(records, now);
        for (const record of records) {
          await addTransportBindingSourceObservation(namespace, fingerprint, record.binding.peer_id, {
            source: `peer-intro:${auth.peerFingerprint}`,
            observedAt
          }, now);
        }
      }
      return verified.map((record) => structuredClone(record));
    } finally {
      this.activeValidations -= 1;
    }
  }

  private recordRequest(peerFingerprint: string, now: number): boolean {
    this.prune(now);
    const peerRequests = (this.perPeerRequests.get(peerFingerprint) ?? [])
      .filter((timestamp) => timestamp > now - 60_000);
    if (peerRequests.length >= PEER_INTRODUCTIONS_MAX_PER_PEER_PER_MINUTE
      || this.globalRequests.length >= PEER_INTRODUCTIONS_MAX_GLOBAL_PER_MINUTE) {
      return false;
    }
    peerRequests.push(now);
    this.perPeerRequests.delete(peerFingerprint);
    this.perPeerRequests.set(peerFingerprint, peerRequests);
    while (this.perPeerRequests.size > PEER_INTRODUCTIONS_MAX_CACHE_ENTRIES) {
      const oldest = this.perPeerRequests.keys().next().value;
      if (oldest === undefined) break;
      this.perPeerRequests.delete(oldest);
    }
    this.globalRequests.push(now);
    return true;
  }

  private reserveRequest(peerFingerprint: string, now: number): boolean {
    this.prune(now);
    const peerCount = (this.perPeerRequests.get(peerFingerprint) ?? [])
      .filter((timestamp) => timestamp > now - 60_000).length;
    const pendingPeerCount = this.pendingRequestsByPeer.get(peerFingerprint) ?? 0;
    if (peerCount + pendingPeerCount >= PEER_INTRODUCTIONS_MAX_PER_PEER_PER_MINUTE
      || this.globalRequests.length + this.pendingGlobalRequests >= PEER_INTRODUCTIONS_MAX_GLOBAL_PER_MINUTE) {
      return false;
    }
    this.pendingRequestsByPeer.set(peerFingerprint, pendingPeerCount + 1);
    this.pendingGlobalRequests += 1;
    return true;
  }

  private releaseRequest(peerFingerprint: string): void {
    const pendingPeerCount = this.pendingRequestsByPeer.get(peerFingerprint) ?? 0;
    if (pendingPeerCount <= 1) this.pendingRequestsByPeer.delete(peerFingerprint);
    else this.pendingRequestsByPeer.set(peerFingerprint, pendingPeerCount - 1);
    this.pendingGlobalRequests -= 1;
  }

  private requestCacheKey(packet: MyceliumPacket, requestId: string): string {
    return `${packet.sender}\0${requestId}`;
  }

  private packetCacheKey(packet: MyceliumPacket): string {
    return `${packet.sender}\0${packet.id}`;
  }

  private rejectSeen(packet: MyceliumPacket, requestId: string, now: number): void {
    this.prune(now);
    if (this.seen.size >= PEER_INTRODUCTIONS_MAX_CACHE_ENTRIES) {
      fail('REPLAY_CACHE_FULL', 'Peer-introduction replay cache is full until entries expire');
    }
    const requestKey = this.requestCacheKey(packet, requestId);
    const packetKey = this.packetCacheKey(packet);
    if (this.seen.has(requestKey)
      || [...this.seen.values()].some((entry) => entry.packetKey === packetKey)) {
      fail('REPLAYED_MESSAGE', 'Peer-introduction packet or request ID was already seen');
    }
  }

  private remember(packet: MyceliumPacket, requestId: string, now: number): void {
    if (this.seen.size >= PEER_INTRODUCTIONS_MAX_CACHE_ENTRIES) {
      fail('REPLAY_CACHE_FULL', 'Peer-introduction replay cache is full until entries expire');
    }
    this.seen.set(this.requestCacheKey(packet, requestId), {
      seenAt: now,
      packetKey: this.packetCacheKey(packet)
    });
  }

  private prune(now: number): void {
    for (const [key, seenAt] of this.seen) {
      if (seenAt.seenAt <= now - PEER_INTRODUCTIONS_CACHE_TTL_MS) this.seen.delete(key);
    }
    this.globalRequests = this.globalRequests.filter((timestamp) => timestamp > now - 60_000);
    for (const [fingerprint, timestamps] of this.perPeerRequests) {
      const retained = timestamps.filter((timestamp) => timestamp > now - 60_000);
      if (retained.length === 0) this.perPeerRequests.delete(fingerprint);
      else this.perPeerRequests.set(fingerprint, retained);
    }
  }
}
