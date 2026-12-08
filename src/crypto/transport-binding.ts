import { signString, signStringWithKey } from './identity';
import {
  TransportAddressPolicyError,
  validateTransportAddress,
  type TransportAddressPolicy
} from './transport-address-policy';

export const TRANSPORT_BINDING_DOMAIN = 'mycelium.transport-binding';
export const TRANSPORT_BINDING_VERSION = 1;
export const TRANSPORT_BINDING_SIGNING_PREFIX = 'mycelium.transport-binding.v1\n';
export const MAX_TRANSPORT_BINDING_LIFETIME_SECONDS = 24 * 60 * 60;

export interface TransportAddressLease {
  type: 'multiaddr';
  address: string;
  expires_at: string;
}

export interface TransportBinding {
  domain: typeof TRANSPORT_BINDING_DOMAIN;
  schema_version: typeof TRANSPORT_BINDING_VERSION;
  network_namespace: string;
  mycelium_public_key: string;
  mycelium_fingerprint: string;
  peer_id: string;
  transport_key_type: string;
  revision: number;
  issued_at: string;
  expires_at: string;
  revoked: boolean;
  address_leases: TransportAddressLease[];
}

export interface SignedTransportBinding {
  binding: TransportBinding;
  signature: string;
}

export class TransportBindingError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'TransportBindingError';
  }
}

function fail(code: string, message: string): never {
  throw new TransportBindingError(code, message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: unknown, fields: readonly string[], code: string): asserts value is Record<string, unknown> {
  if (!isObject(value) || Object.keys(value).sort().join('\0') !== [...fields].sort().join('\0')) {
    fail(code, 'Unexpected or missing object fields');
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('INVALID_RECORD', 'Only safe integer numbers are supported');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return fail('INVALID_RECORD', 'Binding contains unsupported JSON values');
}

export function canonicalTransportBindingBytes(binding: TransportBinding): Uint8Array {
  return new TextEncoder().encode(`${TRANSPORT_BINDING_SIGNING_PREFIX}${canonicalJson(binding)}`);
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function decodeBase64(value: unknown, code: string): Uint8Array {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return fail(code, 'Invalid base64 value');
  }
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return fail(code, 'Invalid base64 value');
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (encodeBase64(bytes) !== value) return fail(code, 'Non-canonical base64 value');
  return bytes;
}

export async function transportBindingFingerprint(publicKeyBase64: string): Promise<string> {
  if (typeof publicKeyBase64 !== 'string') return fail('INVALID_KEY', 'Mycelium public key must be base64');
  const compact = publicKeyBase64.replace(/\s/g, '');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(compact)));
  return [...digest.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join(':');
}

function parseTimestamp(value: unknown, field: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    return fail('INVALID_TIMESTAMP', `${field} must use YYYY-MM-DDTHH:mm:ssZ`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, 19) + 'Z' !== value) {
    return fail('INVALID_TIMESTAMP', `${field} is not valid UTC`);
  }
  return milliseconds;
}

function currentTime(now?: Date | number | string): number {
  if (now === undefined) return Date.now();
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string') return parseTimestamp(now, 'now');
  return fail('INVALID_TIMESTAMP', 'now must be a Date, epoch milliseconds, or UTC timestamp');
}

async function validateBinding(
  value: unknown,
  expectedNamespace: string,
  now?: Date | number | string,
  addressPolicy: TransportAddressPolicy = 'any'
): Promise<CryptoKey> {
  const fields = [
    'domain', 'schema_version', 'network_namespace', 'mycelium_public_key',
    'mycelium_fingerprint', 'peer_id', 'transport_key_type', 'revision',
    'issued_at', 'expires_at', 'revoked', 'address_leases'
  ];
  exactKeys(value, fields, 'INVALID_BINDING');
  const binding = value;
  if (binding.domain !== TRANSPORT_BINDING_DOMAIN || binding.schema_version !== TRANSPORT_BINDING_VERSION) {
    return fail('WRONG_VERSION', 'Unsupported binding domain or schema version');
  }
  if (typeof expectedNamespace !== 'string' || binding.network_namespace !== expectedNamespace) {
    return fail('WRONG_NAMESPACE', 'Binding namespace does not match');
  }
  if (typeof binding.network_namespace !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(binding.network_namespace)) {
    return fail('INVALID_NAMESPACE', 'Invalid binding namespace');
  }
  if (typeof binding.peer_id !== 'string' || !/^[A-Za-z0-9]{1,128}$/.test(binding.peer_id)) {
    return fail('INVALID_PEER_ID', 'Invalid Peer ID');
  }
  if (typeof binding.transport_key_type !== 'string' || !/^libp2p-[a-z0-9-]+$/.test(binding.transport_key_type)) {
    return fail('INVALID_BINDING', 'Invalid transport key type');
  }
  if (!Number.isSafeInteger(binding.revision) || (binding.revision as number) < 0 || typeof binding.revoked !== 'boolean') {
    return fail('INVALID_BINDING', 'Invalid revision or revocation state');
  }
  const issued = parseTimestamp(binding.issued_at, 'issued_at');
  const expires = parseTimestamp(binding.expires_at, 'expires_at');
  const current = currentTime(now);
  if (expires <= issued || (expires - issued) / 1000 > MAX_TRANSPORT_BINDING_LIFETIME_SECONDS || issued > current || expires <= current) {
    return fail('EXPIRED_OR_INVALID_LIFETIME', 'Binding is expired or has an invalid lifetime');
  }
  const leases = binding.address_leases;
  if (!Array.isArray(leases) || leases.length > 8 || (binding.revoked ? leases.length !== 0 : leases.length === 0)) {
    return fail('INVALID_ADDRESS_LEASE', 'Invalid address lease count for binding state');
  }
  for (const leaseValue of leases) {
    exactKeys(leaseValue, ['type', 'address', 'expires_at'], 'INVALID_ADDRESS_LEASE');
    const lease = leaseValue;
    if (lease.type !== 'multiaddr' || typeof lease.address !== 'string') {
      return fail('INVALID_ADDRESS_LEASE', 'Invalid address lease');
    }
    try {
      validateTransportAddress(lease.address, binding.peer_id, addressPolicy);
    } catch (error) {
      if (error instanceof TransportAddressPolicyError) return fail(error.code, error.message);
      throw error;
    }
    const leaseExpires = parseTimestamp(lease.expires_at, 'address lease expires_at');
    if (leaseExpires <= current || leaseExpires <= issued || leaseExpires > expires) {
      return fail('EXPIRED_ADDRESS_LEASE', 'Address lease is expired or out of bounds');
    }
  }
  if (typeof binding.mycelium_public_key !== 'string') return fail('INVALID_KEY', 'Mycelium public key is missing');
  const keyBytes = decodeBase64(binding.mycelium_public_key.replace(/\s/g, ''), 'INVALID_KEY');
  if (binding.mycelium_fingerprint !== await transportBindingFingerprint(binding.mycelium_public_key)) {
    return fail('FINGERPRINT_MISMATCH', 'Fingerprint does not match public key');
  }
  try {
    return await crypto.subtle.importKey('spki', toArrayBuffer(keyBytes), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  } catch {
    return fail('INVALID_KEY', 'Mycelium key must be a valid P-256 SPKI public key');
  }
}

export async function signTransportBinding(
  binding: TransportBinding,
  privateKey: string | CryptoKey
): Promise<SignedTransportBinding> {
  const publicKey = await validateBinding(binding, binding.network_namespace, binding.issued_at);
  let signature: Uint8Array;
  try {
    const signingBytes = canonicalTransportBindingBytes(binding);
    const signingData = new TextDecoder().decode(signingBytes);
    const signatureBase64 = typeof privateKey === 'string'
      ? await signString(privateKey, signingData)
      : await signStringWithKey(privateKey, signingData);
    signature = decodeBase64(signatureBase64, 'INVALID_SIGNATURE');
  } catch {
    return fail('INVALID_KEY', 'Could not sign binding with the supplied P-256 key');
  }
  if (signature.length !== 64 || !await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, publicKey, toArrayBuffer(signature), toArrayBuffer(canonicalTransportBindingBytes(binding))
  )) {
    return fail('KEY_MISMATCH', 'Signing key does not match the Mycelium SPKI public key');
  }
  return { binding, signature: encodeBase64(signature) };
}

export async function verifyTransportBinding(
  value: unknown,
  options: {
    namespace: string;
    highestSeenRevision: number;
    now?: Date | number | string;
    addressPolicy?: TransportAddressPolicy;
  }
): Promise<SignedTransportBinding> {
  exactKeys(value, ['binding', 'signature'], 'INVALID_RECORD');
  if (!Number.isSafeInteger(options.highestSeenRevision) || options.highestSeenRevision < -1) {
    return fail('INVALID_REVISION', 'highestSeenRevision must be -1 or a safe integer');
  }
  const publicKey = await validateBinding(value.binding, options.namespace, options.now, options.addressPolicy ?? 'any');
  const binding = value.binding as TransportBinding;
  if (binding.revision <= options.highestSeenRevision) return fail('STALE_REVISION', 'Binding revision is not newer than the stored revision');
  const signature = decodeBase64(value.signature, 'INVALID_SIGNATURE');
  if (signature.length !== 64) return fail('INVALID_SIGNATURE', 'Signature must be 64-byte IEEE-P1363');
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, publicKey, toArrayBuffer(signature), toArrayBuffer(canonicalTransportBindingBytes(binding))
    );
  } catch {
    return fail('INVALID_SIGNATURE', 'Malformed ECDSA signature');
  }
  if (!valid) return fail('INVALID_SIGNATURE', 'Binding signature verification failed');
  return {
    binding: value.binding as TransportBinding,
    signature: value.signature as string
  };
}
