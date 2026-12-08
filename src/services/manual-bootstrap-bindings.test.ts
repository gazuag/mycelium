import { webcrypto } from 'node:crypto';
import 'fake-indexeddb/auto';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exportPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair
} from '../crypto/identity';
import {
  signTransportBinding,
  transportBindingFingerprint,
  type SignedTransportBinding
} from '../crypto/transport-binding';
import {
  loadTransportBindingRecord
} from '../storage/transport-binding-revisions';
import { BootstrapCoordinator } from '../p2p/bootstrap-coordinator';
import { selectShareableBootstrapIntroductions } from '../p2p/peer-introductions';
import { fetchBootstrapSources } from './bootstrap-sources';
import {
  importManualBootstrapBinding,
  MAX_MANUAL_BINDING_BYTES
} from './manual-bootstrap-bindings';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

const NAMESPACE = 'mycelium:mainnet';
const CERTHASH = 'uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A';
const databaseNames = ['mycelium_transport_binding_revisions'];

async function clearDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error(`Database deletion blocked: ${name}`));
  });
}

async function clearStorage(): Promise<void> {
  await Promise.all(databaseNames.map(clearDatabase));
}

function timestamp(value: number): string {
  return new Date(Math.floor(value / 1000) * 1000).toISOString().slice(0, 19) + 'Z';
}

async function makeFixture() {
  const identity = await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(identity.publicKey);
  const privateKey = await exportPrivateKey(identity.privateKey);
  const transportKey = await generateKeyPair('Ed25519');
  const peerId = peerIdFromPrivateKey(transportKey).toString();
  const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
  const now = Date.now();
  const issuedAt = timestamp(now - 60_000);
  const expiresAt = timestamp(now + 60 * 60_000);
  const fingerprint = await transportBindingFingerprint(publicKey);

  const makeRecord = async (
    address: string | string[] | null = `/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/${CERTHASH}/p2p/${peerId}`,
    options: {
      revision?: number;
      issuedAt?: string;
      expiresAt?: string;
      leaseExpiresAt?: string;
      revoked?: boolean;
    } = {}
  ): Promise<SignedTransportBinding> => {
    const issued = options.issuedAt ?? issuedAt;
    const expires = options.expiresAt ?? expiresAt;
    return signTransportBinding({
      domain: 'mycelium.transport-binding',
      schema_version: 1,
      network_namespace: NAMESPACE,
      mycelium_public_key: publicKey,
      mycelium_fingerprint: fingerprint,
      peer_id: peerId,
      transport_key_type: 'libp2p-ed25519',
      revision: options.revision ?? 0,
      issued_at: issued,
      expires_at: expires,
      revoked: options.revoked ?? false,
      address_leases: (address === null ? [] : Array.isArray(address) ? address : [address]).map((leaseAddress) => ({
          type: 'multiaddr',
          address: leaseAddress,
          expires_at: options.leaseExpiresAt ?? expires
        }))
    }, privateKey);
  };

  const relayAddress = (host: string) => (
    `/${host.includes(':') ? 'ip6' : host.split('.').length === 4 ? 'ip4' : 'dns4'}/${host}/tcp/443/tls/ws/p2p/${relayPeerId}/p2p-circuit/webrtc/p2p/${peerId}`
  );
  const relayPrefix = `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`;
  return {
    fingerprint,
    peerId,
    relayPeerId,
    relayAddress,
    relayPrefix,
    makeRecord
  };
}

const options = (configuredRelayMultiaddr?: string) => ({
  namespace: NAMESPACE,
  ...(configuredRelayMultiaddr ? { configuredRelayMultiaddr } : {})
});

afterEach(async () => {
  await clearStorage();
  vi.restoreAllMocks();
});

describe('manual signed bootstrap bindings', () => {
  it('imports public WebRTC Direct records unchanged with subject-scoped local provenance', async () => {
    const fixture = await makeFixture();
    const record = await fixture.makeRecord();
    const originalJson = JSON.stringify(record);

    const imported = await importManualBootstrapBinding(originalJson, options());
    const stored = await loadTransportBindingRecord(NAMESPACE, fixture.fingerprint, fixture.peerId);

    expect(imported).toEqual(record);
    expect(JSON.stringify(imported)).toBe(originalJson);
    expect(stored?.namespace).toBe(NAMESPACE);
    expect(stored?.fingerprint).toBe(fixture.fingerprint);
    expect(stored?.peerId).toBe(fixture.peerId);
    expect(stored?.revision).toBe(record.binding.revision);
    expect(stored?.record).toEqual(record);
    expect(stored?.sourceObservations).toEqual([
      { source: 'manual-import', observedAt: expect.any(String) }
    ]);
  });

  it('accepts only the exact configured relay prefix, including configured DNS relays', async () => {
    const fixture = await makeFixture();
    const configuredAddress = fixture.relayAddress('relay.example.net');
    const record = await fixture.makeRecord(configuredAddress);
    await expect(importManualBootstrapBinding(
      JSON.stringify(record),
      options(fixture.relayPrefix)
    )).resolves.toEqual(record);

    const otherRelay = await fixture.makeRecord(fixture.relayAddress('other.example.net'));
    await expect(importManualBootstrapBinding(
      JSON.stringify(otherRelay),
      options(fixture.relayPrefix)
    )).rejects.toThrow('no active public WebRTC Direct or exact configured relay lease');

    const mixed = await fixture.makeRecord([
      `/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/${CERTHASH}/p2p/${fixture.peerId}`,
      fixture.relayAddress('other.example.net')
    ]);
    await expect(importManualBootstrapBinding(
      JSON.stringify(mixed),
      options(fixture.relayPrefix)
    )).rejects.toThrow('contains an unsupported address');
  });

  it.each([
    ['private', '10.20.30.40'],
    ['loopback', '127.0.0.1'],
    ['link-local', '169.254.1.1'],
    ['reserved', '192.0.2.1'],
    ['unspecified', '0.0.0.0']
  ])('rejects %s WebRTC Direct hosts', async (_scope, host) => {
    const fixture = await makeFixture();
    const record = await fixture.makeRecord(
      `/ip4/${host}/udp/41000/webrtc-direct/certhash/${CERTHASH}/p2p/${fixture.peerId}`
    );
    await expect(importManualBootstrapBinding(JSON.stringify(record), options()))
      .rejects.toThrow('no active public WebRTC Direct or exact configured relay lease');
  });

  it('rejects private configured relays, arbitrary DNS relays, and DNS WebRTC Direct addresses', async () => {
    const fixture = await makeFixture();
    const privateRelayPrefix = `/ip4/192.168.1.2/tcp/443/tls/ws/p2p/${fixture.relayPeerId}`;
    const privateRelay = await fixture.makeRecord(
      `/ip4/192.168.1.2/tcp/443/tls/ws/p2p/${fixture.relayPeerId}/p2p-circuit/webrtc/p2p/${fixture.peerId}`
    );
    await expect(importManualBootstrapBinding(
      JSON.stringify(privateRelay),
      options(privateRelayPrefix)
    )).rejects.toThrow('no active public WebRTC Direct or exact configured relay lease');

    const dnsRelay = await fixture.makeRecord(fixture.relayAddress('arbitrary.example.net'));
    await expect(importManualBootstrapBinding(
      JSON.stringify(dnsRelay),
      options(fixture.relayPrefix)
    )).rejects.toThrow('no active public WebRTC Direct or exact configured relay lease');

    const dnsDirect = await fixture.makeRecord();
    dnsDirect.binding.address_leases[0].address =
      `/dns4/arbitrary.example.net/udp/41000/webrtc-direct/certhash/${CERTHASH}/p2p/${fixture.peerId}`;
    await expect(importManualBootstrapBinding(JSON.stringify(dnsDirect), options()))
      .rejects.toThrow('Unsupported transport multiaddr form');
  });

  it('rejects malformed, oversized, and wrong-namespace JSON', async () => {
    await expect(importManualBootstrapBinding('{', options())).rejects.toThrow('valid JSON');
    await expect(importManualBootstrapBinding(
      ' '.repeat(MAX_MANUAL_BINDING_BYTES + 1),
      options()
    )).rejects.toThrow('exceeds 16 KiB');

    const fixture = await makeFixture();
    const record = await fixture.makeRecord();
    record.binding.network_namespace = 'mycelium:other';
    await expect(importManualBootstrapBinding(JSON.stringify(record), options()))
      .rejects.toThrow('namespace does not match');
  });

  it('rejects invalid signatures, keys, fingerprints, and Peer IDs', async () => {
    const fixture = await makeFixture();
    const record = await fixture.makeRecord();

    const invalidSignature = structuredClone(record);
    invalidSignature.signature = `${invalidSignature.signature[0] === 'A' ? 'B' : 'A'}${invalidSignature.signature.slice(1)}`;
    await expect(importManualBootstrapBinding(JSON.stringify(invalidSignature), options()))
      .rejects.toThrow('signature verification failed');

    const invalidKey = structuredClone(record);
    invalidKey.binding.mycelium_public_key = 'AA==';
    invalidKey.binding.mycelium_fingerprint = await transportBindingFingerprint('AA==');
    await expect(importManualBootstrapBinding(JSON.stringify(invalidKey), options()))
      .rejects.toThrow('valid P-256 SPKI public key');

    const invalidFingerprint = structuredClone(record);
    invalidFingerprint.binding.mycelium_fingerprint = '00:00:00:00:00:00:00:00';
    await expect(importManualBootstrapBinding(JSON.stringify(invalidFingerprint), options()))
      .rejects.toThrow('Fingerprint does not match');

    const invalidPeerId = structuredClone(record);
    invalidPeerId.binding.peer_id = 'not a peer id';
    await expect(importManualBootstrapBinding(JSON.stringify(invalidPeerId), options()))
      .rejects.toThrow('Invalid Peer ID');
  });

  it('rejects revoked, expired, and no-active-lease records', async () => {
    const fixture = await makeFixture();
    const now = Date.now();
    const revoked = await fixture.makeRecord(null, { revoked: true });
    await expect(importManualBootstrapBinding(JSON.stringify(revoked), options()))
      .rejects.toThrow('has been revoked');

    const expiredBinding = await fixture.makeRecord(undefined, {
      issuedAt: timestamp(now - 3 * 60 * 60_000),
      expiresAt: timestamp(now - 2 * 60 * 60_000),
      leaseExpiresAt: timestamp(now - 2 * 60 * 60_000)
    });
    await expect(importManualBootstrapBinding(JSON.stringify(expiredBinding), options()))
      .rejects.toThrow('expired or has an invalid lifetime');

    const expiredLease = await fixture.makeRecord(undefined, {
      issuedAt: timestamp(now - 60_000),
      leaseExpiresAt: timestamp(now - 1_000)
    });
    await expect(importManualBootstrapBinding(JSON.stringify(expiredLease), options()))
      .rejects.toThrow('Address lease is expired');
  });

  it('allows exact replay but rejects stale revisions and same-revision equivocation', async () => {
    const fixture = await makeFixture();
    const revisionOne = await fixture.makeRecord(undefined, { revision: 1 });
    await importManualBootstrapBinding(JSON.stringify(revisionOne), options());
    await expect(importManualBootstrapBinding(JSON.stringify(revisionOne), options()))
      .resolves.toEqual(revisionOne);

    const stale = await fixture.makeRecord(undefined, { revision: 0 });
    await expect(importManualBootstrapBinding(JSON.stringify(stale), options()))
      .rejects.toThrow('not newer than the stored revision');

    const equivocation = await fixture.makeRecord(
      `/ip4/9.9.9.9/udp/41000/webrtc-direct/certhash/${CERTHASH}/p2p/${fixture.peerId}`,
      { revision: 1 }
    );
    await expect(importManualBootstrapBinding(JSON.stringify(equivocation), options()))
      .rejects.toThrow('not newer than the stored revision');
  });

  it('surfaces local imports through cache fallback without making them shareable introductions', async () => {
    const fixture = await makeFixture();
    const record = await fixture.makeRecord();
    await importManualBootstrapBinding(JSON.stringify(record), options());
    const loadCacheFallback = () => fetchBootstrapSources({
      namespace: NAMESPACE,
      endpoints: [],
      fetch: async () => { throw new Error('No external source should be requested'); }
    });
    const sources = await loadCacheFallback();

    expect(sources.cached).toEqual([record]);
    expect(sources.fetched).toEqual([]);
    expect(sources.seed).toEqual([]);
    expect(selectShareableBootstrapIntroductions(sources)).toEqual([]);

    const attempts: SignedTransportBinding[] = [];
    const coordinator = new BootstrapCoordinator({
      namespace: NAMESPACE,
      loadCandidates: loadCacheFallback,
      getConnectedPeers: () => [],
      getSelfFingerprint: () => undefined,
      isBlocked: () => false,
      attempt: async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    });
    await coordinator.refresh();
    coordinator.stop();

    expect(attempts).toEqual([record]);
  });
});
