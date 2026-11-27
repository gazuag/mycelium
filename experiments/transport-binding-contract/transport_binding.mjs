export const DOMAIN = "mycelium.transport-binding";
export const SCHEMA_VERSION = 1;
export const SIGNING_PREFIX = "mycelium.transport-binding.v1\n";
export const MAX_BINDING_LIFETIME_SECONDS = 24 * 60 * 60;

export class BindingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BindingError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new BindingError(code, message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value, expected, code) {
  if (!isObject(value) || Object.keys(value).sort().join("\0") !== [...expected].sort().join("\0")) {
    fail(code, "Unexpected or missing object fields");
  }
}

function canonicalJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("INVALID_BINDING", "Only safe integer numbers are supported");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  fail("INVALID_BINDING", "Binding contains an unsupported JSON value");
}

export function canonicalBindingBytes(binding) {
  return new TextEncoder().encode(`${SIGNING_PREFIX}${canonicalJson(binding)}`);
}

function encodeBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(value, code = "INVALID_BINDING") {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    fail(code, "Invalid base64 value");
  }
  let binary;
  try {
    binary = atob(value);
  } catch {
    fail(code, "Invalid base64 value");
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (encodeBase64(bytes) !== value) fail(code, "Non-canonical base64 value");
  return bytes;
}

export async function myceliumFingerprint(publicKeyBase64, cryptoProvider = globalThis.crypto) {
  if (typeof publicKeyBase64 !== "string") fail("INVALID_KEY", "Mycelium public key must be base64");
  const compact = publicKeyBase64.replace(/\s/g, "");
  const digest = new Uint8Array(await cryptoProvider.subtle.digest("SHA-256", new TextEncoder().encode(compact)));
  return [...digest.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join(":");
}

function parseTimestamp(value, field) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    fail("INVALID_TIMESTAMP", `${field} must use YYYY-MM-DDTHH:mm:ssZ`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, 19) + "Z" !== value) {
    fail("INVALID_TIMESTAMP", `${field} is not a valid UTC timestamp`);
  }
  return milliseconds;
}

function parseNow(now) {
  if (now === undefined) return Date.now();
  if (now instanceof Date) return now.getTime();
  if (typeof now === "number" && Number.isFinite(now)) return now;
  if (typeof now === "string") return parseTimestamp(now, "now");
  fail("INVALID_TIMESTAMP", "now must be a Date, epoch milliseconds, or UTC timestamp");
}

async function validateBinding(binding, expectedNamespace, now, cryptoProvider) {
  const keys = [
    "domain", "schema_version", "network_namespace", "mycelium_public_key",
    "mycelium_fingerprint", "peer_id", "transport_key_type", "revision",
    "issued_at", "expires_at", "revoked", "address_leases"
  ];
  exactKeys(binding, keys, "INVALID_BINDING");
  if (binding.domain !== DOMAIN || binding.schema_version !== SCHEMA_VERSION) {
    fail("WRONG_VERSION", "Unsupported binding domain or schema version");
  }
  if (typeof expectedNamespace !== "string" || !expectedNamespace || binding.network_namespace !== expectedNamespace) {
    fail("WRONG_NAMESPACE", "Binding network namespace does not match the caller's namespace");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(binding.network_namespace)) {
    fail("INVALID_BINDING", "Invalid network namespace");
  }
  if (!Number.isSafeInteger(binding.revision) || binding.revision < 0) {
    fail("INVALID_BINDING", "revision must be a non-negative safe integer");
  }
  if (typeof binding.revoked !== "boolean") fail("INVALID_BINDING", "revoked must be boolean");
  if (typeof binding.peer_id !== "string" || !/^[A-Za-z0-9]{1,128}$/.test(binding.peer_id)) {
    fail("INVALID_PEER_ID", "Invalid Peer ID");
  }
  if (typeof binding.transport_key_type !== "string" || !/^libp2p-[a-z0-9-]+$/.test(binding.transport_key_type)) {
    fail("INVALID_BINDING", "Invalid transport key type");
  }

  const issued = parseTimestamp(binding.issued_at, "issued_at");
  const expires = parseTimestamp(binding.expires_at, "expires_at");
  const current = parseNow(now);
  if (expires <= issued || (expires - issued) / 1000 > MAX_BINDING_LIFETIME_SECONDS || issued > current || expires <= current) {
    fail("EXPIRED_OR_INVALID_LIFETIME", "Binding timestamps are out of order, expired, future-issued, or exceed the maximum lifetime");
  }

  if (!Array.isArray(binding.address_leases) || binding.address_leases.length > 8 ||
      (binding.revoked ? binding.address_leases.length !== 0 : binding.address_leases.length === 0)) {
    fail("INVALID_ADDRESS_LEASE", binding.revoked
      ? "Revoked bindings must not contain address leases"
      : "Non-revoked bindings require 1 to 8 address leases");
  }
  for (const lease of binding.address_leases) {
    exactKeys(lease, ["type", "address", "expires_at"], "INVALID_ADDRESS_LEASE");
    if (lease.type !== "multiaddr" || typeof lease.address !== "string" ||
        !/^\/[\x21-\x7e]+\/p2p\/[A-Za-z0-9]+$/.test(lease.address) ||
        !lease.address.endsWith(`/p2p/${binding.peer_id}`)) {
      fail("PEER_ID_MISMATCH", "Each multiaddr must end in /p2p/<binding Peer ID>");
    }
    const leaseExpires = parseTimestamp(lease.expires_at, "address lease expires_at");
    if (leaseExpires <= current || leaseExpires <= issued || leaseExpires > expires) {
      fail("EXPIRED_ADDRESS_LEASE", "Address lease is expired or outside the binding lifetime");
    }
  }

  if (typeof binding.mycelium_public_key !== "string") fail("INVALID_KEY", "Missing Mycelium SPKI public key");
  const compactKey = binding.mycelium_public_key.replace(/\s/g, "");
  const keyBytes = decodeBase64(compactKey, "INVALID_KEY");
  const actualFingerprint = await myceliumFingerprint(binding.mycelium_public_key, cryptoProvider);
  if (binding.mycelium_fingerprint !== actualFingerprint) {
    fail("FINGERPRINT_MISMATCH", "Fingerprint does not match the Mycelium SPKI public key");
  }
  let publicKey;
  try {
    publicKey = await cryptoProvider.subtle.importKey(
      "spki", keyBytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]
    );
  } catch {
    fail("INVALID_KEY", "Mycelium key is not a valid P-256 SPKI public key");
  }
  return publicKey;
}

export async function signBinding(binding, privateKey, cryptoProvider = globalThis.crypto) {
  const publicKey = await validateBinding(
    binding,
    isObject(binding) ? binding.network_namespace : undefined,
    isObject(binding) ? binding.issued_at : undefined,
    cryptoProvider
  );
  let rawSignature;
  try {
    rawSignature = new Uint8Array(await cryptoProvider.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, privateKey, canonicalBindingBytes(binding)
    ));
  } catch {
    fail("INVALID_KEY", "Could not sign binding with the supplied P-256 private key");
  }
  if (rawSignature.length !== 64 || !await cryptoProvider.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, publicKey, rawSignature, canonicalBindingBytes(binding)
  )) {
    fail("KEY_MISMATCH", "Signing key does not match the authoritative Mycelium SPKI key");
  }
  return { binding, signature: encodeBase64(rawSignature) };
}

export async function verifyRecord(record, {
  expectedNamespace,
  highestSeenRevision,
  now,
  cryptoProvider = globalThis.crypto
} = {}) {
  exactKeys(record, ["binding", "signature"], "INVALID_RECORD");
  if (!Number.isSafeInteger(highestSeenRevision) || highestSeenRevision < -1) {
    fail("INVALID_REVISION", "Caller must provide highestSeenRevision (use -1 when none has been seen)");
  }
  const publicKey = await validateBinding(record.binding, expectedNamespace, now, cryptoProvider);
  if (record.binding.revision <= highestSeenRevision) {
    fail("STALE_REVISION", "Binding revision is not higher than the caller's highest-seen revision");
  }
  const signature = decodeBase64(record.signature, "INVALID_SIGNATURE");
  if (signature.length !== 64) fail("INVALID_SIGNATURE", "ECDSA signature must be 64-byte IEEE-P1363");
  let valid = false;
  try {
    valid = await cryptoProvider.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, publicKey, signature, canonicalBindingBytes(record.binding)
    );
  } catch {
    fail("INVALID_SIGNATURE", "Malformed ECDSA signature");
  }
  if (!valid) fail("INVALID_SIGNATURE", "Binding signature verification failed");
  return { binding: record.binding, revoked: record.binding.revoked };
}
