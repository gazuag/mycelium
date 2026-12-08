import { verifySignedString } from '../crypto/identity';
import { TransportBindingError } from '../crypto/transport-binding';
import { advanceBootstrapReleaseManifestHead } from '../storage/bootstrap-release-trust';

export const BOOTSTRAP_RELEASE_MANIFEST_DOMAIN = 'mycelium.bootstrap-release-key-manifest';
export const BOOTSTRAP_RELEASE_MANIFEST_VERSION = 1;
export const BOOTSTRAP_RELEASE_MANIFEST_MAX_KEYS = 8;
export const BOOTSTRAP_RELEASE_MANIFEST_MAX_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
export const BOOTSTRAP_RELEASE_KEY_MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

// SHA-256: f107c3b1361df648d47549f866e40d8f2541344b6b061c35e1eb2f9af145cc6d
// This is the offline P-256 root public key. Its private key must never enter the app.
export const PINNED_BOOTSTRAP_ROOT_PUBLIC_KEY_BASE64_SPKI =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaPiBREc8wMoLkj7SqkBnrZY42Tug5vPPH7x+q4UzZ2301XhbCxJMQL7ZW4H1w7bfGAQNBExP6N75biarRElV3w==';
export const PINNED_BOOTSTRAP_ROOT_SHA256 =
  'f107c3b1361df648d47549f866e40d8f2541344b6b061c35e1eb2f9af145cc6d';

export interface BootstrapReleaseKeyEntry {
  key_id: string;
  public_key_spki: string;
  not_before: string;
  expires_at: string;
}

export interface BootstrapReleaseKeyManifest {
  domain: typeof BOOTSTRAP_RELEASE_MANIFEST_DOMAIN;
  schema_version: typeof BOOTSTRAP_RELEASE_MANIFEST_VERSION;
  network_namespace: string;
  sequence: number;
  issued_at: string;
  expires_at: string;
  keys: BootstrapReleaseKeyEntry[];
  signature: string;
}

export interface VerifiedBootstrapReleaseKeys {
  sequence: number;
  keys: string[];
  payloadDigest: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(code: string, message: string): never {
  throw new TransportBindingError(code, message);
}

function exactKeys(value: unknown, fields: readonly string[], code: string): asserts value is Record<string, unknown> {
  if (!isObject(value) || Object.keys(value).sort().join('\0') !== [...fields].sort().join('\0')) {
    fail(code, 'Unexpected or missing object fields');
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('INVALID_RELEASE_KEY_MANIFEST', 'Only safe integer numbers are supported');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return fail('INVALID_RELEASE_KEY_MANIFEST', 'Manifest contains unsupported JSON values');
}

function decodeBase64(value: unknown): Uint8Array {
  if (typeof value !== 'string' || value.length > 1024
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    fail('INVALID_RELEASE_KEY_MANIFEST', 'Invalid Base64 value');
  }
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    fail('INVALID_RELEASE_KEY_MANIFEST', 'Invalid Base64 value');
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  let canonical = '';
  for (const byte of bytes) canonical += String.fromCharCode(byte);
  if (btoa(canonical) !== value) fail('INVALID_RELEASE_KEY_MANIFEST', 'Non-canonical Base64 value');
  return bytes;
}

function parseTimestamp(value: unknown, field: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    fail('INVALID_RELEASE_KEY_MANIFEST', `${field} must use YYYY-MM-DDTHH:mm:ssZ`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, 19) + 'Z' !== value) {
    fail('INVALID_RELEASE_KEY_MANIFEST', `${field} is not valid UTC`);
  }
  return milliseconds;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function payloadBytes(payload: Omit<BootstrapReleaseKeyManifest, 'signature'>): Uint8Array {
  return new TextEncoder().encode(
    `${BOOTSTRAP_RELEASE_MANIFEST_DOMAIN}.v1\n${canonicalJson(payload)}`
  );
}

export function canonicalBootstrapReleaseKeyManifestPayloadBytes(
  payload: Omit<BootstrapReleaseKeyManifest, 'signature'>
): Uint8Array {
  return payloadBytes(payload);
}

export async function verifyBootstrapReleaseKeyManifest(
  value: unknown,
  options: {
    namespace: string;
    rootPublicKeyBase64Spki?: string;
    minimumSequence?: number;
    now?: Date | number | string;
  }
): Promise<VerifiedBootstrapReleaseKeys> {
  const code = 'INVALID_RELEASE_KEY_MANIFEST';
  exactKeys(value, [
    'domain', 'schema_version', 'network_namespace', 'sequence',
    'issued_at', 'expires_at', 'keys', 'signature'
  ], code);
  const manifest = value as unknown as BootstrapReleaseKeyManifest;
  if (manifest.domain !== BOOTSTRAP_RELEASE_MANIFEST_DOMAIN
    || manifest.schema_version !== BOOTSTRAP_RELEASE_MANIFEST_VERSION) {
    fail(code, 'Unsupported release-key manifest domain or schema');
  }
  if (typeof manifest.network_namespace !== 'string' || manifest.network_namespace.length < 1
    || manifest.network_namespace.length > 256 || manifest.network_namespace !== options.namespace) {
    fail('WRONG_RELEASE_KEY_NAMESPACE', 'Release-key manifest namespace does not match');
  }
  if (!Number.isSafeInteger(manifest.sequence) || manifest.sequence < 0) {
    fail(code, 'Invalid release-key manifest sequence');
  }
  if (options.minimumSequence !== undefined
    && (!Number.isSafeInteger(options.minimumSequence) || options.minimumSequence < 0)) {
    fail('INVALID_CONFIG', 'Minimum release-key manifest sequence is invalid');
  }
  if (options.minimumSequence !== undefined && manifest.sequence < options.minimumSequence) {
    fail('RELEASE_KEY_MANIFEST_TOO_OLD', 'Release-key manifest is below the configured minimum sequence');
  }

  const issued = parseTimestamp(manifest.issued_at, 'issued_at');
  const expires = parseTimestamp(manifest.expires_at, 'expires_at');
  const now = options.now instanceof Date ? options.now.getTime()
    : typeof options.now === 'number' ? options.now
      : typeof options.now === 'string' ? parseTimestamp(options.now, 'now') : Date.now();
  if (!Number.isFinite(now) || expires <= issued || issued > now || expires <= now
    || expires - issued > BOOTSTRAP_RELEASE_MANIFEST_MAX_LIFETIME_MS) {
    fail(code, 'Release-key manifest is expired or has an invalid lifetime');
  }
  if (!Array.isArray(manifest.keys) || manifest.keys.length < 1
    || manifest.keys.length > BOOTSTRAP_RELEASE_MANIFEST_MAX_KEYS) {
    fail(code, 'Release-key manifest has an invalid key count');
  }

  const rootPublicKey = options.rootPublicKeyBase64Spki ?? PINNED_BOOTSTRAP_ROOT_PUBLIC_KEY_BASE64_SPKI;
  const rootBytes = decodeBase64(rootPublicKey);
  if (rootPublicKey === PINNED_BOOTSTRAP_ROOT_PUBLIC_KEY_BASE64_SPKI) {
    const rootFingerprint = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', toArrayBuffer(rootBytes))));
    if (rootFingerprint !== PINNED_BOOTSTRAP_ROOT_SHA256) {
      fail('ROOT_KEY_FINGERPRINT_MISMATCH', 'Pinned bootstrap root key fingerprint does not match');
    }
  }

  const entries: BootstrapReleaseKeyEntry[] = [];
  const seenIds = new Set<string>();
  const activeKeys: string[] = [];
  for (const entryValue of manifest.keys) {
    exactKeys(entryValue, ['key_id', 'public_key_spki', 'not_before', 'expires_at'], code);
    const entry = entryValue as unknown as BootstrapReleaseKeyEntry;
    if (typeof entry.key_id !== 'string' || !/^[0-9a-f]{64}$/.test(entry.key_id)) {
      fail(code, 'Release key ID must be a lowercase SHA-256 fingerprint');
    }
    if (seenIds.has(entry.key_id)) fail(code, 'Duplicate release key ID');
    seenIds.add(entry.key_id);
    const publicKeyBytes = decodeBase64(entry.public_key_spki);
    const keyId = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', toArrayBuffer(publicKeyBytes))));
    if (keyId !== entry.key_id) fail(code, 'Release key ID does not match its SPKI public key');
    const notBefore = parseTimestamp(entry.not_before, 'key.not_before');
    const keyExpires = parseTimestamp(entry.expires_at, 'key.expires_at');
    if (notBefore < issued || keyExpires > expires || keyExpires <= notBefore
      || keyExpires - notBefore > BOOTSTRAP_RELEASE_KEY_MAX_LIFETIME_MS) {
      fail(code, 'Release key has an invalid validity period');
    }
    try {
      await crypto.subtle.importKey(
        'spki',
        toArrayBuffer(publicKeyBytes),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
      );
    } catch {
      fail(code, 'Release key is not a valid P-256 SPKI public key');
    }
    entries.push(entry);
    if (notBefore <= now && now < keyExpires) activeKeys.push(entry.public_key_spki);
  }

  if (typeof manifest.signature !== 'string' || manifest.signature.length > 128) {
    fail(code, 'Root signature is missing or oversized');
  }
  const signature = decodeBase64(manifest.signature);
  if (signature.length !== 64) fail(code, 'Root signature must be 64-byte IEEE-P1363');
  const payload: Omit<BootstrapReleaseKeyManifest, 'signature'> = {
    domain: manifest.domain,
    schema_version: manifest.schema_version,
    network_namespace: manifest.network_namespace,
    sequence: manifest.sequence,
    issued_at: manifest.issued_at,
    expires_at: manifest.expires_at,
    keys: entries
  };
  const signingBytes = new TextDecoder().decode(payloadBytes(payload));
  let valid = false;
  try {
    valid = await verifySignedString(rootPublicKey, signingBytes, manifest.signature);
  } catch {
    valid = false;
  }
  if (!valid) fail('INVALID_RELEASE_KEY_MANIFEST_SIGNATURE', 'Offline root signature verification failed');
  if (activeKeys.length === 0) fail('NO_ACTIVE_RELEASE_KEYS', 'Manifest contains no currently active release key');

  const payloadDigest = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', toArrayBuffer(payloadBytes(payload)))));
  try {
    await advanceBootstrapReleaseManifestHead({
      namespace: options.namespace,
      sequence: manifest.sequence,
      payloadDigest
    });
  } catch (error) {
    fail('RELEASE_KEY_MANIFEST_ROLLBACK', error instanceof Error
      ? error.message : 'Could not persist release-key manifest sequence');
  }

  return { sequence: manifest.sequence, keys: activeKeys, payloadDigest };
}
