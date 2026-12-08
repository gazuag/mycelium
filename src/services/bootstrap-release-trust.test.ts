import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { exportPublicKey, generateIdentityKeyPair } from '../crypto/identity';
import {
  canonicalBootstrapReleaseKeyManifestPayloadBytes,
  verifyBootstrapReleaseKeyManifest,
  type BootstrapReleaseKeyManifest
} from './bootstrap-release-trust';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

const NOW = new Date('2026-11-30T12:00:00Z');
const stamp = (value: Date) => value.toISOString().slice(0, 19) + 'Z';

async function makeManifest(
  namespace: string,
  sequence = 1,
  rootPair?: CryptoKeyPair,
  releasePair?: CryptoKeyPair
) {
  const root = rootPair ?? await generateIdentityKeyPair();
  const release = releasePair ?? await generateIdentityKeyPair();
  const rootPublicKey = await exportPublicKey(root.publicKey);
  const releasePublicKey = await exportPublicKey(release.publicKey);
  const publicKeyBytes = Uint8Array.from(atob(releasePublicKey), (character) => character.charCodeAt(0));
  const digest = await crypto.subtle.digest('SHA-256', publicKeyBytes);
  const keyId = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const issued = new Date('2026-11-30T00:00:00Z');
  const manifestExpires = new Date('2026-12-30T00:00:00Z');
  const keyExpires = new Date('2026-12-20T00:00:00Z');
  const payload = {
    domain: 'mycelium.bootstrap-release-key-manifest',
    schema_version: 1,
    network_namespace: namespace,
    sequence,
    issued_at: stamp(issued),
    expires_at: stamp(manifestExpires),
    keys: [{
      key_id: keyId,
      public_key_spki: releasePublicKey,
      not_before: stamp(issued),
      expires_at: stamp(keyExpires)
    }]
  };
  const bytes = canonicalBootstrapReleaseKeyManifestPayloadBytes(payload as Omit<BootstrapReleaseKeyManifest, 'signature'>);
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    root.privateKey,
    bytes.slice().buffer as ArrayBuffer
  );
  let binary = '';
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return {
    root,
    rootPublicKey,
    release,
    releasePublicKey,
    artifact: { ...payload, signature: btoa(binary) }
  };
}

describe('bootstrap root-authorized release-key manifests', () => {
  it('accepts a valid root-signed manifest and returns its active release key', async () => {
    const fixture = await makeManifest('bootstrap:trust:valid');
    await expect(verifyBootstrapReleaseKeyManifest(fixture.artifact, {
      namespace: 'bootstrap:trust:valid',
      rootPublicKeyBase64Spki: fixture.rootPublicKey,
      now: NOW
    })).resolves.toMatchObject({
      sequence: 1,
      keys: [fixture.releasePublicKey]
    });
  });

  it('rejects a wrong root signature, namespace, and a tampered release-key fingerprint', async () => {
    const fixture = await makeManifest('bootstrap:trust:invalid');
    await expect(verifyBootstrapReleaseKeyManifest(fixture.artifact, {
      namespace: 'bootstrap:trust:other',
      rootPublicKeyBase64Spki: fixture.rootPublicKey,
      now: NOW
    })).rejects.toMatchObject({ code: 'WRONG_RELEASE_KEY_NAMESPACE' });

    const otherRoot = await generateIdentityKeyPair();
    await expect(verifyBootstrapReleaseKeyManifest(fixture.artifact, {
      namespace: 'bootstrap:trust:invalid',
      rootPublicKeyBase64Spki: await exportPublicKey(otherRoot.publicKey),
      now: NOW
    })).rejects.toMatchObject({ code: 'INVALID_RELEASE_KEY_MANIFEST_SIGNATURE' });

    const tampered = structuredClone(fixture.artifact);
    tampered.keys[0].key_id = '0'.repeat(64);
    await expect(verifyBootstrapReleaseKeyManifest(tampered, {
      namespace: 'bootstrap:trust:invalid',
      rootPublicKeyBase64Spki: fixture.rootPublicKey,
      now: NOW
    })).rejects.toMatchObject({ code: 'INVALID_RELEASE_KEY_MANIFEST' });
  });

  it('persists a per-namespace high-water mark and rejects rollback or same-sequence equivocation', async () => {
    const ns = 'bootstrap:trust:rollback';
    const root = await generateIdentityKeyPair();
    const first = await makeManifest(ns, 4, root);
    await verifyBootstrapReleaseKeyManifest(first.artifact, {
      namespace: ns,
      rootPublicKeyBase64Spki: first.rootPublicKey,
      now: NOW
    });

    const older = await makeManifest(ns, 3, root);
    await expect(verifyBootstrapReleaseKeyManifest(older.artifact, {
      namespace: ns,
      rootPublicKeyBase64Spki: first.rootPublicKey,
      now: NOW
    })).rejects.toMatchObject({ code: 'RELEASE_KEY_MANIFEST_ROLLBACK' });

    const equivocation = await makeManifest(ns, 4, root);
    await expect(verifyBootstrapReleaseKeyManifest(equivocation.artifact, {
      namespace: ns,
      rootPublicKeyBase64Spki: first.rootPublicKey,
      now: NOW
    })).rejects.toMatchObject({ code: 'RELEASE_KEY_MANIFEST_ROLLBACK' });
  });

  it('rejects expired manifests and release keys with excessive lifetimes', async () => {
    const fixture = await makeManifest('bootstrap:trust:expiry');
    await expect(verifyBootstrapReleaseKeyManifest(fixture.artifact, {
      namespace: 'bootstrap:trust:expiry',
      rootPublicKeyBase64Spki: fixture.rootPublicKey,
      now: new Date('2027-01-01T00:00:00Z')
    })).rejects.toMatchObject({ code: 'INVALID_RELEASE_KEY_MANIFEST' });

    const excessive = structuredClone(fixture.artifact);
    excessive.keys[0].expires_at = '2027-01-01T00:00:00Z';
    excessive.expires_at = '2027-01-01T00:00:00Z';
    const payload = {
      domain: excessive.domain,
      schema_version: excessive.schema_version,
      network_namespace: excessive.network_namespace,
      sequence: excessive.sequence,
      issued_at: excessive.issued_at,
      expires_at: excessive.expires_at,
      keys: excessive.keys
    };
    const bytes = canonicalBootstrapReleaseKeyManifestPayloadBytes(payload as Omit<BootstrapReleaseKeyManifest, 'signature'>);
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      fixture.root.privateKey,
      bytes.slice().buffer as ArrayBuffer
    );
    let binary = '';
    for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
    excessive.signature = btoa(binary);
    await expect(verifyBootstrapReleaseKeyManifest(excessive, {
      namespace: 'bootstrap:trust:expiry',
      rootPublicKeyBase64Spki: fixture.rootPublicKey,
      now: NOW
    })).rejects.toMatchObject({ code: 'INVALID_RELEASE_KEY_MANIFEST' });
  });
});
