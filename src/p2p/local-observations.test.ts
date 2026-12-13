import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CONNECTION_OBSERVATION_RETENTION_MS,
  FIND_OBSERVATION_RETENTION_MS,
  OBJECT_SUPPLY_RETENTION_MS,
  MAX_CONNECTION_PEERS,
  MAX_FIND_OBSERVATIONS,
  MAX_OBJECT_SUPPLY_OBSERVATIONS,
  OBJECT_SUPPLY_DEDUPE_MS,
  connectionObservationId,
  currentConnectionDurationMs,
  exportLocalObservations,
  loadConnectionObservations,
  loadFindForwardingObservations,
  loadObjectSupplyObservations,
  pruneExpiredObservations,
  recordConnectionClosed,
  recordConnectionFailure,
  recordConnectionOpened,
  recordFindForwarding,
  recordValidatedObjectSupply,
  type PeerIdentityEvidence
} from './local-observations';
import { openDatabase } from '../storage/idb';
import { deriveFingerprint, exportPublicKey, generateIdentityKeyPair } from '../crypto/identity';

const SESSION_PEER = 'aa:bb:cc:dd:ee:ff:00:11';
const VERIFIED_PEER = '11:22:33:44:55:66:77:88';
const sessionIdentity: PeerIdentityEvidence = { kind: 'session', peerId: SESSION_PEER };

async function createVerifiedSupplier() {
  const keyPair = await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(keyPair.publicKey);
  const peerId = await deriveFingerprint(publicKey);
  const identity: PeerIdentityEvidence = { kind: 'verified', peerId, publicKey };
  return { peerId, publicKey, identity };
}

beforeEach(async () => {
  const db = await openDatabase();
  const storeNames = [
    'peer_connection_observations',
    'find_forwarding_observations',
    'object_supply_observations'
  ];
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(storeNames, 'readwrite');
    storeNames.forEach((storeName) => transaction.objectStore(storeName).clear());
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  db.close();
});

describe('local topology observations', () => {
  it('exports all local categories with matching counts without mutating storage', async () => {
    const now = Date.parse('2026-10-27T12:00:00.000Z');
    await recordConnectionOpened(SESSION_PEER, connectionObservationId('export-connection'), sessionIdentity, now);
    await recordFindForwarding('export-request', SESSION_PEER, VERIFIED_PEER, 'responded', now);
    await recordValidatedObjectSupply(SESSION_PEER, 'a'.repeat(64), 'author-public-key', now);

    const before = {
      connections: await loadConnectionObservations(now + 1),
      findForwarding: await loadFindForwardingObservations(now + 1),
      objectSupply: await loadObjectSupplyObservations(now + 1)
    };
    const exported = await exportLocalObservations(now + 1);
    const after = {
      connections: await loadConnectionObservations(now + 1),
      findForwarding: await loadFindForwardingObservations(now + 1),
      objectSupply: await loadObjectSupplyObservations(now + 1)
    };

    expect(exported).toMatchObject({
      format: 'mycelium-local-observations',
      version: 1,
      exported_at: new Date(now + 1).toISOString(),
      summary: { connections: 1, find_forwarding: 1, object_supply: 1 },
      observations: {
        connections: before.connections,
        find_forwarding: before.findForwarding,
        object_supply: before.objectSupply
      }
    });
    expect(after).toEqual(before);
  });

  it('records one successful connection and ignores duplicate open callbacks', async () => {
    const openedAt = Date.parse('2026-10-27T12:00:00.000Z');
    const sessionId = connectionObservationId('connection-1');
    await recordConnectionOpened(SESSION_PEER, sessionId, sessionIdentity, openedAt);
    await recordConnectionOpened(SESSION_PEER, sessionId, sessionIdentity, openedAt + 500);

    const [observation] = await loadConnectionObservations();
    expect(observation.success_count).toBe(1);
    expect(observation.sessions).toHaveLength(1);
    expect(observation.sessions[0]).toMatchObject({
      id: sessionId,
      opened_at: new Date(openedAt).toISOString(),
      identity: { kind: 'session', peerId: SESSION_PEER }
    });
  });

  it('caps repeated successful connections at the retained session limit', async () => {
    const openedAt = Date.parse('2026-10-27T12:00:00.000Z');
    for (let index = 0; index < 25; index += 1) {
      await recordConnectionOpened(
        SESSION_PEER,
        connectionObservationId(`bounded-connection-${index}`),
        sessionIdentity,
        openedAt + index
      );
    }

    const [observation] = await loadConnectionObservations();
    expect(observation.success_count).toBe(20);
    expect(observation.sessions).toHaveLength(20);
  });

  it('records connection duration on close and derives duration while still open', async () => {
    const openedAt = Date.parse('2026-10-27T12:00:00.000Z');
    const sessionId = connectionObservationId('connection-2');
    await recordConnectionOpened(SESSION_PEER, sessionId, sessionIdentity, openedAt);
    const [openObservation] = await loadConnectionObservations();
    expect(currentConnectionDurationMs(openObservation.sessions[0], openedAt + 15_000)).toBe(15_000);
    expect(openObservation.sessions[0].closed_at).toBeUndefined();

    await recordConnectionClosed(SESSION_PEER, sessionId, openedAt + 15_000);
    await recordConnectionClosed(SESSION_PEER, sessionId, openedAt + 20_000);
    const [closedObservation] = await loadConnectionObservations();
    expect(closedObservation.most_recent_disconnect).toBe(new Date(openedAt + 15_000).toISOString());
    expect(closedObservation.sessions[0].duration_ms).toBe(15_000);
    expect(closedObservation.recent_failures).toEqual([]);
  });

  it('persists connection history with explicit verified and session-only identity evidence', async () => {
    const verified: PeerIdentityEvidence = {
      kind: 'verified',
      peerId: VERIFIED_PEER,
      publicKey: 'public-key-bound-by-signed-identity-object'
    };
    await recordConnectionOpened(SESSION_PEER, connectionObservationId('connection-3'), sessionIdentity);
    await recordConnectionOpened(VERIFIED_PEER, connectionObservationId('connection-4'), verified);

    const loaded = await loadConnectionObservations();
    expect(loaded.find((item) => item.peer_id === SESSION_PEER)?.sessions[0].identity.kind).toBe('session');
    expect(loaded.find((item) => item.peer_id === VERIFIED_PEER)?.sessions[0].identity).toEqual(verified);
  });

  it('stores verified author and reply-target peer fingerprints with a validated content package', async () => {
    await recordValidatedObjectSupply(
      SESSION_PEER,
      'attention-object',
      'author-public-key',
      Date.now(),
      {
        objectType: 'mycelium.post',
        objectAuthorPeerId: SESSION_PEER,
        replyToAuthorPeerId: VERIFIED_PEER
      }
    );

    const [observation] = await loadObjectSupplyObservations();
    expect(observation).toMatchObject({
      object_author_peer_id: SESSION_PEER,
      reply_to_author_peer_id: VERIFIED_PEER,
      object_type: 'mycelium.post',
      validated: true
    });
  });

  it('deduplicates reliable failed attempts and bounds recent failure history', async () => {
    const now = Date.now();
    await recordConnectionFailure(SESSION_PEER, 'attempt-1', now);
    await recordConnectionFailure(SESSION_PEER, 'attempt-1', now + 1);
    for (let index = 2; index <= 12; index += 1) {
      await recordConnectionFailure(SESSION_PEER, `attempt-${index}`, now + index);
    }

    const [observation] = await loadConnectionObservations();
    expect(observation.success_count).toBe(0);
    expect(observation.recent_failures).toHaveLength(10);
    expect(observation.recent_failures[0].id).toBe('attempt-3');
    expect(observation.most_recent_failure).toBe(new Date(now + 12).toISOString());
  });

  it('records forwarding parent and child separately and deduplicates a retried request', async () => {
    const now = Date.now();
    await recordFindForwarding('request-1', 'parent-peer', 'child-peer', 'pending', now);
    await recordFindForwarding('request-1', 'parent-peer', 'child-peer', 'responded', now + 1000);
    await recordFindForwarding('request-1', 'parent-peer', 'child-peer', 'pending', now + 2000);
    await recordFindForwarding('request-2', 'parent-peer', 'other-child', 'pending', now + 3000);
    await recordFindForwarding('request-2', 'parent-peer', 'other-child', 'failed', now + 4000);

    await expect(loadFindForwardingObservations()).resolves.toEqual([
      expect.objectContaining({
        request_id: 'request-1',
        incoming_peer_id: 'parent-peer',
        incoming_peer_identity_kind: 'session',
        child_peer_id: 'child-peer',
        child_peer_identity_kind: 'session',
        status: 'responded',
        observed_at: new Date(now).toISOString()
      }),
      expect.objectContaining({
        request_id: 'request-2',
        incoming_peer_id: 'parent-peer',
        child_peer_id: 'other-child',
        status: 'failed',
        observed_at: new Date(now + 3000).toISOString()
      })
    ]);
    await expect(loadConnectionObservations()).resolves.toEqual([]);
  });

  it('keeps FIND forwarding timestamps and responded status when an older update arrives', async () => {
    const initialTime = Date.parse('2026-10-27T12:00:00.000Z');
    const respondedTime = initialTime + 2_000;
    await recordFindForwarding('stale-request', 'parent-peer', 'child-peer', 'pending', initialTime);
    await recordFindForwarding('stale-request', 'parent-peer', 'child-peer', 'responded', respondedTime);
    await recordFindForwarding('stale-request', 'parent-peer', 'child-peer', 'failed', initialTime + 1_000);

    const [observation] = await loadFindForwardingObservations(respondedTime + 1);
    expect(observation.status).toBe('responded');
    expect(observation.updated_at).toBe(new Date(respondedTime).toISOString());
    expect(observation.expires_at).toBe(new Date(respondedTime + FIND_OBSERVATION_RETENTION_MS).toISOString());
  });

  it('advances FIND status and timestamps for newer updates', async () => {
    const initialTime = Date.parse('2026-10-27T12:00:00.000Z');
    const failedTime = initialTime + 1_000;
    const respondedTime = initialTime + 2_000;
    await recordFindForwarding('newer-request', 'parent-peer', 'child-peer', 'pending', initialTime);
    await recordFindForwarding('newer-request', 'parent-peer', 'child-peer', 'failed', failedTime);
    await recordFindForwarding('newer-request', 'parent-peer', 'child-peer', 'responded', respondedTime);

    const [observation] = await loadFindForwardingObservations(respondedTime + 1);
    expect(observation.status).toBe('responded');
    expect(observation.updated_at).toBe(new Date(respondedTime).toISOString());
    expect(observation.expires_at).toBe(new Date(respondedTime + FIND_OBSERVATION_RETENTION_MS).toISOString());
  });

  it('stores object type, supplier session identity, and object author as distinct fields', async () => {
    await recordValidatedObjectSupply('supplier-peer', 'object-1', 'author-key', Date.now(), {
      objectType: 'mycelium.post'
    });

    await expect(loadObjectSupplyObservations()).resolves.toEqual([expect.objectContaining({
      supplier_peer_id: 'supplier-peer',
      supplier_identity_kind: 'session',
      object_id: 'object-1',
      object_type: 'mycelium.post',
      object_author: 'author-key',
      object_author_verified: true,
      validated: true
    })]);
  });

  it('stores a verified supplier public key only when it matches the supplier fingerprint', async () => {
    const supplier = await createVerifiedSupplier();
    await recordValidatedObjectSupply(supplier.peerId, 'verified-object', 'author-key', Date.now(), {
      objectType: 'mycelium.identity',
      supplierIdentity: supplier.identity
    });

    await expect(loadObjectSupplyObservations()).resolves.toEqual([expect.objectContaining({
      supplier_peer_id: supplier.peerId,
      supplier_identity_kind: 'verified',
      supplier_public_key: supplier.publicKey,
      object_id: 'verified-object',
      object_type: 'mycelium.identity'
    })]);
  });

  it('upgrades missing object type and supplier identity without refreshing deduplicated evidence', async () => {
    const supplier = await createVerifiedSupplier();
    const now = Date.now();
    await recordValidatedObjectSupply(supplier.peerId, 'upgrade-object', 'author-key', now);
    await recordValidatedObjectSupply(supplier.peerId, 'upgrade-object', 'author-key', now + 1000, {
      objectType: 'mycelium.post',
      supplierIdentity: supplier.identity
    });

    const [observation] = await loadObjectSupplyObservations(now + 1001);
    expect(observation.object_type).toBe('mycelium.post');
    expect(observation.supplier_identity_kind).toBe('verified');
    expect(observation.supplier_public_key).toBe(supplier.publicKey);
    expect(observation.first_observed_at).toBe(new Date(now).toISOString());
    expect(observation.last_observed_at).toBe(new Date(now).toISOString());
  });

  it('does not downgrade verified supplier identity or known object type on later repeats', async () => {
    const supplier = await createVerifiedSupplier();
    const now = Date.now();
    await recordValidatedObjectSupply(supplier.peerId, 'preserved-object', 'author-key', now, {
      objectType: 'mycelium.post',
      supplierIdentity: supplier.identity
    });
    await recordValidatedObjectSupply(supplier.peerId, 'preserved-object', 'author-key', now + OBJECT_SUPPLY_DEDUPE_MS + 1);

    const [observation] = await loadObjectSupplyObservations(now + OBJECT_SUPPLY_DEDUPE_MS + 2);
    expect(observation.supplier_identity_kind).toBe('verified');
    expect(observation.supplier_public_key).toBe(supplier.publicKey);
    expect(observation.object_type).toBe('mycelium.post');
  });

  it('rejects object type changes for an existing supplier/object pair', async () => {
    const now = Date.now();
    await recordValidatedObjectSupply('supplier-peer', 'immutable-object', 'author-key', now, {
      objectType: 'mycelium.post'
    });
    await expect(recordValidatedObjectSupply('supplier-peer', 'immutable-object', 'author-key', now + 1000, {
      objectType: 'mycelium.identity'
    })).rejects.toThrow('Object type changed for an existing supplier/object observation');
    const [observation] = await loadObjectSupplyObservations(now + 1001);
    expect(observation.object_type).toBe('mycelium.post');
  });

  it('rejects a verified supplier key that does not derive the observed fingerprint', async () => {
    const supplier = await createVerifiedSupplier();
    await expect(recordValidatedObjectSupply(SESSION_PEER, 'mismatched-object', 'author-key', Date.now(), {
      objectType: 'mycelium.post',
      supplierIdentity: { ...supplier.identity, peerId: SESSION_PEER }
    })).rejects.toThrow('does not match the supplier peer fingerprint');
  });

  it('deduplicates repeated delivery of the same object but records distinct objects', async () => {
    const now = Date.now();
    await recordValidatedObjectSupply('supplier-peer', 'object-1', 'author-key', now);
    await recordValidatedObjectSupply('supplier-peer', 'object-1', 'author-key', now + 1000);
    await recordValidatedObjectSupply('supplier-peer', 'object-2', 'author-key', now + 1000);

    const observations = await loadObjectSupplyObservations();
    expect(observations).toHaveLength(2);
    expect(observations.find((item) => item.object_id === 'object-1')?.last_observed_at)
      .toBe(new Date(now).toISOString());
    expect(observations.some((item) => item.object_id === 'object-2')).toBe(true);
    expect(OBJECT_SUPPLY_DEDUPE_MS).toBeGreaterThan(0);
  });

  it('expires observations and prunes them from storage', async () => {
    const oldTime = Date.parse('2025-01-01T00:00:00.000Z');
    await recordConnectionOpened(SESSION_PEER, connectionObservationId('connection-old'), sessionIdentity, oldTime);
    const expiredAt = oldTime + CONNECTION_OBSERVATION_RETENTION_MS + 1;

    await expect(loadConnectionObservations(expiredAt)).resolves.toHaveLength(0);
    await pruneExpiredObservations(expiredAt);
    const db = await openDatabase();
    const stored = await new Promise<number>((resolve, reject) => {
      const request = db.transaction('peer_connection_observations', 'readonly')
        .objectStore('peer_connection_observations')
        .count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    expect(stored).toBe(0);
    db.close();
  });

  it('enforces the connection peer cap during repeated writes across distinct peers', async () => {
    const now = Date.now();
    const seededExpiry = new Date(now + CONNECTION_OBSERVATION_RETENTION_MS - 1_000).toISOString();
    const seededUpdatedAt = new Date(now - 1_000).toISOString();
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('peer_connection_observations', 'readwrite');
      const store = transaction.objectStore('peer_connection_observations');
      for (let index = 0; index < MAX_CONNECTION_PEERS; index += 1) {
        store.put({
          id: `peer-${index}`,
          peer_id: `peer-${index}`,
          success_count: 1,
          most_recent_success: seededUpdatedAt,
          recent_failures: [],
          sessions: [],
          updated_at: seededUpdatedAt,
          expires_at: seededExpiry
        });
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    db.close();

    for (let index = 0; index < 3; index += 1) {
      const peerId = `writer-peer-${index}`;
      await recordConnectionFailure(peerId, `writer-attempt-${index}-1`, now + index);
      await recordConnectionFailure(peerId, `writer-attempt-${index}-2`, now + index + 10);
    }

    const observations = await loadConnectionObservations(now + 100);
    expect(observations).toHaveLength(MAX_CONNECTION_PEERS);
    for (let index = 0; index < 3; index += 1) {
      expect(observations.find((observation) => observation.peer_id === `writer-peer-${index}`)?.recent_failures)
        .toHaveLength(2);
    }
  });

  it('enforces FIND and object-supply caps during repeated recording writes', async () => {
    const now = Date.now();
    const seededUpdatedAt = new Date(now - 1_000).toISOString();
    const findExpiry = new Date(now + FIND_OBSERVATION_RETENTION_MS - 1_000).toISOString();
    const supplyExpiry = new Date(now + OBJECT_SUPPLY_RETENTION_MS - 1_000).toISOString();
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([
        'find_forwarding_observations',
        'object_supply_observations'
      ], 'readwrite');
      const forwarding = transaction.objectStore('find_forwarding_observations');
      const supplies = transaction.objectStore('object_supply_observations');
      for (let index = 0; index < MAX_FIND_OBSERVATIONS; index += 1) {
        forwarding.put({
          id: `find-${index}`,
          request_id: `request-${index}`,
          incoming_peer_id: 'incoming',
          incoming_peer_identity_kind: 'session',
          child_peer_id: 'child',
          child_peer_identity_kind: 'session',
          status: 'pending',
          observed_at: seededUpdatedAt,
          updated_at: seededUpdatedAt,
          expires_at: findExpiry
        });
      }
      for (let index = 0; index < MAX_OBJECT_SUPPLY_OBSERVATIONS; index += 1) {
        supplies.put({
          id: `supply-${index}`,
          supplier_peer_id: 'supplier',
          supplier_identity_kind: 'session',
          object_id: `object-${index}`,
          object_author: 'author',
          object_author_verified: true,
          validated: true,
          first_observed_at: seededUpdatedAt,
          last_observed_at: seededUpdatedAt,
          updated_at: seededUpdatedAt,
          expires_at: supplyExpiry
        });
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    db.close();

    for (let index = 0; index < 3; index += 1) {
      await recordFindForwarding(
        `writer-request-${index}`,
        'writer-parent',
        'writer-child',
        'pending',
        now + index
      );
      await recordValidatedObjectSupply('writer-supplier', `writer-object-${index}`, 'writer-author', now + index);
    }

    const findObservations = await loadFindForwardingObservations(now + 100);
    const supplyObservations = await loadObjectSupplyObservations(now + 100);
    expect(findObservations).toHaveLength(MAX_FIND_OBSERVATIONS);
    expect(findObservations.some((observation) => observation.request_id === 'writer-request-2')).toBe(true);
    expect(supplyObservations).toHaveLength(MAX_OBJECT_SUPPLY_OBSERVATIONS);
    expect(supplyObservations.some((observation) => observation.object_id === 'writer-object-2')).toBe(true);
  });

  it('rejects identity claims that do not match the observed session peer', async () => {
    await expect(recordConnectionOpened(
      SESSION_PEER,
      connectionObservationId('connection-invalid'),
      { kind: 'verified', peerId: VERIFIED_PEER, publicKey: 'key' }
    )).rejects.toThrow('must match');
  });
});
