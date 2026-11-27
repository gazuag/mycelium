import assert from "node:assert/strict";
import { test } from "node:test";
import { webcrypto } from "node:crypto";
import {
  BindingError,
  DOMAIN,
  SCHEMA_VERSION,
  myceliumFingerprint,
  signBinding,
  verifyRecord
} from "./transport_binding.mjs";

const NOW = "2026-11-25T12:00:00Z";
const NAMESPACE = "mycelium:testnet";
const PEER_ID = "12D3KooWTestPeer123";

async function fixture(overrides = {}) {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  );
  const der = new Uint8Array(await webcrypto.subtle.exportKey("spki", pair.publicKey));
  let binary = "";
  for (const byte of der) binary += String.fromCharCode(byte);
  const publicKey = btoa(binary);
  const binding = {
    domain: DOMAIN,
    schema_version: SCHEMA_VERSION,
    network_namespace: NAMESPACE,
    mycelium_public_key: publicKey,
    mycelium_fingerprint: await myceliumFingerprint(publicKey, webcrypto),
    peer_id: PEER_ID,
    transport_key_type: "libp2p-ed25519",
    revision: 7,
    issued_at: "2026-11-25T10:00:00Z",
    expires_at: "2026-11-25T20:00:00Z",
    revoked: false,
    address_leases: [{
      type: "multiaddr",
      address: `/ip4/192.0.2.10/tcp/4001/p2p/${PEER_ID}`,
      expires_at: "2026-11-25T19:00:00Z"
    }],
    ...overrides
  };
  return { pair, binding, record: await signBinding(binding, pair.privateKey, webcrypto) };
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => error instanceof BindingError && error.code === code);
}

function verify(record, overrides = {}) {
  return verifyRecord(record, {
    expectedNamespace: NAMESPACE,
    highestSeenRevision: 6,
    now: NOW,
    cryptoProvider: webcrypto,
    ...overrides
  });
}

test("valid binding verifies and exposes signed revocation state", async () => {
  const { record } = await fixture();
  const result = await verify(record);
  assert.equal(result.revoked, false);

  const revoked = await fixture({ revision: 8, revoked: true, address_leases: [] });
  assert.equal((await verify(revoked.record, { highestSeenRevision: 7 })).revoked, true);
});

test("rejects wrong key, fingerprint, peer ID, and tampering", async () => {
  const { record } = await fixture();
  const other = await fixture();
  const wrongKey = structuredClone(record);
  wrongKey.binding.mycelium_public_key = other.binding.mycelium_public_key;
  wrongKey.binding.mycelium_fingerprint = other.binding.mycelium_fingerprint;
  await rejectsCode(verify(wrongKey), "INVALID_SIGNATURE");

  const wrongFingerprint = structuredClone(record);
  wrongFingerprint.binding.mycelium_fingerprint = "00:00:00:00:00:00:00:00";
  await rejectsCode(verify(wrongFingerprint), "FINGERPRINT_MISMATCH");

  const wrongPeer = structuredClone(record);
  wrongPeer.binding.peer_id = "12D3KooWOtherPeer";
  await rejectsCode(verify(wrongPeer), "PEER_ID_MISMATCH");

  const tampered = structuredClone(record);
  tampered.binding.address_leases[0].address = `/ip4/192.0.2.11/tcp/4001/p2p/${PEER_ID}`;
  await rejectsCode(verify(tampered), "INVALID_SIGNATURE");
});

test("rejects expiry, namespace/version mismatch, malformed signature, and rollback", async () => {
  const { record } = await fixture();
  await rejectsCode(verify(record, { now: "2026-11-26T00:00:00Z" }), "EXPIRED_OR_INVALID_LIFETIME");
  await rejectsCode(verify(record, { expectedNamespace: "mycelium:other" }), "WRONG_NAMESPACE");

  const wrongVersion = structuredClone(record);
  wrongVersion.binding.schema_version = 2;
  await rejectsCode(verify(wrongVersion), "WRONG_VERSION");
  await rejectsCode(verify({ ...record, signature: "YQ==" }), "INVALID_SIGNATURE");
  await rejectsCode(verify(record, { highestSeenRevision: 7 }), "STALE_REVISION");
});

test("rejects expired address lease and excessive binding lifetime", async () => {
  const { record } = await fixture();
  const leaseExpired = structuredClone(record);
  leaseExpired.binding.address_leases[0].expires_at = "2026-11-25T11:00:00Z";
  await rejectsCode(verify(leaseExpired), "EXPIRED_ADDRESS_LEASE");

  const longLived = structuredClone(record);
  longLived.binding.expires_at = "2026-11-26T10:00:01Z";
  await rejectsCode(verify(longLived), "EXPIRED_OR_INVALID_LIFETIME");

  const outOfOrder = structuredClone(record);
  outOfOrder.binding.expires_at = "2026-11-25T09:00:00Z";
  await rejectsCode(verify(outOfOrder), "EXPIRED_OR_INVALID_LIFETIME");

  const futureIssued = structuredClone(record);
  futureIssued.binding.issued_at = "2026-11-25T13:00:00Z";
  await rejectsCode(verify(futureIssued), "EXPIRED_OR_INVALID_LIFETIME");
});

test("enforces address lease requirements for revoked and active bindings", async () => {
  const { record } = await fixture();
  const revokedWithAddresses = structuredClone(record);
  revokedWithAddresses.binding.revoked = true;
  await rejectsCode(verify(revokedWithAddresses), "INVALID_ADDRESS_LEASE");

  const activeWithoutAddresses = structuredClone(record);
  activeWithoutAddresses.binding.address_leases = [];
  await rejectsCode(verify(activeWithoutAddresses), "INVALID_ADDRESS_LEASE");

  const tooManyAddresses = structuredClone(record);
  tooManyAddresses.binding.address_leases = Array(9).fill(record.binding.address_leases[0]);
  await rejectsCode(verify(tooManyAddresses), "INVALID_ADDRESS_LEASE");
});

test("rejects a highest-seen revision above the safe-integer bound", async () => {
  const { record } = await fixture();
  await rejectsCode(verify(record, { highestSeenRevision: Number.MAX_SAFE_INTEGER + 1 }), "INVALID_REVISION");
});
