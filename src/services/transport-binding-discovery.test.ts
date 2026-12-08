import { webcrypto } from 'node:crypto';
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exportPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair
} from '../crypto/identity';
import {
  signTransportBinding,
  transportBindingFingerprint,
  verifyTransportBinding,
  type SignedTransportBinding,
  type TransportBinding
} from '../crypto/transport-binding';
import {
  getTransportBindings,
  handleTransportBindingResult,
  loadCachedTransportBindings,
  loadCachedTransportBindingsForNamespace,
  publishTransportBinding,
  TransportBindingCache
} from './transport-binding-discovery';
import {
  addTransportBindingSourceObservation,
  advanceTransportBindingRevisions,
  loadTransportBindingHighestRevision,
  loadTransportBindingRecords,
  loadTransportBindingRecordsForNamespace,
  MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE,
  MAX_TRANSPORT_BINDING_RECORDS_PER_NAMESPACE,
  MAX_TRANSPORT_BINDING_SOURCE_OBSERVATIONS
} from '../storage/transport-binding-revisions';
import * as transportBindingRevisionStorage from '../storage/transport-binding-revisions';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

let fixtureIndex = 0;

async function makeBinding(
  namespace: string,
  peerId: string,
  revision = 0,
  revoked = false,
  pair?: CryptoKeyPair,
  privateKey?: string | CryptoKey
): Promise<{ record: SignedTransportBinding; pair: CryptoKeyPair; fingerprint: string }> {
  const signingPair = pair ?? await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(signingPair.publicKey);
  const fingerprint = await transportBindingFingerprint(publicKey);
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000);
  const expires = new Date(issued.getTime() + 10 * 60 * 1000);
  const timestamp = (value: Date) => value.toISOString().slice(0, 19) + 'Z';
  const binding: TransportBinding = {
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: namespace,
    mycelium_public_key: publicKey,
    mycelium_fingerprint: fingerprint,
    peer_id: peerId,
    transport_key_type: 'libp2p-ed25519',
    revision,
    issued_at: timestamp(issued),
    expires_at: timestamp(expires),
    revoked,
    address_leases: revoked ? [] : [{
      type: 'multiaddr',
      address: `/ip4/192.0.2.1/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${peerId}`,
      expires_at: timestamp(new Date(expires.getTime() - 1000))
    }]
  };
  return {
    record: await signTransportBinding(binding, privateKey ?? signingPair.privateKey),
    pair: signingPair,
    fingerprint
  };
}

function freshNamespace(): string {
  fixtureIndex += 1;
  return `mycelium:test:${fixtureIndex}`;
}

async function changeStoredNamespace(namespace: string, fingerprint: string, peerId: string): Promise<void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('mycelium_transport_binding_revisions', 3);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction('highest_seen_revisions', 'readwrite');
    const store = transaction.objectStore('highest_seen_revisions');
    const request = store.get(JSON.stringify([namespace, fingerprint, peerId]));
    request.onsuccess = () => {
      store.put({ ...request.result, namespace: `${namespace}:corrupted` });
    };
    request.onerror = () => transaction.abort();
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not alter stored test row'));
    };
  });
}

async function loadRawTransportBindingRows(namespace: string, fingerprint: string): Promise<Record<string, unknown>[]> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('mycelium_transport_binding_revisions', 3);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('highest_seen_revisions', 'readonly');
    const request = transaction.objectStore('highest_seen_revisions')
      .index('namespace_fingerprint')
      .getAll(IDBKeyRange.only([namespace, fingerprint]));
    let rows: Record<string, unknown>[] = [];
    request.onsuccess = () => {
      rows = request.result as Record<string, unknown>[];
    };
    request.onerror = () => {
      database.close();
      reject(request.error);
    };
    transaction.oncomplete = () => {
      database.close();
      resolve(rows);
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not read raw test rows'));
    };
  });
}

describe('transport-binding signing and discovery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('signs and verifies contract records using 64-byte P1363 signatures', async () => {
    const namespace = freshNamespace();
    const { record, fingerprint } = await makeBinding(namespace, 'peerDeviceA');
    expect(atob(record.signature)).toHaveLength(64);
    await expect(verifyTransportBinding(record, {
      namespace,
      highestSeenRevision: -1
    })).resolves.toEqual(record);

    await expect(verifyTransportBinding({
      ...record,
      binding: { ...record.binding, revision: 1 }
    }, { namespace, highestSeenRevision: -1 })).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });
    expect(fingerprint).toBe(record.binding.mycelium_fingerprint);
  });

  it('applies address policy during binding verification without changing signature invariants', async () => {
    const namespace = freshNamespace();
    const fixture = await makeBinding(namespace, 'peerDeviceA');
    const privateAddress = `/ip4/192.168.1.10/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/peerDeviceA`;
    const privateRecord = await signTransportBinding({
      ...fixture.record.binding,
      address_leases: [{
        ...fixture.record.binding.address_leases[0],
        address: privateAddress
      }]
    }, fixture.pair.privateKey);
    await expect(verifyTransportBinding(privateRecord, {
      namespace,
      highestSeenRevision: -1,
      addressPolicy: 'any'
    })).resolves.toEqual(privateRecord);
    await expect(verifyTransportBinding(privateRecord, {
      namespace,
      highestSeenRevision: -1,
      addressPolicy: 'public'
    })).rejects.toMatchObject({ code: 'ADDRESS_POLICY' });
    await expect(verifyTransportBinding(privateRecord, {
      namespace,
      highestSeenRevision: -1,
      addressPolicy: 'local'
    })).resolves.toEqual(privateRecord);

    await expect(verifyTransportBinding({
      ...fixture.record,
      binding: {
        ...fixture.record.binding,
        address_leases: fixture.record.binding.address_leases.map((lease) => ({
          ...lease,
          address: `/ip4/8.8.8.8/udp/41000/webrtc/p2p/peerDeviceA`
        }))
      }
    }, { namespace, highestSeenRevision: -1 })).rejects.toMatchObject({ code: 'INVALID_ADDRESS' });
    await expect(verifyTransportBinding({
      ...fixture.record,
      binding: {
        ...fixture.record.binding,
        mycelium_fingerprint: '00:00:00:00:00:00:00:00'
      }
    }, { namespace, highestSeenRevision: -1 })).rejects.toMatchObject({ code: 'FINGERPRINT_MISMATCH' });

    await expect(verifyTransportBinding(fixture.record, {
      namespace,
      highestSeenRevision: -1,
      now: Date.parse(fixture.record.binding.expires_at) + 1
    })).rejects.toMatchObject({ code: 'EXPIRED_OR_INVALID_LIFETIME' });
    await expect(verifyTransportBinding({
      ...fixture.record,
      binding: {
        ...fixture.record.binding,
        address_leases: fixture.record.binding.address_leases.map((lease) => ({
          ...lease,
          expires_at: fixture.record.binding.issued_at
        }))
      }
    }, { namespace, highestSeenRevision: -1 })).rejects.toMatchObject({ code: 'EXPIRED_ADDRESS_LEASE' });
  });

  it('signs with the exported base64 private key', async () => {
    const namespace = freshNamespace();
    const signingPair = await generateIdentityKeyPair();
    const privateKey = await exportPrivateKey(signingPair.privateKey);
    const { record } = await makeBinding(namespace, 'peerDeviceA', 0, false, signingPair, privateKey);

    expect(atob(record.signature)).toHaveLength(64);
    await expect(verifyTransportBinding(record, {
      namespace,
      highestSeenRevision: -1
    })).resolves.toEqual(record);
  });

  it('uses persistent per-peer revisions and revokes only the matching device', async () => {
    const namespace = freshNamespace();
    const first = await makeBinding(namespace, 'peerDeviceA');
    const second = await makeBinding(namespace, 'peerDeviceB', 0, false, first.pair);
    const cache = new TransportBindingCache(namespace, first.fingerprint);
    await cache.apply([first.record, second.record]);
    await cache.apply([first.record]);
    const changedAtSameRevision = await makeBinding(namespace, 'peerDeviceA', 0, false, first.pair);
    await expect(cache.apply([changedAtSameRevision.record])).rejects.toMatchObject({
      code: 'STALE_REVISION'
    });
    expect(cache.dialableRecords.map(({ binding }) => binding.peer_id)).toEqual([
      'peerDeviceA', 'peerDeviceB'
    ]);

    const revoked = await makeBinding(namespace, 'peerDeviceA', 1, true, first.pair);
    await cache.apply([revoked.record]);
    expect(cache.dialableRecords.map(({ binding }) => binding.peer_id)).toEqual(['peerDeviceB']);

    const reloaded = new TransportBindingCache(namespace, first.fingerprint);
    await expect(reloaded.apply([first.record])).rejects.toThrow('not newer than the stored revision');
    await expect(reloaded.apply([second.record])).resolves.toBeUndefined();
    const anotherDeviceRevisionOne = await makeBinding(namespace, 'peerDeviceB', 1, false, first.pair);
    await expect(reloaded.apply([anotherDeviceRevisionOne.record])).resolves.toBeUndefined();
  });

  it('does not advance any revision when one record in a result fails verification', async () => {
    const namespace = freshNamespace();
    const first = await makeBinding(namespace, 'peerDeviceA');
    const second = await makeBinding(namespace, 'peerDeviceB', 0, false, first.pair);
    const invalid = {
      ...second.record,
      signature: first.record.signature
    };
    const cache = new TransportBindingCache(namespace, first.fingerprint);
    await expect(cache.apply([first.record, invalid])).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });
    await expect(cache.apply([first.record])).resolves.toBeUndefined();
  });

  it('correlates GET and PUBLISH result messages and persists successful publication revision', async () => {
    const namespace = freshNamespace();
    const fixture = await makeBinding(namespace, 'peerDeviceA');
    const socket = {
      readyState: 1,
      send: vi.fn()
    } as unknown as WebSocket & { send: ReturnType<typeof vi.fn> };

    const getPromise = getTransportBindings(socket, namespace, fixture.fingerprint);
    const getRequest = JSON.parse(socket.send.mock.calls[0][0]);
    expect(getRequest.type).toBe('TRANSPORT_BINDING_GET');
    expect(handleTransportBindingResult({
      type: 'TRANSPORT_BINDING_RESULT',
      request_id: getRequest.request_id,
      ok: true,
      records: [fixture.record]
    })).toBe(true);
    await expect(getPromise).resolves.toEqual([fixture.record]);

    const publishFixture = await makeBinding(namespace, 'peerDeviceB', 0, false, fixture.pair);
    const publishPromise = publishTransportBinding(socket, publishFixture.record);
    for (let attempt = 0; socket.send.mock.calls.length < 2 && attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(socket.send).toHaveBeenCalledTimes(2);
    const publishRequest = JSON.parse(socket.send.mock.calls[1][0]);
    expect(publishRequest.type).toBe('TRANSPORT_BINDING_PUBLISH');
    expect(handleTransportBindingResult({
      type: 'TRANSPORT_BINDING_RESULT',
      request_id: publishRequest.request_id,
      ok: true,
      revision: 0
    })).toBe(true);
    await expect(publishPromise).resolves.toBe(0);
    await expect(publishTransportBinding(socket, publishFixture.record)).resolves.toBe(0);
  });

  it('enumerates persisted records across peers and isolates namespace and fingerprint', async () => {
    const namespace = freshNamespace();
    const first = await makeBinding(namespace, 'peerDeviceA');
    const second = await makeBinding(namespace, 'peerDeviceB', 0, false, first.pair);
    const otherIdentity = await makeBinding(namespace, 'peerDeviceC');
    const otherNamespace = await makeBinding(freshNamespace(), 'peerDeviceD', 0, false, first.pair);
    const cache = new TransportBindingCache(namespace, first.fingerprint);
    await cache.apply([first.record, second.record]);
    await new TransportBindingCache(namespace, otherIdentity.fingerprint).apply([otherIdentity.record]);
    await new TransportBindingCache(otherNamespace.record.binding.network_namespace, first.fingerprint)
      .apply([otherNamespace.record]);

    const rows = await loadTransportBindingRecords(namespace, first.fingerprint);
    expect(rows.map(({ peerId }) => peerId)).toEqual(['peerDeviceA', 'peerDeviceB']);
    expect((await loadCachedTransportBindings(namespace, first.fingerprint))
      .map(({ binding }) => binding.peer_id)).toEqual(['peerDeviceA', 'peerDeviceB']);
    expect(await loadTransportBindingRecords(namespace, otherIdentity.fingerprint)).toHaveLength(1);
    expect(await loadTransportBindingRecords(otherNamespace.record.binding.network_namespace, first.fingerprint))
      .toHaveLength(1);

    const detached = await loadTransportBindingRecords(namespace, first.fingerprint);
    (detached[0].record as SignedTransportBinding).signature = 'changed';
    expect((await loadTransportBindingRecords(namespace, first.fingerprint))[0].record)
      .toEqual(first.record);
  });

  it('enumerates and re-verifies cached bindings across identities within one namespace', async () => {
    const namespace = freshNamespace();
    const first = await makeBinding(namespace, 'peerDeviceA');
    const second = await makeBinding(namespace, 'peerDeviceB');
    const otherNamespace = await makeBinding(freshNamespace(), 'peerDeviceC', 0, false, first.pair);
    await new TransportBindingCache(namespace, first.fingerprint).apply([first.record]);
    await new TransportBindingCache(namespace, second.fingerprint).apply([second.record]);
    await new TransportBindingCache(otherNamespace.record.binding.network_namespace, first.fingerprint)
      .apply([otherNamespace.record]);

    await expect(loadCachedTransportBindingsForNamespace(namespace))
      .resolves.toEqual([first.record, second.record].sort((left, right) => (
        left.binding.mycelium_fingerprint.localeCompare(right.binding.mycelium_fingerprint)
      )));
    await expect(loadCachedTransportBindingsForNamespace(otherNamespace.record.binding.network_namespace))
      .resolves.toEqual([otherNamespace.record]);
    expect(await loadTransportBindingRecordsForNamespace(namespace)).toHaveLength(2);
    expect(await loadCachedTransportBindings(namespace, first.fingerprint)).toEqual([first.record]);
  });

  it('caps namespace enumeration deterministically before cache verification', async () => {
    const namespace = freshNamespace();
    await loadTransportBindingRecordsForNamespace(namespace);
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('mycelium_transport_binding_revisions', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('highest_seen_revisions', 'readwrite');
      const store = transaction.objectStore('highest_seen_revisions');
      for (let index = 0; index < MAX_TRANSPORT_BINDING_RECORDS_PER_NAMESPACE + 1; index += 1) {
        const fingerprint = `01:02:03:04:05:06:${(index >> 8).toString(16).padStart(2, '0')}:${(index & 0xff).toString(16).padStart(2, '0')}`;
        const peerId = `peer-${index.toString().padStart(4, '0')}`;
        store.put({
          key: JSON.stringify([namespace, fingerprint, peerId]),
          namespace,
          fingerprint,
          peerId,
          revision: 0
        });
      }
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
      transaction.onabort = transaction.onerror = () => {
        database.close();
        reject(transaction.error ?? new Error('Could not seed namespace cap test rows'));
      };
    });

    const rows = await loadTransportBindingRecordsForNamespace(namespace, 1000);
    expect(rows).toHaveLength(MAX_TRANSPORT_BINDING_RECORDS_PER_NAMESPACE);
    expect(rows).toEqual([...rows].sort((left, right) => left.fingerprint.localeCompare(right.fingerprint)
      || left.peerId.localeCompare(right.peerId)));
    await expect(loadCachedTransportBindingsForNamespace(namespace, undefined, 1000)).resolves.toEqual([]);
  });

  it('re-verifies persisted records and safely skips tampered or malformed rows', async () => {
    const namespace = freshNamespace();
    const valid = await makeBinding(namespace, 'peerDeviceA');
    const tampered = await makeBinding(namespace, 'peerDeviceB', 0, false, valid.pair);
    await new TransportBindingCache(namespace, valid.fingerprint).apply([valid.record]);
    await advanceTransportBindingRevisions([
      {
        namespace,
        fingerprint: valid.fingerprint,
        peerId: 'peerDeviceB',
        revision: 0,
        expectedRevision: -1,
        record: { ...tampered.record, signature: valid.record.signature }
      },
      {
        namespace,
        fingerprint: valid.fingerprint,
        peerId: 'peerDeviceC',
        revision: 0,
        expectedRevision: -1,
        record: 'not a signed binding'
      }
    ]);

    await expect(loadCachedTransportBindings(namespace, valid.fingerprint))
      .resolves.toEqual([valid.record]);
    expect(await loadTransportBindingHighestRevision(namespace, valid.fingerprint, 'peerDeviceB')).toBe(0);
    expect((await loadTransportBindingRecords(namespace, valid.fingerprint))
      .find(({ peerId }) => peerId === 'peerDeviceB')?.record).toBeUndefined();
  });

  it('returns valid cached rows when pruning an invalid row fails', async () => {
    const namespace = freshNamespace();
    const valid = await makeBinding(namespace, 'peerDeviceA');
    await advanceTransportBindingRevisions([
      {
        namespace,
        fingerprint: valid.fingerprint,
        peerId: 'peerDeviceA',
        revision: 0,
        expectedRevision: -1,
        record: valid.record
      },
      {
        namespace,
        fingerprint: valid.fingerprint,
        peerId: 'peerDeviceB',
        revision: 0,
        expectedRevision: -1,
        record: 'not a signed binding'
      }
    ]);
    const cleanup = vi.spyOn(transportBindingRevisionStorage, 'clearTransportBindingRecordPayload')
      .mockRejectedValue(new Error('simulated storage cleanup failure'));

    await expect(loadCachedTransportBindings(namespace, valid.fingerprint)).resolves.toEqual([valid.record]);
    expect(cleanup).toHaveBeenCalledWith(namespace, valid.fingerprint, 'peerDeviceB', 0);
  });

  it('filters revoked and expired cache entries without lowering their revision heads', async () => {
    const namespace = freshNamespace();
    const leaseExpired = await makeBinding(namespace, 'peerDeviceA');
    const bindingNamespace = freshNamespace();
    const bindingExpired = await makeBinding(bindingNamespace, 'peerDeviceB', 0, false, leaseExpired.pair);
    const revoked = await makeBinding(namespace, 'peerDeviceC', 0, true, leaseExpired.pair);
    await new TransportBindingCache(namespace, leaseExpired.fingerprint)
      .apply([leaseExpired.record, revoked.record]);
    await new TransportBindingCache(bindingNamespace, leaseExpired.fingerprint).apply([bindingExpired.record]);

    await expect(loadCachedTransportBindings(namespace, leaseExpired.fingerprint))
      .resolves.toEqual([leaseExpired.record]);
    const afterLeaseExpiry = Date.parse(leaseExpired.record.binding.expires_at) - 500;
    await expect(loadCachedTransportBindings(namespace, leaseExpired.fingerprint, afterLeaseExpiry))
      .resolves.toEqual([]);
    await expect(loadCachedTransportBindings(
      bindingNamespace,
      leaseExpired.fingerprint,
      Date.parse(bindingExpired.record.binding.expires_at) + 1
    )).resolves.toEqual([]);
    expect(await loadTransportBindingHighestRevision(namespace, leaseExpired.fingerprint, 'peerDeviceA')).toBe(0);
    expect(await loadTransportBindingHighestRevision(bindingNamespace, leaseExpired.fingerprint, 'peerDeviceB')).toBe(0);
    expect(await loadTransportBindingHighestRevision(namespace, leaseExpired.fingerprint, 'peerDeviceC')).toBe(0);
    expect((await loadTransportBindingRecords(namespace, leaseExpired.fingerprint))
      .every(({ record }) => record === undefined)).toBe(true);
    expect((await loadTransportBindingRecords(bindingNamespace, leaseExpired.fingerprint))[0].record).toBeUndefined();
    await expect(new TransportBindingCache(namespace, leaseExpired.fingerprint).apply([leaseExpired.record]))
      .rejects.toThrow('not newer than the stored revision');
  });

  it('bounds records and source observations while retaining revision heads at capacity', async () => {
    const namespace = freshNamespace();
    const fingerprint = '01:02:03:04:05:06:07:08';
    await advanceTransportBindingRevisions(Array.from(
      { length: MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE },
      (_, index) => ({
        namespace,
        fingerprint,
        peerId: `peer${index.toString().padStart(3, '0')}`,
        revision: 0,
        expectedRevision: -1
      })
    ));
    await expect(advanceTransportBindingRevisions([{
      namespace,
      fingerprint,
      peerId: 'peer-over-capacity',
      revision: 0,
      expectedRevision: -1
    }])).rejects.toThrow('capacity');
    const rows = await loadTransportBindingRecords(namespace, fingerprint, 1000);
    expect(rows).toHaveLength(MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE);

    const first = rows[0];
    const baseTime = Date.now();
    for (let index = 0; index < MAX_TRANSPORT_BINDING_SOURCE_OBSERVATIONS + 2; index += 1) {
      await addTransportBindingSourceObservation(namespace, fingerprint, first.peerId, {
        source: `source-${index}`,
        observedAt: new Date(baseTime + index).toISOString()
      }, baseTime + index);
    }
    const withObservations = await loadTransportBindingRecords(namespace, fingerprint);
    expect(withObservations.find(({ peerId }) => peerId === first.peerId)?.sourceObservations)
      .toHaveLength(MAX_TRANSPORT_BINDING_SOURCE_OBSERVATIONS);
    await expect(addTransportBindingSourceObservation(namespace, fingerprint, first.peerId, {
      source: 'x'.repeat(65),
      observedAt: new Date(baseTime).toISOString()
    }, baseTime)).rejects.toThrow('invalid');
    await expect(addTransportBindingSourceObservation(namespace, fingerprint, first.peerId, {
      source: 'expired-source',
      observedAt: new Date(baseTime - 31 * 24 * 60 * 60 * 1000).toISOString()
    }, baseTime)).rejects.toThrow('retention');
  });

  it('prunes legacy payload overflow without deleting revision heads or exceeding the cap on updates', async () => {
    const namespace = freshNamespace();
    const fingerprint = '01:02:03:04:05:06:07:08';
    const legacyRowCount = MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE + 7;
    await loadTransportBindingRecords(namespace, fingerprint);
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('mycelium_transport_binding_revisions', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('highest_seen_revisions', 'readwrite');
      const store = transaction.objectStore('highest_seen_revisions');
      for (let index = 0; index < legacyRowCount; index += 1) {
        const peerId = `legacy-peer-${index.toString().padStart(3, '0')}`;
        store.put({
          key: JSON.stringify([namespace, fingerprint, peerId]),
          namespace,
          fingerprint,
          peerId,
          revision: index,
          record: { legacy: index },
          sourceObservations: [{ source: 'legacy', observedAt: new Date().toISOString() }]
        });
      }
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
      transaction.onabort = transaction.onerror = () => {
        database.close();
        reject(transaction.error ?? new Error('Could not seed legacy test rows'));
      };
    });

    expect(await loadTransportBindingRecords(namespace, fingerprint, 1)).toHaveLength(1);
    expect(await loadTransportBindingRecords(namespace, fingerprint)).toHaveLength(
      MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE
    );
    let storedRows = await loadRawTransportBindingRows(namespace, fingerprint);
    expect(storedRows).toHaveLength(legacyRowCount);
    expect(storedRows.map(({ revision }) => revision).sort((left, right) => Number(left) - Number(right)))
      .toEqual(Array.from({ length: legacyRowCount }, (_, index) => index));
    expect(storedRows.filter(({ record }) => record !== undefined)).toHaveLength(
      MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE
    );
    expect(storedRows.filter(({ record }) => record === undefined)
      .every(({ sourceObservations }) => Array.isArray(sourceObservations) && sourceObservations.length === 0))
      .toBe(true);

    const updatedPeerId = `legacy-peer-${(legacyRowCount - 1).toString().padStart(3, '0')}`;
    expect(await loadTransportBindingHighestRevision(namespace, fingerprint, updatedPeerId))
      .toBe(legacyRowCount - 1);
    await advanceTransportBindingRevisions([{
      namespace,
      fingerprint,
      peerId: updatedPeerId,
      revision: legacyRowCount,
      expectedRevision: legacyRowCount - 1,
      record: { updated: true }
    }]);
    storedRows = await loadRawTransportBindingRows(namespace, fingerprint);
    expect(storedRows).toHaveLength(legacyRowCount);
    expect(storedRows.filter(({ record }) => record !== undefined)).toHaveLength(
      MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE
    );
    expect(storedRows.find(({ peerId }) => peerId === updatedPeerId))
      .toMatchObject({ revision: legacyRowCount, record: { updated: true } });
  });

  it('does not miss a revision head if stored namespace metadata is malformed', async () => {
    const namespace = freshNamespace();
    const fingerprint = '01:02:03:04:05:06:07:08';
    await advanceTransportBindingRevisions([{
      namespace,
      fingerprint,
      peerId: 'peerDeviceA',
      revision: 7,
      expectedRevision: -1
    }]);
    await changeStoredNamespace(namespace, fingerprint, 'peerDeviceA');

    await expect(advanceTransportBindingRevisions([{
      namespace,
      fingerprint,
      peerId: 'peerDeviceA',
      revision: 0,
      expectedRevision: -1
    }])).rejects.toThrow('changed or is not newer');
    await expect(loadTransportBindingHighestRevision(namespace, fingerprint, 'peerDeviceA')).resolves.toBe(7);
  });
});
