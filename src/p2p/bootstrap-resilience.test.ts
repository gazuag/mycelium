import { webcrypto } from 'node:crypto';
import 'fake-indexeddb/auto';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { afterEach, describe, expect, it } from 'vitest';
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
import { BootstrapCoordinator } from './bootstrap-coordinator';
import { selectShareableBootstrapIntroductions } from './peer-introductions';
import {
  fetchBootstrapSources,
  type BootstrapFetch
} from '../services/bootstrap-sources';
import { importManualBootstrapBinding } from '../services/manual-bootstrap-bindings';
import { TransportBindingCache } from '../services/transport-binding-discovery';
import { addTransportBindingSourceObservation, loadTransportBindingRecord } from '../storage/transport-binding-revisions';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

const NAMESPACE = 'mycelium:stage7-resilience';
const NOW = Math.floor(Date.now() / 1000) * 1000;
const DATABASE_NAME = 'mycelium_transport_binding_revisions';
const CERTHASH = 'uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A';

function timestamp(value: number): string {
  return new Date(Math.floor(value / 1000) * 1000).toISOString().slice(0, 19) + 'Z';
}

function response(value: unknown, status = 200) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return {
    status,
    ok: status >= 200 && status < 300,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  };
}

function envelope(records: readonly SignedTransportBinding[]) {
  return {
    type: 'MYCELIUM_TRANSPORT_BINDING_LIST',
    schema_version: 1,
    network_namespace: NAMESPACE,
    records
  };
}

async function clearDatabase(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DATABASE_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Transport-binding database deletion was blocked'));
  });
}

async function makeFixture(peerLabel: string, expiresAt = NOW + 60 * 60_000) {
  const identity = await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(identity.publicKey);
  const privateKey = await exportPrivateKey(identity.privateKey);
  const transportKey = await generateKeyPair('Ed25519');
  const peerId = peerIdFromPrivateKey(transportKey).toString();
  const fingerprint = await transportBindingFingerprint(publicKey);

  const makeRecord = async (
    revision = 0,
    address?: string,
    recordExpiresAt = expiresAt,
    revoked = false
  ): Promise<SignedTransportBinding> => signTransportBinding({
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: NAMESPACE,
    mycelium_public_key: publicKey,
    mycelium_fingerprint: fingerprint,
    peer_id: peerId,
    transport_key_type: 'libp2p-ed25519',
    revision,
    issued_at: timestamp(NOW - 60_000),
    expires_at: timestamp(recordExpiresAt),
    revoked,
    address_leases: revoked ? [] : [{
      type: 'multiaddr',
      address: address
        ?? `/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/${CERTHASH}/p2p/${peerId}`,
      expires_at: timestamp(recordExpiresAt)
    }]
  }, privateKey);

  return { peerLabel, fingerprint, peerId, makeRecord };
}

function createCoordinator(
  loadCandidates: () => ReturnType<typeof fetchBootstrapSources>,
  attempt: (candidate: SignedTransportBinding) => Promise<boolean>,
  getConnectedPeers: () => readonly string[] = () => []
): BootstrapCoordinator {
  return new BootstrapCoordinator({
    namespace: NAMESPACE,
    loadCandidates,
    getConnectedPeers,
    getSelfFingerprint: () => undefined,
    isBlocked: () => false,
    now: () => NOW,
    attempt
  });
}

async function fetchFrom(
  endpoints: readonly string[],
  fetch: BootstrapFetch
) {
  return fetchBootstrapSources({
    namespace: NAMESPACE,
    endpoints,
    fetch,
    now: NOW,
    timeoutMs: 100
  });
}

afterEach(async () => {
  await clearDatabase();
});

describe('Stage 7 bootstrap resilience', () => {
  it('verifies a cold-start record, persists it by subject fingerprint, and attempts it', async () => {
    const fixture = await makeFixture('cold-start');
    const record = await fixture.makeRecord();
    const result = await fetchFrom(
      ['https://healthy.example/list'],
      async () => response(envelope([record]))
    );
    const stored = await loadTransportBindingRecord(NAMESPACE, fixture.fingerprint, fixture.peerId);
    const attempts: SignedTransportBinding[] = [];
    const coordinator = createCoordinator(
      async () => result,
      async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    );

    await coordinator.refresh();
    coordinator.dispose();

    expect(result.fetched).toEqual([record]);
    expect(stored?.fingerprint).toBe(fixture.fingerprint);
    expect(stored?.record).toEqual(record);
    expect(attempts).toEqual([record]);
  });

  it('retains the first successful record and attempts its cache copy after source outage', async () => {
    const fixture = await makeFixture('outage');
    const record = await fixture.makeRecord();
    await fetchFrom(['https://source.example/list'], async () => response(envelope([record])));

    const outage = await fetchFrom(
      ['https://source.example/list'],
      async () => response({}, 503)
    );
    const attempts: SignedTransportBinding[] = [];
    const coordinator = createCoordinator(
      async () => outage,
      async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    );

    await coordinator.refresh();
    coordinator.dispose();

    expect(outage.fetched).toEqual([]);
    expect(outage.cached).toEqual([record]);
    expect(attempts).toEqual([record]);
  });

  it('restarts from IndexedDB with all sources unavailable and attempts the record once', async () => {
    const fixture = await makeFixture('restart');
    const record = await fixture.makeRecord();
    await fetchFrom(['https://source.example/list'], async () => response(envelope([record])));

    const restartResult = await fetchFrom(
      ['https://offline-a.example/list', 'https://offline-b.example/list'],
      async () => response({}, 503)
    );
    const attempts: SignedTransportBinding[] = [];
    const freshCoordinator = createCoordinator(
      async () => restartResult,
      async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    );

    await freshCoordinator.refresh();
    freshCoordinator.dispose();

    expect(restartResult.sourceFailures).toHaveLength(2);
    expect(restartResult.cached).toEqual([record]);
    expect(attempts).toEqual([record]);
  });

  it('keeps a valid cached candidate when a source returns an empty response', async () => {
    const fixture = await makeFixture('censored');
    const record = await fixture.makeRecord();
    await fetchFrom(['https://source.example/list'], async () => response(envelope([record])));

    const censored = await fetchFrom(
      ['https://source.example/list'],
      async () => response(envelope([]))
    );
    const attempts: SignedTransportBinding[] = [];
    const coordinator = createCoordinator(
      async () => censored,
      async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    );

    await coordinator.refresh();
    coordinator.dispose();

    expect(censored.fetched).toEqual([]);
    expect(censored.cached).toEqual([record]);
    expect(attempts).toEqual([record]);
  });

  it('keeps manual and introduced cache records as candidates but excludes both from sharing', async () => {
    const manual = await makeFixture('manual');
    const introduced = await makeFixture('introduced');
    const manualRecord = await manual.makeRecord();
    const introducedRecord = await introduced.makeRecord();
    await importManualBootstrapBinding(JSON.stringify(manualRecord), { namespace: NAMESPACE, now: NOW });
    await new TransportBindingCache(NAMESPACE, introduced.fingerprint).apply([introducedRecord], NOW);
    await addTransportBindingSourceObservation(
      NAMESPACE,
      introduced.fingerprint,
      introduced.peerId,
      { source: 'peer-intro:local-test', observedAt: new Date(NOW).toISOString() },
      NOW
    );

    const candidates = await fetchBootstrapSources({
      namespace: NAMESPACE,
      endpoints: [],
      fetch: async () => { throw new Error('No external source is configured'); },
      now: NOW
    });
    const attempts: SignedTransportBinding[] = [];
    const coordinator = createCoordinator(
      async () => candidates,
      async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    );

    await coordinator.refresh();
    coordinator.dispose();

    expect(candidates.cached.map(({ binding }) => binding.mycelium_fingerprint).sort())
      .toEqual([manual.fingerprint, introduced.fingerprint].sort());
    expect(attempts.map(({ binding }) => binding.mycelium_fingerprint).sort())
      .toEqual([manual.fingerprint, introduced.fingerprint].sort());
    expect(selectShareableBootstrapIntroductions(candidates, NOW)).toEqual([]);
  });

  it('rejects expired, stale, and conflicting source records without replacing cached records', async () => {
    const expired = await makeFixture('expired');
    const stale = await makeFixture('stale');
    const conflict = await makeFixture('conflict');
    const expiredPreviousRecord = await expired.makeRecord(1);
    const stalePreviousRecord = await stale.makeRecord(1);
    const conflictPreviousRecord = await conflict.makeRecord(1);
    await fetchFrom(['https://expired-previous.example/list'], async () => response(envelope([expiredPreviousRecord])));
    await fetchFrom(['https://stale-previous.example/list'], async () => response(envelope([stalePreviousRecord])));
    await fetchFrom(['https://conflict-previous.example/list'], async () => response(envelope([conflictPreviousRecord])));

    const expiredRecord = await expired.makeRecord(2, undefined, NOW - 1_000);
    const staleRecord = await stale.makeRecord(0);
    const conflictRecord = await conflict.makeRecord(2);
    const equivocation = await conflict.makeRecord(
      2,
      `/ip4/9.9.9.9/udp/41000/webrtc-direct/certhash/${CERTHASH}/p2p/${conflict.peerId}`
    );
    const recordsByUrl = new Map<string, SignedTransportBinding[]>([
      ['https://stale.example/list', [staleRecord]],
      ['https://expired.example/list', [expiredRecord]],
      ['https://conflict-a.example/list', [conflictRecord, equivocation]]
    ]);
    const result = await fetchFrom(
      [...recordsByUrl.keys()],
      async (url) => response(envelope(recordsByUrl.get(url) ?? []))
    );
    const attempts: SignedTransportBinding[] = [];
    const coordinator = createCoordinator(
      async () => result,
      async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    );

    await coordinator.refresh();
    coordinator.dispose();

    const previousRecords = [expiredPreviousRecord, stalePreviousRecord, conflictPreviousRecord]
      .sort((left, right) => left.binding.mycelium_fingerprint.localeCompare(right.binding.mycelium_fingerprint));
    expect(result.fetched).toEqual([]);
    expect(result.cached).toEqual(previousRecords);
    expect(result.sourceFailures.length).toBeGreaterThanOrEqual(3);
    expect(attempts).toEqual(previousRecords);
    expect(attempts).not.toContain(staleRecord);
    expect(attempts).not.toContain(expiredRecord);
    expect(attempts).not.toContain(conflictRecord);
    expect(attempts).not.toContain(equivocation);
  });

  it('accepts a valid higher-revision revocation tombstone and never attempts the revoked record', async () => {
    const fixture = await makeFixture('revocation');
    const previousRecord = await fixture.makeRecord(1);
    await fetchFrom(['https://previous.example/list'], async () => response(envelope([previousRecord])));

    const revokedRecord = await fixture.makeRecord(2, undefined, NOW + 60 * 60_000, true);
    const result = await fetchFrom(
      ['https://revocation.example/list'],
      async () => response(envelope([revokedRecord]))
    );
    const stored = await loadTransportBindingRecord(NAMESPACE, fixture.fingerprint, fixture.peerId);
    const attempts: SignedTransportBinding[] = [];
    const coordinator = createCoordinator(
      async () => result,
      async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    );

    await coordinator.refresh();
    coordinator.dispose();

    expect(result.fetched).toEqual([revokedRecord]);
    expect(result.cached).toEqual([]);
    expect(stored?.revision).toBe(revokedRecord.binding.revision);
    expect(attempts).toEqual([]);
    expect(attempts).not.toContain(revokedRecord);
  });

  it('isolates mirror disagreement without replacing the last valid cached record', async () => {
    const fixture = await makeFixture('mirror-disagreement');
    const record = await fixture.makeRecord();
    await fetchFrom(['https://first.example/list'], async () => response(envelope([record])));
    const disagreement = await fixture.makeRecord(
      0,
      `/ip4/9.9.9.9/udp/41000/webrtc-direct/certhash/${CERTHASH}/p2p/${fixture.peerId}`
    );
    const mirrors = await fetchFrom(
      ['https://first.example/list', 'https://second.example/list'],
      async (url) => response(envelope([url.includes('second') ? disagreement : record]))
    );
    const attempts: SignedTransportBinding[] = [];
    const coordinator = createCoordinator(
      async () => mirrors,
      async (candidate) => {
        attempts.push(candidate);
        return true;
      }
    );

    await coordinator.refresh();
    coordinator.dispose();

    expect(mirrors.fetched).toEqual([]);
    expect(mirrors.sourceFailures.length).toBeGreaterThan(0);
    expect(mirrors.cached).toEqual([record]);
    expect(attempts).toEqual([record]);
  });

  it('does not disturb an active direct session when later source refreshes fail', async () => {
    const fixture = await makeFixture('active-session');
    const record = await fixture.makeRecord();
    const activeSessions = new Set<string>();
    let loads = 0;
    const successfulFetch = async () => fetchFrom(
      ['https://source.example/list'],
      async () => response(envelope([record]))
    );
    const firstResult = await successfulFetch();
    const coordinator = createCoordinator(
      async () => {
        loads += 1;
        if (loads === 1) return firstResult;
        if (loads === 2) {
          return fetchFrom(['https://source.example/list'], async () => response({}, 503));
        }
        throw new Error('Local refresh failed');
      },
      async (candidate) => {
        activeSessions.add(candidate.binding.mycelium_fingerprint);
        return true;
      },
      () => [...activeSessions]
    );

    await coordinator.refresh();
    await coordinator.refresh();
    await expect(coordinator.refresh()).rejects.toThrow('Local refresh failed');
    coordinator.dispose();

    expect(activeSessions.has(fixture.fingerprint)).toBe(true);
    expect(loads).toBe(3);
  });
});
