#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const trustSource = readFileSync(path.join(root, 'src/services/bootstrap-release-trust.ts'), 'utf8');
const pinnedRootPublicKey = trustSource.match(/PINNED_BOOTSTRAP_ROOT_PUBLIC_KEY_BASE64_SPKI\s*=\s*'([^']+)'/)?.[1];
const pinnedRootFingerprint = trustSource.match(/PINNED_BOOTSTRAP_ROOT_SHA256\s*=\s*'([^']+)'/)?.[1];
assert.ok(pinnedRootPublicKey && pinnedRootFingerprint, 'TypeScript root trust anchor is missing');
const namespace = 'mycelium:testnet';
const peerId = '12D3KooWCrossRuntimePeer';
const now = new Date(Math.floor(Date.now() / 1000) * 1000);
const stamp = (value) => value.toISOString().slice(0, 19) + 'Z';
const canonicalJson = (value) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    assert.ok(Number.isSafeInteger(value), 'only safe integers are canonical');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
};
const generateP256 = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = (key) => key.export({ format: 'der', type: 'spki' });
const signPayload = (key, domain, payload) => sign(
  'sha256',
  Buffer.from(`${domain}.v1\n${canonicalJson(payload)}`, 'utf8'),
  { key, dsaEncoding: 'ieee-p1363' },
).toString('base64');

const identity = generateP256();
const identitySpki = spki(identity.publicKey);
const publicKeyBase64 = identitySpki.toString('base64');
const fingerprint = createHash('sha256').update(publicKeyBase64, 'ascii').digest().subarray(0, 8)
  .toString('hex').match(/../g).join(':');
const bindingExpires = new Date(now.getTime() + 24 * 60 * 60 * 1000);
const address = `/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${peerId}`;
const binding = {
  domain: 'mycelium.transport-binding',
  schema_version: 1,
  network_namespace: namespace,
  mycelium_public_key: publicKeyBase64,
  mycelium_fingerprint: fingerprint,
  peer_id: peerId,
  transport_key_type: 'libp2p-ed25519',
  revision: 0,
  issued_at: stamp(now),
  expires_at: stamp(bindingExpires),
  revoked: false,
  address_leases: [{ type: 'multiaddr', address, expires_at: stamp(bindingExpires) }],
};
const record = {
  binding,
  signature: signPayload(identity.privateKey, 'mycelium.transport-binding', binding),
};

const rootKey = generateP256();
const releaseKey = generateP256();
const releaseSpki = spki(releaseKey.publicKey);
const manifestExpires = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
const manifestPayload = {
  domain: 'mycelium.bootstrap-release-key-manifest',
  schema_version: 1,
  network_namespace: namespace,
  sequence: 1,
  issued_at: stamp(now),
  expires_at: stamp(manifestExpires),
  keys: [{
    key_id: createHash('sha256').update(releaseSpki).digest('hex'),
    public_key_spki: releaseSpki.toString('base64'),
    not_before: stamp(now),
    expires_at: stamp(manifestExpires),
  }],
};
const manifest = {
  ...manifestPayload,
  signature: signPayload(rootKey.privateKey, 'mycelium.bootstrap-release-key-manifest', manifestPayload),
};
const seedExpires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
const seedPayload = {
  domain: 'mycelium.bootstrap-seed-list',
  schema_version: 1,
  network_namespace: namespace,
  sequence: 9,
  issued_at: stamp(now),
  expires_at: stamp(seedExpires),
  records: [record],
};
const seed = {
  ...seedPayload,
  signature: signPayload(releaseKey.privateKey, 'mycelium.bootstrap-seed-list', seedPayload),
};

const python = path.join(root, '.venv/bin/python');
const verifier = String.raw`
import json, sys
from bot.bootstrap_sources import (
    ROOT_FINGERPRINT, ROOT_PUBLIC_KEY_BASE64_SPKI,
    verify_release_key_manifest, verify_seed_artifact,
)
from bot.transport_binding import verify_record
value = json.load(sys.stdin)
keys, manifest_sequence, _ = verify_release_key_manifest(
    value["manifest"], namespace=value["namespace"],
    root_public_key_base64_spki=value["root_public_key"],
)
records, seed_sequence, _ = verify_seed_artifact(
    value["seed"], namespace=value["namespace"],
    trusted_public_keys_base64_spki=keys,
)
verified = verify_record(
    records[0], namespace=value["namespace"],
    fingerprint=value["fingerprint"], address_policy="public",
)
print(json.dumps({
    "manifest_sequence": manifest_sequence,
    "seed_sequence": seed_sequence,
    "fingerprint": verified["binding"]["mycelium_fingerprint"],
    "peer_id": verified["binding"]["peer_id"],
    "record_count": len(records),
    "pinned_root_public_key": ROOT_PUBLIC_KEY_BASE64_SPKI,
    "pinned_root_fingerprint": ROOT_FINGERPRINT,
}))
`;
const result = spawnSync(python, ['-c', verifier], {
  cwd: root,
  env: { ...process.env, PYTHONPATH: path.join(root, 'mycelium-peer') },
  input: JSON.stringify({
    namespace,
    root_public_key: spki(rootKey.publicKey).toString('base64'),
    fingerprint,
    manifest,
    seed,
  }),
  encoding: 'utf8',
});
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout);
  process.exit(result.status ?? 1);
}
const verified = JSON.parse(result.stdout.trim());
assert.deepEqual(verified, {
  manifest_sequence: 1,
  seed_sequence: 9,
  fingerprint,
  peer_id: peerId,
  record_count: 1,
  pinned_root_public_key: pinnedRootPublicKey,
  pinned_root_fingerprint: pinnedRootFingerprint,
});
process.stdout.write('Cross-runtime bootstrap contract passed: Node-signed identity binding, root-signed release manifest, and release-signed seed verified by Python.\n');
