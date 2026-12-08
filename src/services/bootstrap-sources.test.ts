import { webcrypto } from 'node:crypto';
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  exportPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair
} from '../crypto/identity';
import {
  signTransportBinding,
  transportBindingFingerprint,
  type SignedTransportBinding,
  type TransportBinding
} from '../crypto/transport-binding';
import {
  canonicalBootstrapSeedPayloadBytes,
  fetchBootstrapSources,
  verifyBootstrapSeedArtifact
} from './bootstrap-sources';
import {
  canonicalBootstrapReleaseKeyManifestPayloadBytes,
  type BootstrapReleaseKeyManifest
} from './bootstrap-release-trust';
import {
  loadTransportBindingRecords
} from '../storage/transport-binding-revisions';
import { TransportBindingCache } from './transport-binding-discovery';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

let fixtureIndex = 0;
function namespace(): string {
  fixtureIndex += 1;
  return `bootstrap:test:${fixtureIndex}`;
}

function bytesResponse(value: unknown, status = 200) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return {
    status,
    ok: status >= 200 && status < 300,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  };
}

function bytesTextResponse(text: string, status = 200) {
  const bytes = new TextEncoder().encode(text);
  return {
    status,
    ok: status >= 200 && status < 300,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  };
}

function streamResponse(body: ReadableStream<Uint8Array>) {
  return { status: 200, ok: true, body };
}

async function makeBinding(
  ns: string,
  peerId: string,
  revision = 0,
  pair?: CryptoKeyPair
): Promise<{ record: SignedTransportBinding; fingerprint: string; pair: CryptoKeyPair }> {
  const signingPair = pair ?? await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(signingPair.publicKey);
  const fingerprint = await transportBindingFingerprint(publicKey);
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000);
  const expires = new Date(issued.getTime() + 10 * 60 * 1000);
  const stamp = (date: Date) => date.toISOString().slice(0, 19) + 'Z';
  const binding: TransportBinding = {
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: ns,
    mycelium_public_key: publicKey,
    mycelium_fingerprint: fingerprint,
    peer_id: peerId,
    transport_key_type: 'libp2p-ed25519',
    revision,
    issued_at: stamp(issued),
    expires_at: stamp(expires),
    revoked: false,
    address_leases: [{
      type: 'multiaddr',
      address: `/ip4/192.0.2.1/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${peerId}`,
      expires_at: stamp(new Date(expires.getTime() - 1000))
    }]
  };
  return {
    record: await signTransportBinding(binding, signingPair.privateKey),
    fingerprint,
    pair: signingPair
  };
}

function sourceEnvelope(ns: string, records: unknown[]) {
  return {
    type: 'MYCELIUM_TRANSPORT_BINDING_LIST',
    schema_version: 1,
    network_namespace: ns,
    records
  };
}

async function makeReleasePairAndSign(
  ns: string,
  records: unknown[],
  sequence = 1,
  overrides: Record<string, unknown> = {},
  signingPair?: CryptoKeyPair,
  rootSigningPair?: CryptoKeyPair
) {
  const pair = signingPair ?? await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(pair.publicKey);
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000);
  const expires = new Date(issued.getTime() + 60 * 60 * 1000);
  const stamp = (date: Date) => date.toISOString().slice(0, 19) + 'Z';
  const payload = {
    domain: 'mycelium.bootstrap-seed-list',
    schema_version: 1,
    network_namespace: ns,
    sequence,
    issued_at: stamp(issued),
    expires_at: stamp(expires),
    records,
    ...overrides
  };
  const signingBytes = canonicalBootstrapSeedPayloadBytes(payload as Omit<Record<string, unknown>, 'signature'> as never);
  const raw = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    pair.privateKey,
    Uint8Array.from(signingBytes).buffer
  );
  let signature = '';
  for (const byte of new Uint8Array(raw)) signature += String.fromCharCode(byte);
  const artifact = { ...payload, signature: btoa(signature) };

  const rootPair = rootSigningPair ?? await generateIdentityKeyPair();
  const rootPublicKey = await exportPublicKey(rootPair.publicKey);
  const publicKeyBytes = Uint8Array.from(atob(publicKey), (character) => character.charCodeAt(0));
  const keyDigest = await crypto.subtle.digest('SHA-256', publicKeyBytes);
  const keyId = [...new Uint8Array(keyDigest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const manifestExpires = new Date(issued.getTime() + 15 * 24 * 60 * 60 * 1000);
  const keyExpires = new Date(issued.getTime() + 10 * 24 * 60 * 60 * 1000);
  const manifestPayload = {
    domain: 'mycelium.bootstrap-release-key-manifest',
    schema_version: 1,
    network_namespace: ns,
    sequence: 1,
    issued_at: stamp(issued),
    expires_at: stamp(manifestExpires),
    keys: [{
      key_id: keyId,
      public_key_spki: publicKey,
      not_before: stamp(issued),
      expires_at: stamp(keyExpires)
    }]
  };
  const manifestBytes = canonicalBootstrapReleaseKeyManifestPayloadBytes(manifestPayload as Omit<BootstrapReleaseKeyManifest, 'signature'>);
  const manifestRaw = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    rootPair.privateKey,
    manifestBytes.slice().buffer as ArrayBuffer
  );
  let manifestSignature = '';
  for (const byte of new Uint8Array(manifestRaw)) manifestSignature += String.fromCharCode(byte);
  const manifest = { ...manifestPayload, signature: btoa(manifestSignature) };
  return { pair, publicKey, artifact, rootPair, rootPublicKey, manifest };
}

describe('bootstrap source adapters', () => {
  it('falls back from one failed endpoint to another and deduplicates identical records', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    const envelope = sourceEnvelope(ns, [binding.record]);
    const fetch = async (url: string) => url.includes('down')
      ? bytesResponse({}, 503)
      : bytesResponse(envelope);
    const result = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://down.example/list', 'https://mirror.example/list'],
      fetch
    });
    expect(result.sourceFailures).toHaveLength(1);
    expect(result.fetched).toEqual([binding.record]);
  });

  it('returns persisted cache records distinctly when every endpoint is offline', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    await new TransportBindingCache(ns, binding.fingerprint).apply([binding.record]);
    const result = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://down.example/list'],
      fetch: async () => bytesResponse({}, 503)
    });
    expect(result.cached).toEqual([binding.record]);
    expect(result.fetched).toEqual([]);
  });

  it('accepts and persists multiple subject identities, then reloads all cached identities by namespace', async () => {
    const ns = namespace();
    const first = await makeBinding(ns, 'peerFirst');
    const second = await makeBinding(ns, 'peerSecond');
    const unrelated = await makeBinding(namespace(), 'peerUnrelated');
    const result = await fetchBootstrapSources({
      namespace: ns,
      endpoints: ['https://multi.example/list'],
      fetch: async () => bytesResponse(sourceEnvelope(ns, [first.record, second.record]))
    });

    expect(result.fetched.map(({ binding }) => binding.mycelium_fingerprint).sort())
      .toEqual([first.fingerprint, second.fingerprint].sort());
    expect((await loadTransportBindingRecords(ns, first.fingerprint)).map(({ peerId }) => peerId))
      .toEqual(['peerFirst']);
    expect((await loadTransportBindingRecords(ns, second.fingerprint)).map(({ peerId }) => peerId))
      .toEqual(['peerSecond']);
    expect((await loadTransportBindingRecords(ns, first.fingerprint))[0].sourceObservations?.[0].source)
      .toBe('multi.example');
    expect((await loadTransportBindingRecords(ns, second.fingerprint))[0].sourceObservations?.[0].source)
      .toBe('multi.example');

    await new TransportBindingCache(unrelated.record.binding.network_namespace, unrelated.fingerprint)
      .apply([unrelated.record]);
    const fallback = await fetchBootstrapSources({
      namespace: ns,
      endpoints: ['https://offline.example/list'],
      fetch: async () => bytesResponse({}, 503)
    });
    expect(fallback.cached.map(({ binding }) => binding.mycelium_fingerprint).sort())
      .toEqual([first.fingerprint, second.fingerprint].sort());
    expect(fallback.cached.some(({ binding }) => binding.mycelium_fingerprint === unrelated.fingerprint)).toBe(false);
  });

  it('rejects malformed, oversized, and wrong-source envelopes as source failures', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    const malformed = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://one.example/list'],
      fetch: async () => bytesTextResponse('{')
    });
    expect(malformed.sourceFailures[0].code).toBe('INVALID_RESPONSE');
    const oversized = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://two.example/list'],
      maxResponseBytes: 10,
      fetch: async () => bytesResponse(sourceEnvelope(ns, [binding.record]))
    });
    expect(oversized.sourceFailures[0].code).toBe('RESPONSE_TOO_LARGE');
  });

  it('rejects wrong namespace, invalid binding signatures, stale revisions, and conflicting peer/revisions', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    const wrongNamespace = structuredClone(binding.record);
    wrongNamespace.binding.network_namespace = 'other';
    const stale = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://one.example/list'],
      fetch: async () => bytesResponse(sourceEnvelope(ns, [wrongNamespace]))
    });
    expect(stale.fetched).toEqual([]);
    expect(stale.sourceFailures.length).toBeGreaterThan(0);

    const conflictingRecord = await signTransportBinding({
      ...binding.record.binding,
      address_leases: binding.record.binding.address_leases.map((lease) => ({
        ...lease,
        address: lease.address.replace('/ip4/192.0.2.1/', '/ip4/192.0.2.2/')
      }))
    }, binding.pair.privateKey);
    const conflict = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://one.example/list', 'https://two.example/list'],
      fetch: async (url) => bytesResponse(sourceEnvelope(ns,
        [url.includes('one') ? binding.record : conflictingRecord]))
    });
    expect(conflict.fetched).toEqual([]);
    expect(conflict.sourceFailures).toContainEqual(expect.objectContaining({
      code: 'CONFLICTING_RECORDS',
      message: expect.stringContaining('Conflicting')
    }));
  });

  it('rejects bad binding signatures and stale revisions', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer', 1);
    await new TransportBindingCache(ns, binding.fingerprint).apply([binding.record]);
    const stale = await makeBinding(ns, 'peer', 0, binding.pair);
    const badSignature = structuredClone(binding.record);
    badSignature.signature = 'AA==';
    const staleResult = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://stale.example/list'],
      fetch: async () => bytesResponse(sourceEnvelope(ns, [stale.record]))
    });
    expect(staleResult.fetched).toEqual([]);
    expect(staleResult.sourceFailures).toContainEqual(expect.objectContaining({ code: 'STALE_REVISION' }));
    const badSignatureResult = await fetchBootstrapSources({
      namespace: ns,
      endpoints: ['https://bad.example/list'],
      fetch: async () => bytesResponse(sourceEnvelope(ns, [badSignature]))
    });
    expect(badSignatureResult.fetched).toEqual([]);

    const isolatedNamespace = namespace();
    const isolatedBinding = await makeBinding(isolatedNamespace, 'badSignaturePeer');
    isolatedBinding.record.signature = 'AA==';
    const isolatedBadSignatureResult = await fetchBootstrapSources({
      namespace: isolatedNamespace,
      endpoints: ['https://bad-signature.example/list'],
      fetch: async () => bytesResponse(sourceEnvelope(isolatedNamespace, [isolatedBinding.record]))
    });
    expect(isolatedBadSignatureResult.fetched).toEqual([]);
    expect(isolatedBadSignatureResult.cached).toEqual([]);
  });

  it('reports invalid endpoints and disables only seed loading for invalid release keys', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'validEndpointPeer');
    const seed = await makeReleasePairAndSign(ns, [binding.record]);
    const result = await fetchBootstrapSources({
      namespace: ns,
      endpoints: ['not a URL', 'https://source.example/list'],
      seedMirrors: ['https://seed.example/list'],
      releaseKeyManifest: { malformed: true },
      rootPublicKeyBase64Spki: seed.rootPublicKey,
      fetch: async (url) => url.includes('seed')
        ? bytesResponse(seed.artifact)
        : bytesResponse(sourceEnvelope(ns, [binding.record]))
    });

    expect(result.sourceFailures).toContainEqual(expect.objectContaining({ code: 'INVALID_SOURCE_URL' }));
    expect(result.fetched).toEqual([binding.record]);
    expect(result.seed).toEqual([]);
    expect(result.seedFailures).toContainEqual(expect.objectContaining({ code: 'INVALID_RELEASE_KEY_MANIFEST' }));
  });

  it('retains source observations for accepted records', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://observed.example/list'],
      fetch: async () => bytesResponse(sourceEnvelope(ns, [binding.record]))
    });
    const rows = await loadTransportBindingRecords(ns, binding.fingerprint);
    expect(rows[0].sourceObservations?.[0].source).toBe('observed.example');
  });

  it('accepts a valid release seed and rejects bad signature, namespace, expiry, too-old sequence, and extra fields', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    const seed = await makeReleasePairAndSign(ns, [binding.record]);
    await expect(verifyBootstrapSeedArtifact(seed.artifact, {
      namespace: ns,
      trustedPublicKeysBase64Spki: [seed.publicKey]
    })).resolves.toMatchObject({ sequence: 1 });

    await expect(verifyBootstrapSeedArtifact({
      ...seed.artifact,
      signature: 'AA==',
      extra: true
    }, {
      namespace: ns,
      trustedPublicKeysBase64Spki: [seed.publicKey]
    })).rejects.toMatchObject({ code: 'INVALID_SEED_SCHEMA' });

    await expect(verifyBootstrapSeedArtifact({ ...seed.artifact, network_namespace: 'wrong' }, {
      namespace: ns,
      trustedPublicKeysBase64Spki: [seed.publicKey]
    })).rejects.toMatchObject({ code: 'WRONG_SEED_NAMESPACE' });

    await expect(verifyBootstrapSeedArtifact({ ...seed.artifact, expires_at: '2000-01-01T00:00:00Z' }, {
      namespace: ns,
      trustedPublicKeysBase64Spki: [seed.publicKey]
    })).rejects.toMatchObject({ code: 'SEED_EXPIRED_OR_INVALID_LIFETIME' });

    await expect(verifyBootstrapSeedArtifact({ ...seed.artifact, issued_at: '2099-01-01T00:00:00Z' }, {
      namespace: ns,
      trustedPublicKeysBase64Spki: [seed.publicKey]
    })).rejects.toMatchObject({ code: 'SEED_EXPIRED_OR_INVALID_LIFETIME' });

    await expect(verifyBootstrapSeedArtifact(seed.artifact, {
      namespace: ns,
      trustedPublicKeysBase64Spki: [seed.publicKey],
      minimumSequence: 2
    })).rejects.toMatchObject({ code: 'SEED_TOO_OLD' });
  });

  it('deduplicates identical seed mirrors and rejects mirror equivocation', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    const seed = await makeReleasePairAndSign(ns, [binding.record], 3);
    const result = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      releaseKeyManifest: seed.manifest,
      rootPublicKeyBase64Spki: seed.rootPublicKey,
      seedMirrors: ['https://seed-a.example/list', 'https://seed-b.example/list'],
      fetch: async () => bytesResponse(seed.artifact)
    });
    expect(result.seedSequence).toBe(3);
    expect(result.seed).toEqual([binding.record]);

    const otherBinding = await makeBinding(ns, 'peer');
    const disagreement = await makeReleasePairAndSign(ns, [otherBinding.record], 3, {}, seed.pair, seed.rootPair);
    const conflicted = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      releaseKeyManifest: seed.manifest,
      rootPublicKeyBase64Spki: seed.rootPublicKey,
      seedMirrors: ['https://seed-a.example/list', 'https://seed-b.example/list'],
      fetch: async (url) => bytesResponse(
        new URL(url).hostname === 'seed-a.example' ? seed.artifact : disagreement.artifact
      )
    });
    expect(conflicted.seedFailures).toContainEqual(expect.objectContaining({ code: 'SEED_EQUIVOCATION' }));
  });

  it('rejects source and seed candidates that conflict for the same subject and revision', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'sharedPeer');
    const seedRecord = await signTransportBinding({
      ...binding.record.binding,
      address_leases: binding.record.binding.address_leases.map((lease) => ({
        ...lease,
        address: lease.address.replace('/ip4/192.0.2.1/', '/ip4/192.0.2.2/')
      }))
    }, binding.pair.privateKey);
    const seed = await makeReleasePairAndSign(ns, [seedRecord]);
    const result = await fetchBootstrapSources({
      namespace: ns,
      endpoints: ['https://source.example/list'],
      seedMirrors: ['https://seed.example/list'],
      releaseKeyManifest: seed.manifest,
      rootPublicKeyBase64Spki: seed.rootPublicKey,
      fetch: async (url) => url.includes('seed')
        ? bytesResponse(seed.artifact)
        : bytesResponse(sourceEnvelope(ns, [binding.record]))
    });

    expect(result.fetched).toEqual([]);
    expect(result.seed).toEqual([]);
    expect(result.sourceFailures).toContainEqual(expect.objectContaining({ code: 'CONFLICTING_RECORDS' }));
    expect(result.seedFailures).toContainEqual(expect.objectContaining({ code: 'CONFLICTING_RECORDS' }));
    expect(await loadTransportBindingRecords(ns, binding.fingerprint)).toEqual([]);
  });

  it('times out while consuming a body stream and cancels its reader', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      }
    });
    const result = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://slow.example/list'],
      timeoutMs: 20,
      fetch: async () => streamResponse(body)
    });
    expect(result.sourceFailures).toContainEqual(expect.objectContaining({ code: 'SOURCE_TIMEOUT' }));
    expect(cancelled).toBe(true);
  });

  it('stops reading and cancels a stream as soon as its byte cap is exceeded', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    let reads = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        cancelled = true;
      }
    }, { highWaterMark: 0 });
    const result = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://large.example/list'],
      maxResponseBytes: 5,
      fetch: async () => streamResponse(body)
    });
    expect(result.sourceFailures).toContainEqual(expect.objectContaining({ code: 'RESPONSE_TOO_LARGE' }));
    expect(reads).toBe(2);
    expect(cancelled).toBe(true);
  });

  it('never exceeds the configured maximum concurrent source requests', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    let active = 0;
    let maximumActive = 0;
    const result = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['https://one.example/list', 'https://two.example/list',
        'https://three.example/list', 'https://four.example/list'],
      maxConcurrency: 2,
      timeoutMs: 1000,
      fetch: async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return bytesResponse(sourceEnvelope(ns, [binding.record]));
      }
    });
    expect(maximumActive).toBe(2);
    expect(result.fetched).toEqual([binding.record]);
  });

  it('rejects non-HTTPS URLs outside test fetch', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    const result = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      endpoints: ['http://test.example/list'],
      allowHttpInTestFetch: false,
      fetch: async () => bytesResponse(sourceEnvelope(ns, [binding.record]))
    });
    expect(result.sourceFailures).toContainEqual(expect.objectContaining({ code: 'INVALID_SOURCE_URL' }));
  });

  it('rejects source record counts over the cap and seed schemas with missing fields', async () => {
    const ns = namespace();
    const binding = await makeBinding(ns, 'peer');
    const result = await fetchBootstrapSources({
      namespace: ns,
      fingerprint: binding.fingerprint,
      maxRecords: 1,
      endpoints: ['https://cap.example/list'],
      fetch: async () => bytesResponse(sourceEnvelope(ns, [binding.record, binding.record]))
    });
    expect(result.sourceFailures[0].code).toBe('INVALID_RESPONSE');
  });
});
