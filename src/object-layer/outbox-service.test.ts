import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexedDbOutboxStore, type OutboxEntry, type OutboxStore } from './local-store';
import { createOutboxService, type OutboxFlushLockManager } from './outbox-service';
import type { DistributedObject } from './types';

const NOW = new Date('2026-10-05T12:00:00.000Z');
const FUTURE = new Date('2026-11-05T12:00:00.000Z');

function makeObject(
  objectId: string,
  options: { recipient?: string; createdAt?: Date; expiresAt?: Date; payload?: Record<string, string> } = {}
): DistributedObject {
  return {
    object_id: objectId,
    object_type: 'mycelium.dm',
    author: 'author-signing-key',
    ...(options.recipient ? { recipient: options.recipient } : {}),
    created_at: (options.createdAt ?? NOW).toISOString(),
    expires_at: (options.expiresAt ?? FUTURE).toISOString(),
    payload: options.payload ?? { ciphertext: 'encrypted-content' },
    signature: 'signature',
    replication_policy: { replication_budget: 3 }
  };
}

function makeEntry(
  objectId: string,
  createdAt: Date,
  expiresAt = FUTURE
): OutboxEntry {
  return {
    object_id: objectId,
    created_at: createdAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    replication_send_attempted: false,
    direct_send_attempted: false,
    attempts: 0,
    last_attempt_at: null
  };
}

function makeMemoryOutbox(): OutboxStore {
  const entries = new Map<string, OutboxEntry>();
  return {
    async add(entry) {
      if (!entries.has(entry.object_id)) entries.set(entry.object_id, structuredClone(entry));
    },
    async get(objectId) {
      const entry = entries.get(objectId);
      return entry ? structuredClone(entry) : null;
    },
    async listPending(limit) {
      return [...entries.values()]
        .sort((left, right) => {
          const leftAttempt = left.last_attempt_at ? Date.parse(left.last_attempt_at) : Number.NEGATIVE_INFINITY;
          const rightAttempt = right.last_attempt_at ? Date.parse(right.last_attempt_at) : Number.NEGATIVE_INFINITY;
          return left.attempts - right.attempts
            || leftAttempt - rightAttempt
            || Date.parse(left.created_at) - Date.parse(right.created_at);
        })
        .slice(0, limit)
        .map((entry) => structuredClone(entry));
    },
    async update(entry) {
      entries.set(entry.object_id, structuredClone(entry));
    },
    async acknowledge(objectId, peerId, acknowledgedAt) {
      const entry = entries.get(objectId);
      if (!entry || entry.delivery_acknowledged_at) return false;
      entries.set(objectId, { ...entry, delivered_direct: true, delivery_acknowledged_at: acknowledgedAt, delivered_by: peerId });
      return true;
    },
    async remove(objectId) {
      entries.delete(objectId);
    },
    async pruneExpired(now) {
      let count = 0;
      for (const entry of entries.values()) {
        if (Date.parse(entry.expires_at) <= now.getTime()) {
          entries.delete(entry.object_id);
          count += 1;
        }
      }
      return count;
    }
  };
}

function createHarness(options: {
  objects?: DistributedObject[];
  outbox?: OutboxStore;
  lockManager?: OutboxFlushLockManager | null;
  connectedPeers?: string[];
  resolvePeer?: (recipient: string) => string | null;
  sendDirect?: (peerId: string, object: DistributedObject) => Promise<boolean>;
  replicate?: (object: DistributedObject, alreadyAttemptedTo: Set<string>) => Promise<string[]>;
  config?: { maxPerFlush?: number };
} = {}) {
  const objects = new Map((options.objects ?? []).map((object) => [object.object_id, object]));
  const outbox = options.outbox ?? makeMemoryOutbox();
  const sendDirect = options.sendDirect ?? vi.fn(async () => true);
  const replicate = options.replicate ?? vi.fn(async () => []);
  const service = createOutboxService({
    outbox,
    objectStore: { get: async (objectId) => objects.get(objectId) ?? null },
    sendDirect,
    replicate,
    resolveRecipientPeerId: options.resolvePeer ?? (() => 'recipient-peer'),
    connectedPeers: () => options.connectedPeers ?? ['recipient-peer'],
    now: () => NOW,
    config: options.config,
    lockManager: options.lockManager
  });
  return { service, outbox, objects, sendDirect, replicate };
}

function createSharedLockManager(): OutboxFlushLockManager {
  let tail = Promise.resolve();
  return {
    async request<T>(_name: string, callback: (lock: Lock | null) => Promise<T> | T): Promise<T> {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await callback(null);
      } finally {
        release();
      }
    }
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IndexedDbOutboxStore and outbox service', () => {
  it('completes an opportunistic flush without work when the outbox is empty', async () => {
    const { service, sendDirect, replicate } = createHarness();

    await expect(service.flush()).resolves.toEqual({ processed: 0, completed: 0 });
    expect(sendDirect).not.toHaveBeenCalled();
    expect(replicate).not.toHaveBeenCalled();
  });

  it('upgrades mycelium_objects v4 to v7 while preserving existing stores, indexes, and data', async () => {
    const request = indexedDB.open('mycelium_objects', 4);
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onupgradeneeded = () => {
        const objects = request.result.createObjectStore('objects', { keyPath: 'object_id' });
        objects.createIndex('recipient_created_at', ['recipient', 'created_at'], { unique: false });
        request.result.createObjectStore('local_post_metadata', { keyPath: 'object_id' });
        request.result.createObjectStore('recommendation_sequences', { keyPath: 'author' });
        request.result.createObjectStore('outbox_legacy_marker', { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(['objects', 'local_post_metadata', 'recommendation_sequences', 'outbox_legacy_marker'], 'readwrite');
      transaction.objectStore('objects').put({ object_id: 'kept-object' });
      transaction.objectStore('local_post_metadata').put({ object_id: 'kept-metadata' });
      transaction.objectStore('recommendation_sequences').put({ author: 'kept-author' });
      transaction.objectStore('outbox_legacy_marker').put({ id: 'kept-marker' });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();

    const outbox = new IndexedDbOutboxStore();
    await outbox.add(makeEntry('upgrade-check', NOW));
    const upgradedRequest = indexedDB.open('mycelium_objects', 7);
    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      upgradedRequest.onsuccess = () => resolve(upgradedRequest.result);
      upgradedRequest.onerror = () => reject(upgradedRequest.error);
    });
    expect(upgraded.objectStoreNames.contains('objects')).toBe(true);
    expect(upgraded.objectStoreNames.contains('local_post_metadata')).toBe(true);
    expect(upgraded.objectStoreNames.contains('recommendation_sequences')).toBe(true);
    expect(upgraded.objectStoreNames.contains('outbox')).toBe(true);
    expect(upgraded.objectStoreNames.contains('deletion_tombstones')).toBe(true);
    expect(upgraded.objectStoreNames.contains('object_observations')).toBe(true);
    const indexNames = [...upgraded.transaction('objects').objectStore('objects').indexNames];
    expect(indexNames).toContain('recipient_created_at');
    const preserved = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const transaction = upgraded.transaction(['objects', 'local_post_metadata', 'recommendation_sequences', 'outbox_legacy_marker'], 'readonly');
      const results: Record<string, unknown> = {};
      for (const name of ['objects', 'local_post_metadata', 'recommendation_sequences', 'outbox_legacy_marker']) {
        const key = name === 'objects' || name === 'local_post_metadata'
          ? name === 'objects' ? 'kept-object' : 'kept-metadata'
          : name === 'recommendation_sequences' ? 'kept-author' : 'kept-marker';
        transaction.objectStore(name).get(key).onsuccess = (event) => {
          results[name] = (event.target as IDBRequest).result;
        };
      }
      transaction.oncomplete = () => resolve(results);
      transaction.onerror = () => reject(transaction.error);
    });
    expect(preserved).toMatchObject({
      objects: { object_id: 'kept-object' },
      local_post_metadata: { object_id: 'kept-metadata' },
      recommendation_sequences: { author: 'kept-author' },
      outbox_legacy_marker: { id: 'kept-marker' }
    });
    upgraded.close();
  });

  it('supports outbox CRUD and idempotent add by object_id', async () => {
    const store = new IndexedDbOutboxStore();
    const entry = makeEntry('crud-entry', NOW);
    await store.add(entry);
    await store.add({ ...entry, attempts: 99 });
    expect(await store.get(entry.object_id)).toEqual(entry);
    const updated = { ...entry, attempts: 1, last_attempt_at: NOW.toISOString() };
    await store.update(updated);
    expect(await store.get(entry.object_id)).toEqual(updated);
    await store.remove(entry.object_id);
    expect(await store.get(entry.object_id)).toBeNull();
  });

  it('lists pending entries oldest first and respects the limit', async () => {
    const store = new IndexedDbOutboxStore();
    await store.add(makeEntry('list-later', new Date(NOW.getTime() - 24 * 60 * 60 * 1000 + 2000)));
    await store.add(makeEntry('list-oldest', new Date(NOW.getTime() - 24 * 60 * 60 * 1000)));
    await store.add(makeEntry('list-middle', new Date(NOW.getTime() - 24 * 60 * 60 * 1000 + 1000)));

    const result = await store.listPending(2);
    expect(result.map((entry) => entry.object_id)).toEqual(['list-oldest', 'list-middle']);
  });

  it('prunes expired entries while preserving unexpired entries', async () => {
    const store = new IndexedDbOutboxStore();
    await store.add(makeEntry('prune-expired', NOW, new Date(NOW.getTime() - 1)));
    await store.add(makeEntry('prune-future', NOW, FUTURE));

    await expect(store.pruneExpired(NOW)).resolves.toBe(1);
    expect(await store.get('prune-expired')).toBeNull();
    expect(await store.get('prune-future')).not.toBeNull();
  });

  it('records a successful direct transport send as an attempt, not a delivery receipt', async () => {
    const object = makeObject('direct-connected', { recipient: 'recipient-signing-key' });
    const { service, outbox, sendDirect } = createHarness({ objects: [object] });
    await service.enqueue(object);

    await service.flush();

    expect(sendDirect).toHaveBeenCalledWith('recipient-peer', object);
    expect(await outbox.get(object.object_id)).toMatchObject({ direct_send_attempted: true, attempts: 1 });
  });

  it('does not send directly when the resolved recipient peer is disconnected', async () => {
    const object = makeObject('direct-disconnected', { recipient: 'recipient-signing-key' });
    const { service, outbox, sendDirect } = createHarness({ objects: [object], connectedPeers: ['other-peer'] });
    await service.enqueue(object);

    await service.flush();

    expect(sendDirect).not.toHaveBeenCalled();
    expect(await outbox.get(object.object_id)).toMatchObject({ direct_send_attempted: false, attempts: 1 });
  });

  it('does not count a direct recipient send toward the replication budget', async () => {
    const object = makeObject('direct-not-replica', { recipient: 'recipient-signing-key' });
    const replicate = vi.fn(async (_object: DistributedObject, alreadyAttemptedTo: Set<string>) => {
      expect([...alreadyAttemptedTo]).toEqual([]);
      return [];
    });
    const { service, outbox } = createHarness({ objects: [object], replicate });
    await service.enqueue(object);

    await service.flush();

    expect(replicate).toHaveBeenCalledTimes(1);
    expect(await outbox.get(object.object_id)).toMatchObject({
      direct_send_attempted: true,
      replication_send_attempted: false
    });
  });

  it('retries peers even when legacy state records an earlier transport send', async () => {
    const object = makeObject('replication-budget');
    const outbox = makeMemoryOutbox();
    await outbox.add({ ...makeEntry(object.object_id, NOW), replicated_to: ['existing-peer'] });
    const { service } = createHarness({
      objects: [object],
      outbox,
      replicate: async (_object, alreadyAttemptedTo) => {
        expect([...alreadyAttemptedTo]).toEqual([]);
        return ['existing-peer'];
      }
    });

    await expect(service.flush()).resolves.toEqual({ processed: 1, completed: 0 });
    expect(await outbox.get(object.object_id)).toMatchObject({
      replication_send_attempted: true,
      attempts: 1
    });
  });

  it('retries a peer after a successful transport send until expiry', async () => {
    const object = makeObject('replication-retry', { recipient: 'recipient-signing-key' });
    const sendDirect = vi.fn(async () => true);
    const replicate = vi.fn(async () => ['replica-peer']);
    const { service, outbox } = createHarness({ objects: [object], sendDirect, replicate });
    await service.enqueue(object);

    await service.flush();
    await service.flush();

    expect(sendDirect).toHaveBeenCalledTimes(2);
    expect(replicate).toHaveBeenCalledTimes(2);
    expect(await outbox.get(object.object_id)).toMatchObject({
      direct_send_attempted: true,
      replication_send_attempted: true,
      attempts: 2
    });
  });

  it('keeps a direct send and replica attempt queued until object expiry', async () => {
    const object = makeObject('direct-and-replica', { recipient: 'recipient-signing-key' });
    const { service, outbox } = createHarness({ objects: [object], replicate: async () => ['replica-peer'] });
    await service.enqueue(object);

    await expect(service.flush()).resolves.toMatchObject({ completed: 0 });
    expect(await outbox.get(object.object_id)).toMatchObject({
      direct_send_attempted: true,
      replication_send_attempted: true
    });
  });

  it('leaves an entry pending without peers and increments its attempt metadata', async () => {
    const object = makeObject('no-peers', { recipient: 'recipient-signing-key' });
    const { service, outbox, sendDirect, replicate } = createHarness({ objects: [object], connectedPeers: [] });
    await service.enqueue(object);

    await service.flush();

    expect(sendDirect).not.toHaveBeenCalled();
    expect(replicate).toHaveBeenCalledTimes(1);
    expect(await outbox.get(object.object_id)).toMatchObject({
      attempts: 1,
      last_attempt_at: NOW.toISOString(),
      replication_send_attempted: false,
      direct_send_attempted: false
    });
  });

  it('continues retrying after 200 empty-peer attempts and tries newly connected peers', async () => {
    const object = makeObject('retry-beyond-old-attempt-cap');
    const outbox = makeMemoryOutbox();
    await outbox.add({ ...makeEntry(object.object_id, NOW), attempts: 200 });
    const connectedPeers: string[] = [];
    const replicate = vi.fn(async () => connectedPeers);
    const { service } = createHarness({ objects: [object], outbox, connectedPeers, replicate });

    await service.flush();
    expect(await outbox.get(object.object_id)).toMatchObject({ attempts: 201 });

    connectedPeers.push('peer-connected-later');
    await service.flush();

    expect(replicate).toHaveBeenCalledTimes(2);
    expect(await outbox.get(object.object_id)).toMatchObject({
      attempts: 202,
      replication_send_attempted: true
    });
  });

  it('removes entries whose object is expired or missing', async () => {
    const expired = makeObject('object-expired', { expiresAt: new Date(NOW.getTime() - 1) });
    const missing = makeObject('object-missing');
    const outbox = makeMemoryOutbox();
    await outbox.add(makeEntry(expired.object_id, NOW, FUTURE));
    await outbox.add(makeEntry(missing.object_id, new Date(NOW.getTime() + 1), FUTURE));
    const replicate = vi.fn(async () => []);
    const { service } = createHarness({ objects: [expired], outbox, replicate });

    await expect(service.flush()).resolves.toEqual({ processed: 2, completed: 2 });
    expect(await outbox.get(expired.object_id)).toBeNull();
    expect(await outbox.get(missing.object_id)).toBeNull();
    expect(replicate).not.toHaveBeenCalled();
  });

  it('continues to other entries and records attempted direct sends when transport calls throw', async () => {
    const failed = makeObject('failing-entry', { recipient: 'recipient-signing-key' });
    const succeeds = makeObject('following-entry', { recipient: 'recipient-signing-key' });
    const outbox = makeMemoryOutbox();
    const sendDirect = vi.fn(async (_peerId: string, object: DistributedObject) => {
      if (object.object_id === failed.object_id) throw new Error('send failed');
      return true;
    });
    const replicate = vi.fn(async (object: DistributedObject) => {
      if (object.object_id === failed.object_id) throw new Error('replication failed');
      return ['replica-peer'];
    });
    const { service } = createHarness({ objects: [failed, succeeds], outbox, sendDirect, replicate });
    await service.enqueue(failed);
    await service.enqueue(succeeds);

    await expect(service.flush()).resolves.toEqual({ processed: 2, completed: 0 });
    expect(await outbox.get(failed.object_id)).toMatchObject({ attempts: 1, direct_send_attempted: true });
    expect(await outbox.get(succeeds.object_id)).toMatchObject({ attempts: 1 });
  });

  it('shares one in-flight flush across overlapping calls', async () => {
    const object = makeObject('single-flight');
    let finishReplication!: (peers: string[]) => void;
    const replicate = vi.fn(() => new Promise<string[]>((resolve) => { finishReplication = resolve; }));
    const { service } = createHarness({ objects: [object], replicate });
    await service.enqueue(object);

    const first = service.flush();
    const second = service.flush();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(replicate).toHaveBeenCalledTimes(1));
    finishReplication([]);
    await Promise.all([first, second]);
  });

  it('serializes flushes from separate tabs without losing the pending item or attempt count', async () => {
    const object = makeObject('cross-tab-flush');
    const outbox = makeMemoryOutbox();
    const lockManager = createSharedLockManager();
    let finishFirstSend!: (peers: string[]) => void;
    let concurrentSends = 0;
    let maximumConcurrentSends = 0;
    let sendCount = 0;
    const replicate = vi.fn(() => {
      sendCount += 1;
      concurrentSends += 1;
      maximumConcurrentSends = Math.max(maximumConcurrentSends, concurrentSends);
      if (sendCount === 1) {
        return new Promise<string[]>((resolve) => {
          finishFirstSend = (peers) => {
            concurrentSends -= 1;
            resolve(peers);
          };
        });
      }
      concurrentSends -= 1;
      return Promise.resolve(['replica-peer']);
    });
    const firstTab = createHarness({ objects: [object], outbox, lockManager, replicate });
    const secondTab = createHarness({ objects: [object], outbox, lockManager, replicate });
    await firstTab.service.enqueue(object);

    const firstFlush = firstTab.service.flush();
    await vi.waitFor(() => expect(replicate).toHaveBeenCalledTimes(1));
    const secondFlush = secondTab.service.flush();
    await Promise.resolve();
    expect(replicate).toHaveBeenCalledTimes(1);

    finishFirstSend([]);
    await Promise.all([firstFlush, secondFlush]);

    expect(maximumConcurrentSends).toBe(1);
    expect(replicate).toHaveBeenCalledTimes(2);
    expect(await outbox.get(object.object_id)).toMatchObject({ attempts: 2 });
  });

  it('releases the cross-tab lock after a failed transmission so the waiting flush can retry', async () => {
    const object = makeObject('cross-tab-failed-send', { recipient: 'recipient-signing-key' });
    const outbox = makeMemoryOutbox();
    const lockManager = createSharedLockManager();
    let finishFirstSend!: () => void;
    let sendCount = 0;
    const sendDirect = vi.fn(async () => {
      sendCount += 1;
      if (sendCount === 1) {
        await new Promise<void>((resolve) => {
          finishFirstSend = resolve;
        });
        throw new Error('first tab transmission failed');
      }
      return true;
    });
    const replicate = vi.fn(async () => []);
    const firstTab = createHarness({ objects: [object], outbox, lockManager, sendDirect, replicate });
    const secondTab = createHarness({ objects: [object], outbox, lockManager, sendDirect, replicate });
    await firstTab.service.enqueue(object);

    const firstFlush = firstTab.service.flush();
    await vi.waitFor(() => expect(sendDirect).toHaveBeenCalledTimes(1));
    const waitingFlush = secondTab.service.flush();
    await Promise.resolve();
    expect(sendDirect).toHaveBeenCalledTimes(1);

    finishFirstSend();
    await Promise.all([firstFlush, waitingFlush]);

    expect(sendDirect).toHaveBeenCalledTimes(2);
    expect(await firstTab.service.getEntry(object.object_id)).toMatchObject({
      attempts: 2,
      direct_send_attempted: true
    });
  });

  it('keeps the existing best-effort behavior when Web Locks are unavailable', async () => {
    const object = makeObject('no-web-lock-support');
    const outbox = makeMemoryOutbox();
    let finishFirstSend!: () => void;
    let finishSecondSend!: () => void;
    let started = 0;
    const replicate = vi.fn(() => new Promise<string[]>((resolve) => {
      started += 1;
      if (started === 1) finishFirstSend = () => resolve([]);
      else finishSecondSend = () => resolve([]);
    }));
    const firstTab = createHarness({ objects: [object], outbox, lockManager: null, replicate });
    const secondTab = createHarness({ objects: [object], outbox, lockManager: null, replicate });
    await firstTab.service.enqueue(object);

    const flushes = [firstTab.service.flush(), secondTab.service.flush()];
    await vi.waitFor(() => expect(replicate).toHaveBeenCalledTimes(2));
    finishFirstSend();
    finishSecondSend();
    await Promise.all(flushes);

    expect(await outbox.get(object.object_id)).not.toBeNull();
  });

  it('limits the number of entries processed in a single flush', async () => {
    const objects = Array.from({ length: 52 }, (_, index) => makeObject(`bounded-${index}`));
    const replicationOrder: string[] = [];
    const { service, outbox } = createHarness({
      objects,
      config: { maxPerFlush: 50 },
      replicate: async (object) => {
        replicationOrder.push(object.object_id);
        return [];
      }
    });
    for (const object of objects) await service.enqueue(object);

    const result = await service.flush();

    expect(result.processed).toBe(50);
    const pendingAfterFirst = await outbox.listPending(100);
    expect(pendingAfterFirst).toHaveLength(52);
    expect(pendingAfterFirst.slice(0, 2).map(({ attempts }) => attempts)).toEqual([0, 0]);
    await expect(service.flush()).resolves.toMatchObject({ processed: 50 });
    expect(replicationOrder.slice(50, 52)).toEqual(objects.slice(50).map(({ object_id }) => object_id));
  });

  it('stores no payload or plaintext in outbox entries', async () => {
    const plaintext = 'do-not-store-this-plaintext-in-outbox';
    const object = makeObject('outbox-no-payload', {
      recipient: 'recipient-signing-key',
      payload: { ciphertext: 'ciphertext-only' }
    });
    const { service, outbox } = createHarness({ objects: [object] });
    await service.enqueue(object);
    const entry = await outbox.get(object.object_id);

    expect(entry).not.toHaveProperty('payload');
    expect(JSON.stringify(entry)).not.toContain(plaintext);
    expect(JSON.stringify(entry)).not.toContain('ciphertext-only');
  });

  it('uses object expiry or defaults to thirty days after creation', async () => {
    const object = makeObject('expiry-default');
    const copyExpiryObject = makeObject('expiry-copy', { expiresAt: new Date(NOW.getTime() + 12_345) });
    const noExpiryObject = { ...object, object_id: 'expiry-default-no-expiry', expires_at: undefined };
    const { service, outbox } = createHarness({ objects: [noExpiryObject] });
    await service.enqueue(copyExpiryObject);
    await service.enqueue(noExpiryObject);

    expect(await outbox.get(copyExpiryObject.object_id)).toMatchObject({
      expires_at: copyExpiryObject.expires_at
    });
    expect(await outbox.get(noExpiryObject.object_id)).toMatchObject({
      created_at: object.created_at,
      expires_at: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()
    });
  });

  it('keeps an unexpired entry queued beyond the previous 200-attempt limit', async () => {
    const object = makeObject('attempt-cap');
    const outbox = makeMemoryOutbox();
    await outbox.add({ ...makeEntry(object.object_id, NOW), attempts: 199 });
    const { service } = createHarness({ objects: [object], outbox });

    await expect(service.flush()).resolves.toMatchObject({ completed: 0 });
    expect(await outbox.get(object.object_id)).toMatchObject({ attempts: 200 });
  });
});
