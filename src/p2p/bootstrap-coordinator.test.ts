import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exportPublicKey,
  generateIdentityKeyPair
} from '../crypto/identity';
import {
  signTransportBinding,
  transportBindingFingerprint,
  type SignedTransportBinding
} from '../crypto/transport-binding';
import type { BootstrapSourcesResult } from '../services/bootstrap-sources';
import { BootstrapCoordinator } from './bootstrap-coordinator';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

const namespace = 'mycelium:bootstrap-coordinator-test';
const timestamp = (value: number) => new Date(value).toISOString().slice(0, 19) + 'Z';

async function makeBinding(
  peerId: string,
  options: {
    pair?: CryptoKeyPair;
    expiresAt?: number;
    issuedAt?: number;
    leaseExpiresAt?: number;
    revision?: number;
    revoked?: boolean;
  } = {}
): Promise<{ record: SignedTransportBinding; pair: CryptoKeyPair; fingerprint: string }> {
  const pair = options.pair ?? await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(pair.publicKey);
  const fingerprint = await transportBindingFingerprint(publicKey);
  const now = Date.now();
  const expiresAt = options.expiresAt ?? now + 60_000;
  const record = await signTransportBinding({
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: namespace,
    mycelium_public_key: publicKey,
    mycelium_fingerprint: fingerprint,
    peer_id: peerId,
    transport_key_type: 'libp2p-ed25519',
    revision: options.revision ?? 0,
    issued_at: timestamp(options.issuedAt ?? now - 1000),
    expires_at: timestamp(expiresAt),
    revoked: options.revoked ?? false,
    address_leases: options.revoked ? [] : [{
      type: 'multiaddr',
      address: `/ip4/192.0.2.1/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${peerId}`,
      expires_at: timestamp(options.leaseExpiresAt ?? Math.min(expiresAt - 1000, now + 55_000))
    }]
  }, pair.privateKey);
  return { record, pair, fingerprint };
}

function sources(...records: SignedTransportBinding[]): BootstrapSourcesResult {
  return {
    fetched: records,
    cached: [],
    seed: [],
    sourceFailures: [],
    seedFailures: []
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('BootstrapCoordinator', () => {
  it('deduplicates identical records and rejects same-subject revision conflicts', async () => {
    const first = await makeBinding('peerA');
    const conflict = await makeBinding('peerA', { pair: first.pair });
    const anotherIdentity = await makeBinding('peerB');
    conflict.record = await signTransportBinding({
      ...first.record.binding,
      address_leases: first.record.binding.address_leases.map((lease) => ({
        ...lease,
        address: lease.address.replace('/ip4/192.0.2.1/', '/ip4/192.0.2.2/')
      }))
    }, first.pair.privateKey);
    const attempts: SignedTransportBinding[] = [];
    const accepted = new BootstrapCoordinator({
      namespace,
      loadCandidates: async () => sources(first.record, first.record, anotherIdentity.record),
      getConnectedPeers: () => [],
      getSelfFingerprint: () => undefined,
      isBlocked: () => false,
      attempt: async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    });
    await accepted.refresh();
    expect(attempts).toHaveLength(2);
    accepted.dispose();

    attempts.length = 0;
    const coordinator = new BootstrapCoordinator({
      namespace,
      loadCandidates: async () => sources(first.record, first.record, conflict.record),
      getConnectedPeers: () => [],
      getSelfFingerprint: () => undefined,
      isBlocked: () => false,
      attempt: async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    });

    await coordinator.refresh();
    expect(attempts).toEqual([]);
    coordinator.dispose();
  });

  it('selects the longest active lease across transport Peer IDs without comparing their revisions', async () => {
    const now = Date.now();
    const shortLease = await makeBinding('peerHighRevision', {
      revision: 100,
      expiresAt: now + 20_000
    });
    const longLease = await makeBinding('peerLowRevision', {
      pair: shortLease.pair,
      revision: 1,
      expiresAt: now + 50_000
    });
    const attempts: SignedTransportBinding[] = [];
    const coordinator = new BootstrapCoordinator({
      namespace,
      loadCandidates: async () => sources(shortLease.record, longLease.record),
      getConnectedPeers: () => [],
      getSelfFingerprint: () => undefined,
      isBlocked: () => false,
      attempt: async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    });

    await coordinator.refresh();
    expect(attempts.map(({ binding }) => binding.peer_id)).toEqual(['peerLowRevision']);
    coordinator.dispose();
  });

  it('breaks equal lease expiry by binding expiry, issued time, and then Peer ID', async () => {
    const base = Math.ceil(Date.now() / 1000) * 1000;
    const shared = await makeBinding('peerZ', {
      expiresAt: base + 100_000,
      issuedAt: base - 1_000,
      leaseExpiresAt: base + 60_000
    });
    const lexicallyEarlier = await makeBinding('peerA', {
      pair: shared.pair,
      expiresAt: base + 100_000,
      issuedAt: base - 5_000,
      leaseExpiresAt: base + 60_000
    });
    const tieWinner = await makeBinding('peerB', {
      pair: shared.pair,
      expiresAt: base + 100_000,
      issuedAt: base - 1_000,
      leaseExpiresAt: base + 60_000
    });
    const shorterBinding = await makeBinding('peerC', {
      pair: shared.pair,
      expiresAt: base + 90_000,
      issuedAt: base - 1_000,
      leaseExpiresAt: base + 60_000
    });
    const attempts: SignedTransportBinding[] = [];
    const coordinator = new BootstrapCoordinator({
      namespace,
      loadCandidates: async () => sources(shared.record, lexicallyEarlier.record, shorterBinding.record, tieWinner.record),
      getConnectedPeers: () => [],
      getSelfFingerprint: () => undefined,
      isBlocked: () => false,
      attempt: async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    });

    await coordinator.refresh();
    expect(attempts.map(({ binding }) => binding.peer_id)).toEqual(['peerB']);
    coordinator.dispose();
  });

  it('schedules several identities and filters expired, revoked, blocked, self, and malformed records', async () => {
    const allowed = await makeBinding('allowedPeer');
    const blocked = await makeBinding('blockedPeer');
    const self = await makeBinding('selfPeer');
    const expired = await makeBinding('expiredPeer');
    expired.record.binding.expires_at = timestamp(Date.now() - 10_000);
    expired.record.binding.address_leases[0].expires_at = timestamp(Date.now() - 10_000);
    const revoked = await makeBinding('revokedPeer', { revoked: true });
    const malformed = structuredClone(allowed.record);
    malformed.binding.mycelium_fingerprint = 'not-a-fingerprint';
    const otherAllowed = await makeBinding('otherPeer');
    const attempts: string[] = [];
    const coordinator = new BootstrapCoordinator({
      namespace,
      loadCandidates: async () => sources(
        allowed.record,
        blocked.record,
        self.record,
        expired.record,
        revoked.record,
        malformed,
        otherAllowed.record
      ),
      getConnectedPeers: () => [],
      getSelfFingerprint: () => self.fingerprint,
      isBlocked: (fingerprint) => fingerprint === blocked.fingerprint,
      attempt: async ({ binding }) => {
        attempts.push(binding.mycelium_fingerprint);
        return true;
      }
    });

    await coordinator.refresh();
    expect(attempts.sort()).toEqual([allowed.fingerprint, otherAllowed.fingerprint].sort());
    coordinator.dispose();
  });

  it('bounds concurrent attempts and limits candidates without source-order preference', async () => {
    const records = await Promise.all(['peerD', 'peerC', 'peerB', 'peerA'].map((peer) => makeBinding(peer)));
    let active = 0;
    let maximumActive = 0;
    let completed = 0;
    const allStarted = deferred<void>();
    const coordinator = new BootstrapCoordinator({
      namespace,
      maxCandidates: 3,
      maxConcurrentAttempts: 2,
      loadCandidates: async () => sources(...records.map(({ record }) => record)),
      getConnectedPeers: () => [],
      getSelfFingerprint: () => undefined,
      isBlocked: () => false,
      attempt: async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        if (++completed === 3) allStarted.resolve();
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return true;
      }
    });

    const refreshing = coordinator.refresh();
    await refreshing;
    await allStarted.promise;
    expect(maximumActive).toBe(2);
    expect(completed).toBe(3);
    coordinator.dispose();
  });

  it('applies per-identity exponential backoff and allows retry after the delay', async () => {
    const fixture = await makeBinding('retryPeer');
    let now = Date.now();
    let attempts = 0;
    const coordinator = new BootstrapCoordinator({
      namespace,
      loadCandidates: async () => sources(fixture.record),
      getConnectedPeers: () => [],
      getSelfFingerprint: () => undefined,
      isBlocked: () => false,
      now: () => now,
      backoffBaseMs: 100,
      backoffMaxMs: 400,
      attempt: async () => ++attempts > 1
    });

    await coordinator.refresh();
    await coordinator.refresh();
    expect(attempts).toBe(1);
    now += 100;
    await coordinator.refresh();
    expect(attempts).toBe(2);
    coordinator.dispose();
  });

  it('coalesces overlapping refreshes and prevents queued attempts after stop', async () => {
    const first = await makeBinding('firstPeer');
    const second = await makeBinding('secondPeer');
    const loadGate = deferred<BootstrapSourcesResult>();
    const attemptGate = deferred<boolean>();
    let loads = 0;
    const attempts: string[] = [];
    const coordinator = new BootstrapCoordinator({
      namespace,
      maxConcurrentAttempts: 1,
      loadCandidates: () => {
        loads += 1;
        return loadGate.promise;
      },
      getConnectedPeers: () => [],
      getSelfFingerprint: () => undefined,
      isBlocked: () => false,
      attempt: async ({ binding }) => {
        attempts.push(binding.peer_id);
        return attemptGate.promise;
      }
    });

    const refresh = coordinator.refresh();
    const overlapping = coordinator.refresh();
    expect(overlapping).toBe(refresh);
    loadGate.resolve(sources(first.record, second.record));
    await flushMicrotasks();
    expect(loads).toBe(1);
    expect(attempts).toHaveLength(1);
    coordinator.stop();
    attemptGate.resolve(false);
    await refresh;
    expect(attempts).toHaveLength(1);
    await coordinator.refresh();
    expect(loads).toBe(1);
  });

  it('uses cached records returned by the source loader during an outage', async () => {
    const cached = await makeBinding('cachedPeer');
    const attempts: string[] = [];
    const coordinator = new BootstrapCoordinator({
      namespace,
      loadCandidates: async () => ({
        ...sources(),
        sourceFailures: [{ source: 'offline', code: 'SOURCE_FETCH_FAILED', message: 'offline' }],
        cached: [cached.record]
      }),
      getConnectedPeers: () => [],
      getSelfFingerprint: () => undefined,
      isBlocked: () => false,
      attempt: async ({ binding }) => {
        attempts.push(binding.peer_id);
        return true;
      }
    });

    await coordinator.refresh();
    expect(attempts).toEqual(['cachedPeer']);
    coordinator.dispose();
  });
});
