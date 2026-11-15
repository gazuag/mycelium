import { deriveFingerprint, signString, verifySignedString } from './identity';
import {
  importEncryptionPrivateKey,
  importEncryptionPublicKey,
  type EncryptionKeyBinding,
  verifyEncryptionKeyBinding
} from './dm-crypto';
import { validateIdentityObject, type IdentityObject } from '../object-layer/identity-object';
import { isObjectExpired } from '../object-layer/envelope';
import { isPeerFingerprint } from '../p2p/protocol';
import type { PeerSignalMessage } from '../p2p/signalling';

export const PEER_SIGNAL_ENVELOPE_PROTOCOL = 'mycelium-peer-signal-envelope-v1';
export const PEER_SIGNAL_KDF_DOMAIN = 'mycelium-peer-signal-kdf-v1';
export const MAX_PEER_SIGNAL_PAYLOAD_BYTES = 100_000;
export const MAX_PEER_SIGNAL_ENVELOPE_BYTES = 140_000;
export const MAX_PEER_SIGNAL_TTL_MS = 60_000;
export const DEFAULT_PEER_SIGNAL_TTL_MS = 30_000;
export const MAX_PEER_SIGNAL_REPLAY_ENTRIES = 8_192;
export const MAX_PEER_SIGNAL_REPLAY_ENTRIES_PER_ORIGIN = 512;

const AES_GCM_NONCE_BYTES = 12;
const AES_GCM_TAG_BITS = 128;
const MESSAGE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SIGNATURE_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const NONCE_PATTERN = /^[A-Za-z0-9+/]{16}$/;

export type PeerSignalType = 'offer' | 'answer' | 'ice-candidate';

export interface PeerSignalEnvelope {
  readonly protocol: typeof PEER_SIGNAL_ENVELOPE_PROTOCOL;
  readonly version: 1;
  readonly origin: string;
  readonly destination: string;
  readonly negotiationId: string;
  readonly signalType: PeerSignalType;
  readonly expiresAt: string;
  readonly messageId: string;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly signature: string;
}

export type UnsignedPeerSignalEnvelope = Omit<PeerSignalEnvelope, 'signature'>;

export interface PeerSignalIdentity {
  readonly identityObject: IdentityObject;
  readonly signingPrivateKey: string;
  readonly encryptionPrivateKey: string;
}

export interface PeerSignalPublicIdentity {
  readonly identityObject: IdentityObject;
}

export interface CreatePeerSignalEnvelopeOptions {
  readonly now?: number;
  readonly ttlMs?: number;
}

export interface OpenPeerSignalEnvelopeOptions {
  readonly negotiationId: string;
  readonly signalType: PeerSignalType;
  readonly replayGuard: PeerSignalReplayGuard;
  readonly now?: number;
}

export class PeerSignalEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PeerSignalEnvelopeError';
  }
}

export class PeerSignalReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly maxEntries = MAX_PEER_SIGNAL_REPLAY_ENTRIES,
    private readonly maxEntriesPerOrigin = MAX_PEER_SIGNAL_REPLAY_ENTRIES_PER_ORIGIN
  ) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1
      || !Number.isSafeInteger(maxEntriesPerOrigin) || maxEntriesPerOrigin < 1
      || maxEntriesPerOrigin > maxEntries) {
      throw new RangeError('Invalid peer signal replay guard capacity');
    }
  }

  consume(origin: string, messageId: string, expiresAt: number, now: number): void {
    for (const [key, expiry] of this.seen) {
      if (expiry <= now) this.seen.delete(key);
    }

    const key = `${origin}\u0000${messageId}`;
    if (this.seen.has(key)) {
      throw new PeerSignalEnvelopeError('Peer signal message replayed');
    }
    if (this.seen.size >= this.maxEntries) {
      throw new PeerSignalEnvelopeError('Peer signal replay protection is at capacity');
    }
    let originEntries = 0;
    const originPrefix = `${origin}\u0000`;
    for (const existingKey of this.seen.keys()) {
      if (existingKey.startsWith(originPrefix)) originEntries += 1;
    }
    if (originEntries >= this.maxEntriesPerOrigin) {
      throw new PeerSignalEnvelopeError('Peer signal replay protection is at capacity for origin');
    }
    this.seen.set(key, expiresAt);
  }

  get size(): number {
    return this.seen.size;
  }
}

export async function createPeerSignalEnvelope(
  sender: PeerSignalIdentity,
  recipient: PeerSignalPublicIdentity,
  negotiationId: string,
  signalType: PeerSignalType,
  payload: Record<string, unknown>,
  options: CreatePeerSignalEnvelopeOptions = {}
): Promise<PeerSignalEnvelope> {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_PEER_SIGNAL_TTL_MS;
  if (!Number.isFinite(now)) throw new PeerSignalEnvelopeError('Invalid peer signal clock');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_PEER_SIGNAL_TTL_MS) {
    throw new PeerSignalEnvelopeError('Invalid peer signal expiry interval');
  }

  const senderIdentity = await validatePublicIdentity(sender.identityObject);
  const recipientIdentity = await validatePublicIdentity(recipient.identityObject);
  await validateLocalEncryptionKeyPair(sender.encryptionPrivateKey, senderIdentity.encryptionPublicKey);
  const message: PeerSignalMessage = {
    type: signalType,
    from: senderIdentity.fingerprint,
    to: recipientIdentity.fingerprint,
    payload
  };
  validateSignalMessage(message, negotiationId);

  const canonicalPayload = canonicalizePeerSignalJson(payload);
  if (utf8Length(canonicalPayload) > MAX_PEER_SIGNAL_PAYLOAD_BYTES) {
    throw new PeerSignalEnvelopeError('Peer signal payload exceeds size limit');
  }

  const expiresAt = new Date(now + ttlMs);
  if (!Number.isFinite(expiresAt.getTime())) {
    throw new PeerSignalEnvelopeError('Invalid peer signal expiry');
  }
  const unsigned: UnsignedPeerSignalEnvelope = {
    protocol: PEER_SIGNAL_ENVELOPE_PROTOCOL,
    version: 1,
    origin: senderIdentity.fingerprint,
    destination: recipientIdentity.fingerprint,
    negotiationId,
    signalType,
    expiresAt: expiresAt.toISOString(),
    messageId: createMessageId(),
    nonce: '',
    ciphertext: ''
  };

  const encryptionKey = await derivePeerSignalKey(
    sender.encryptionPrivateKey,
    recipientIdentity.encryptionPublicKey,
    senderIdentity.fingerprint,
    recipientIdentity.fingerprint,
    negotiationId
  );
  const nonce = crypto.getRandomValues(new Uint8Array(AES_GCM_NONCE_BYTES));
  const encrypted = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(nonce),
      additionalData: toArrayBuffer(new TextEncoder().encode(canonicalizePeerSignalAssociatedData(unsigned))),
      tagLength: AES_GCM_TAG_BITS
    },
    encryptionKey,
    toArrayBuffer(new TextEncoder().encode(canonicalPayload))
  );
  const unsignedEnvelope: UnsignedPeerSignalEnvelope = {
    ...unsigned,
    nonce: encodeBase64(nonce),
    ciphertext: encodeBase64(new Uint8Array(encrypted))
  };
  const canonicalEnvelope = canonicalizePeerSignalEnvelope(unsignedEnvelope);
  if (utf8Length(canonicalEnvelope) > MAX_PEER_SIGNAL_ENVELOPE_BYTES) {
    throw new PeerSignalEnvelopeError('Peer signal envelope exceeds size limit');
  }
  const signature = await signString(sender.signingPrivateKey, canonicalEnvelope);
  if (!(await verifySignedString(senderIdentity.publicKey, canonicalEnvelope, signature))) {
    throw new PeerSignalEnvelopeError('Local peer signal signing key does not match identity');
  }
  const envelope = { ...unsignedEnvelope, signature };
  if (utf8Length(canonicalizePeerSignalJson(envelope)) > MAX_PEER_SIGNAL_ENVELOPE_BYTES) {
    throw new PeerSignalEnvelopeError('Peer signal envelope exceeds size limit');
  }
  return envelope;
}

export async function openPeerSignalEnvelope(
  envelopeValue: unknown,
  recipient: PeerSignalIdentity,
  expectedSender: PeerSignalPublicIdentity,
  options: OpenPeerSignalEnvelopeOptions
): Promise<PeerSignalMessage> {
  const envelope = validateEnvelopeShape(envelopeValue);
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) throw new PeerSignalEnvelopeError('Invalid peer signal clock');

  const recipientIdentity = await validatePublicIdentity(recipient.identityObject);
  const senderIdentity = await validatePublicIdentity(expectedSender.identityObject);
  await validateLocalEncryptionKeyPair(recipient.encryptionPrivateKey, recipientIdentity.encryptionPublicKey);
  if (envelope.origin !== senderIdentity.fingerprint) {
    throw new PeerSignalEnvelopeError('Peer signal sender does not match expected identity');
  }
  if (envelope.destination !== recipientIdentity.fingerprint) {
    throw new PeerSignalEnvelopeError('Peer signal is addressed to another identity');
  }
  if (envelope.negotiationId !== options.negotiationId) {
    throw new PeerSignalEnvelopeError('Peer signal negotiation ID mismatch');
  }
  if (envelope.signalType !== options.signalType) {
    throw new PeerSignalEnvelopeError('Peer signal type mismatch');
  }

  const expiresAt = Date.parse(envelope.expiresAt);
  if (!Number.isFinite(expiresAt) || new Date(expiresAt).toISOString() !== envelope.expiresAt
    || expiresAt <= now || expiresAt - now > MAX_PEER_SIGNAL_TTL_MS) {
    throw new PeerSignalEnvelopeError('Peer signal envelope is expired or has invalid expiry');
  }

  const { signature, ...unsignedEnvelope } = envelope;
  let signatureValid = false;
  try {
    signatureValid = await verifySignedString(
      senderIdentity.publicKey,
      canonicalizePeerSignalEnvelope(unsignedEnvelope),
      signature
    );
  } catch {
    throw new PeerSignalEnvelopeError('Peer signal signature is invalid');
  }
  if (!signatureValid) throw new PeerSignalEnvelopeError('Peer signal signature is invalid');

  const encryptionKey = await derivePeerSignalKey(
    recipient.encryptionPrivateKey,
    senderIdentity.encryptionPublicKey,
    recipientIdentity.fingerprint,
    senderIdentity.fingerprint,
    envelope.negotiationId
  );
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(decodeBase64(envelope.nonce)),
        additionalData: toArrayBuffer(new TextEncoder().encode(canonicalizePeerSignalAssociatedData(unsignedEnvelope))),
        tagLength: AES_GCM_TAG_BITS
      },
      encryptionKey,
      toArrayBuffer(decodeBase64(envelope.ciphertext))
    );
  } catch {
    throw new PeerSignalEnvelopeError('Peer signal authentication failed');
  }
  if (plaintext.byteLength > MAX_PEER_SIGNAL_PAYLOAD_BYTES) {
    throw new PeerSignalEnvelopeError('Peer signal payload exceeds size limit');
  }

  let payload: unknown;
  let plaintextText: string;
  try {
    plaintextText = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
  } catch {
    throw new PeerSignalEnvelopeError('Peer signal payload is malformed');
  }
  try {
    payload = JSON.parse(plaintextText);
  } catch {
    throw new PeerSignalEnvelopeError('Peer signal payload is malformed');
  }
  if (!isPlainRecord(payload) || canonicalizePeerSignalJson(payload) !== plaintextText) {
    throw new PeerSignalEnvelopeError('Peer signal payload is not canonical');
  }
  const message: PeerSignalMessage = {
    type: envelope.signalType,
    from: envelope.origin,
    to: envelope.destination,
    payload
  };
  validateSignalMessage(message, envelope.negotiationId);

  options.replayGuard.consume(envelope.origin, envelope.messageId, expiresAt, now);
  return message;
}

export function canonicalizePeerSignalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new PeerSignalEnvelopeError('Peer signal JSON contains a non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizePeerSignalJson).join(',')}]`;
  }
  if (isPlainRecord(value)) {
    const fields = Object.keys(value).sort(compareKeys).map((key) => {
      const fieldValue = value[key];
      if (fieldValue === undefined) throw new PeerSignalEnvelopeError('Peer signal JSON contains an undefined value');
      return `${JSON.stringify(key)}:${canonicalizePeerSignalJson(fieldValue)}`;
    });
    return `{${fields.join(',')}}`;
  }
  throw new PeerSignalEnvelopeError('Peer signal payload is not JSON data');
}

export function canonicalizePeerSignalAssociatedData(
  envelope: Pick<UnsignedPeerSignalEnvelope,
    'protocol' | 'version' | 'origin' | 'destination' | 'negotiationId' | 'signalType' | 'expiresAt' | 'messageId'>
): string {
  return canonicalizePeerSignalJson({
    protocol: envelope.protocol,
    version: envelope.version,
    origin: envelope.origin,
    destination: envelope.destination,
    negotiationId: envelope.negotiationId,
    signalType: envelope.signalType,
    expiresAt: envelope.expiresAt,
    messageId: envelope.messageId
  });
}

export function canonicalizePeerSignalEnvelope(envelope: UnsignedPeerSignalEnvelope): string {
  return canonicalizePeerSignalJson({
    protocol: envelope.protocol,
    version: envelope.version,
    origin: envelope.origin,
    destination: envelope.destination,
    negotiationId: envelope.negotiationId,
    signalType: envelope.signalType,
    expiresAt: envelope.expiresAt,
    messageId: envelope.messageId,
    nonce: envelope.nonce,
    ciphertext: envelope.ciphertext
  });
}

export function createPeerSignalKdfInfo(
  firstFingerprint: string,
  secondFingerprint: string,
  negotiationId: string
): ArrayBuffer {
  return toArrayBuffer(new TextEncoder().encode(canonicalizePeerSignalJson({
    domain: PEER_SIGNAL_KDF_DOMAIN,
    version: 1,
    fingerprints: [firstFingerprint, secondFingerprint].sort(compareKeys),
    negotiationId
  })));
}

function validateEnvelopeShape(value: unknown): PeerSignalEnvelope {
  if (!isPlainRecord(value)) throw new PeerSignalEnvelopeError('Malformed peer signal envelope');
  const expectedKeys = [
    'protocol', 'version', 'origin', 'destination', 'negotiationId', 'signalType',
    'expiresAt', 'messageId', 'nonce', 'ciphertext', 'signature'
  ];
  const keys = Object.keys(value);
  if (keys.length !== expectedKeys.length || keys.some((key) => !expectedKeys.includes(key))) {
    throw new PeerSignalEnvelopeError('Malformed peer signal envelope');
  }
  const candidate = value as Partial<PeerSignalEnvelope>;
  if (candidate.protocol !== PEER_SIGNAL_ENVELOPE_PROTOCOL
    || candidate.version !== 1
    || !isPeerFingerprint(candidate.origin)
    || !isPeerFingerprint(candidate.destination)
    || typeof candidate.negotiationId !== 'string'
    || typeof candidate.signalType !== 'string'
    || !isPeerSignalType(candidate.signalType)
    || typeof candidate.expiresAt !== 'string'
    || candidate.expiresAt.length > 32
    || typeof candidate.messageId !== 'string'
    || !MESSAGE_ID_PATTERN.test(candidate.messageId)
    || typeof candidate.nonce !== 'string'
    || !NONCE_PATTERN.test(candidate.nonce)
    || typeof candidate.ciphertext !== 'string'
    || typeof candidate.signature !== 'string'
    || candidate.signature.length !== 88
    || !SIGNATURE_PATTERN.test(candidate.signature)
    || candidate.negotiationId.length > 128) {
    throw new PeerSignalEnvelopeError('Malformed peer signal envelope');
  }
  if (candidate.ciphertext.length > MAX_PEER_SIGNAL_ENVELOPE_BYTES) {
    throw new PeerSignalEnvelopeError('Peer signal ciphertext is oversized');
  }
  if (!isBase64(candidate.nonce) || decodeBase64(candidate.nonce).byteLength !== AES_GCM_NONCE_BYTES) {
    throw new PeerSignalEnvelopeError('Peer signal nonce is malformed');
  }
  if (!isBase64(candidate.ciphertext)
    || decodeBase64(candidate.ciphertext).byteLength < AES_GCM_TAG_BITS / 8) {
    throw new PeerSignalEnvelopeError('Peer signal ciphertext is malformed or oversized');
  }
  if (!isBase64(candidate.signature) || decodeBase64(candidate.signature).byteLength !== 64) {
    throw new PeerSignalEnvelopeError('Peer signal signature is malformed');
  }

  const envelope = candidate as PeerSignalEnvelope;
  if (utf8Length(canonicalizePeerSignalJson(envelope)) > MAX_PEER_SIGNAL_ENVELOPE_BYTES) {
    throw new PeerSignalEnvelopeError('Peer signal envelope exceeds size limit');
  }
  return envelope;
}

export function isPeerSignalEnvelope(value: unknown): value is PeerSignalEnvelope {
  try {
    validateEnvelopeShape(value);
    return true;
  } catch {
    return false;
  }
}

async function validatePublicIdentity(identityObject: IdentityObject): Promise<{
  fingerprint: string;
  publicKey: string;
  encryptionPublicKey: string;
  encryptionKeyBinding: EncryptionKeyBinding;
}> {
  if (isObjectExpired(identityObject) || !(await validateIdentityObject(identityObject))) {
    throw new PeerSignalEnvelopeError('Peer signal identity object is invalid');
  }
  const publicKey = identityObject.author;
  const fingerprint = await deriveFingerprint(publicKey);
  const encryptionPublicKey = identityObject.payload.encryption_public_key;
  const encryptionKeyBinding = identityObject.payload.encryption_key_binding;
  if (!isPeerFingerprint(fingerprint)
    || encryptionKeyBinding.signing_public_key !== publicKey
    || encryptionKeyBinding.encryption_public_key !== encryptionPublicKey
    || !(await verifyEncryptionKeyBinding(encryptionKeyBinding))) {
    throw new PeerSignalEnvelopeError('Peer signal identity key binding is invalid');
  }
  return { fingerprint, publicKey, encryptionPublicKey, encryptionKeyBinding };
}

async function validateLocalEncryptionKeyPair(
  privateKeyBase64: string,
  expectedPublicKeyBase64: string
): Promise<void> {
  const privateKey = await importEncryptionPrivateKey(privateKeyBase64);
  const publicKey = await importEncryptionPublicKey(expectedPublicKeyBase64);
  const [privateJwk, publicJwk] = await Promise.all([
    crypto.subtle.exportKey('jwk', privateKey),
    crypto.subtle.exportKey('jwk', publicKey)
  ]);
  if (!privateJwk.x || !privateJwk.y || privateJwk.x !== publicJwk.x || privateJwk.y !== publicJwk.y) {
    throw new PeerSignalEnvelopeError('Local peer signal encryption key does not match identity');
  }
}

async function derivePeerSignalKey(
  privateKeyBase64: string,
  peerPublicKeyBase64: string,
  firstFingerprint: string,
  secondFingerprint: string,
  negotiationId: string
): Promise<CryptoKey> {
  const localPrivateKey = await importEncryptionPrivateKey(privateKeyBase64);
  const peerPublicKey = await importEncryptionPublicKey(peerPublicKeyBase64);
  const sharedSecret = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    localPrivateKey,
    256
  );
  try {
    const hkdfKey = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);
    return await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(new TextEncoder().encode(PEER_SIGNAL_KDF_DOMAIN)),
        info: createPeerSignalKdfInfo(firstFingerprint, secondFingerprint, negotiationId)
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  } finally {
    new Uint8Array(sharedSecret).fill(0);
  }
}

function validateSignalMessage(message: PeerSignalMessage, negotiationId: string): void {
  if (!isPeerSignalType(message.type)
    || typeof negotiationId !== 'string'
    || negotiationId.trim().length === 0
    || negotiationId.length > 128
    || !isPeerFingerprint(message.from)
    || !isPeerFingerprint(message.to)
    || !isPlainRecord(message.payload)) {
    throw new PeerSignalEnvelopeError('Invalid peer signal metadata');
  }
  const payload = message.payload;
  if (payload.negotiationId !== negotiationId) {
    throw new PeerSignalEnvelopeError('Peer signal negotiation ID mismatch');
  }
  if (message.type === 'offer' || message.type === 'answer') {
    if (typeof payload.sdp === 'string'
      && payload.sdp.length > MAX_PEER_SIGNAL_PAYLOAD_BYTES) {
      throw new PeerSignalEnvelopeError('Peer signal payload exceeds size limit');
    }
    if (Object.keys(payload).some((key) => !['type', 'sdp', 'negotiationId'].includes(key))
      || payload.type !== message.type
      || typeof payload.sdp !== 'string'
      || payload.sdp.length === 0
    ) {
      throw new PeerSignalEnvelopeError('Invalid SDP peer signal payload');
    }
    return;
  }

  if (Object.keys(payload).some((key) => !['candidate', 'negotiationId'].includes(key))
    || !(payload.candidate === null || isValidIceCandidate(payload.candidate))) {
    throw new PeerSignalEnvelopeError('Invalid ICE peer signal payload');
  }
}

function isValidIceCandidate(value: unknown): boolean {
  if (!isPlainRecord(value)
    || Object.keys(value).some((key) => !['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'].includes(key))
    || typeof value.candidate !== 'string'
    || value.candidate.length > 2_048) return false;
  return (value.sdpMid === undefined || value.sdpMid === null || typeof value.sdpMid === 'string')
    && (value.sdpMLineIndex === undefined
      || value.sdpMLineIndex === null
      || (typeof value.sdpMLineIndex === 'number'
        && Number.isSafeInteger(value.sdpMLineIndex)
        && value.sdpMLineIndex >= 0))
    && (value.usernameFragment === undefined
      || value.usernameFragment === null
      || typeof value.usernameFragment === 'string');
}

function isPeerSignalType(value: unknown): value is PeerSignalType {
  return value === 'offer' || value === 'answer' || value === 'ice-candidate';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function createMessageId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function isBase64(value: string): boolean {
  if (!SIGNATURE_PATTERN.test(value)) return false;
  try {
    return encodeBase64(decodeBase64(value)) === value;
  } catch {
    return false;
  }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
