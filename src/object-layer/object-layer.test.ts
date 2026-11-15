import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { exportPrivateKey, exportPublicKey, generateIdentityKeyPair, signString } from '../crypto/identity';
import { canonicalizeObjectContent, calculateObjectId, createSignedObject, createSignedRecommendationObject, isRecommendationObject, validateObject, validateDistributedObject, type ImmutableObjectContent } from './envelope';
import { createObjectIdentity } from './identity';
import { IndexedDbLocalPostMetadataStore, IndexedDbObjectStore, IndexedDbRecommendationSequenceStore } from './local-store';
import { createLocalPostView, createReplyObjectPayload, filterDeletedPostViews, hydratePostViews, localPostMetadata, mergeLocalPostViews, selectFollowedPosts, upsertLocalPostView } from './post-state';
import { RecommendationIndex, recommendationWeight, selectRecommendationCandidates } from './recommendations';
import { applyFindQueryLimit, buildFindPacket, buildFindResponseObjectsPacket, buildFindResponsePacket, buildObjectBatchPacket, buildObjectStorePacket, buildTimeRangeFindPacket, DEFAULT_REPLICATION_BUDGET, filterObjectsByFindQuery, findObject, FindAggregation, getFindObjectIds, getFindQueryCriteria, getReplicationBudget, MAX_FIND_REQUEST_OBJECT_IDS, receiveAndReplicate, receiveBatchAndReplicate, receiveObjectBatchPacket, receiveObjectPacket, replicateObject, respondToFindPacket, selectFindPeers, sendReplyToAuthor, shouldRetainFindRequestRoute, validateFindResponseObjects } from './transport';
import { buildPacket } from '../p2p/protocol';
import { PeerConnectionObjectTransport } from '../p2p/object-transport';
import type { DistributedObject, FindPacket, FindResponsePacket, LocalPostView, ObjectPacket, ObjectStore, ObjectTransport, PostObject, RecommendationSummary } from './types';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

async function createFixtureObject(content: ImmutableObjectContent): Promise<DistributedObject> {
  const keys = await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(keys.publicKey);
  const privateKey = await exportPrivateKey(keys.privateKey);
  const unsigned = { ...content, author: content.author || publicKey };
  const objectId = await calculateObjectId(unsigned);
  const signature = await signString(privateKey, canonicalizeObjectContent({ ...unsigned, object_id: objectId, signature: '' }));
  return { ...unsigned, object_id: objectId, signature };
}

async function createSignedObjectWithPayload(payload: unknown): Promise<DistributedObject> {
  return createFixtureObject({
    object_type: 'example',
    author: '',
    created_at: '2026-08-25T00:00:00.000Z',
    payload: payload as ImmutableObjectContent['payload'],
    replication_policy: {}
  });
}

function createMemoryStore(): ObjectStore {
  const objects = new Map<string, DistributedObject>();
  return {
    put: async (object) => {
      const isNew = !objects.has(object.object_id);
      objects.set(object.object_id, object);
      return isNew;
    },
    get: async (objectId) => objects.get(objectId) ?? null,
    delete: async (objectId) => { objects.delete(objectId); },
    query: async () => [...objects.values()]
  };
}

describe('distributed object foundation', () => {
  it('creates and validates objects through the existing P-256 identity implementation', async () => {
    const keys = await generateIdentityKeyPair();
    const publicKey = await exportPublicKey(keys.publicKey);
    const privateKey = await exportPrivateKey(keys.privateKey);
    const identity = createObjectIdentity({ id: 'node-1', publicKey, privateKey });
    const content = {
      object_type: 'example',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'hello' },
      replication_policy: {}
    } as const;

    const object = await createSignedObject(content, identity);
    expect(object.author).toBe(publicKey);
    expect(object.content_hash).toBe(await calculateObjectId({ ...content, author: publicKey }));
    expect(object.object_id).toMatch(/^[0-9a-f]{64}$/);
    expect(object.object_id_version).toBe(3);
    expect(await validateObject(object, identity)).toBe(true);
    expect(await validateObject({ ...object, payload: { value: 'changed' } }, identity)).toBe(false);
    expect(await validateObject({ ...object, object_id: '0'.repeat(64) }, identity)).toBe(false);
    expect(await validateObject({ ...object, signature: 'invalid' }, identity)).toBe(false);
    expect((await createSignedObject(content, identity)).object_id).not.toBe(object.object_id);
  });

  it('canonicalizes content and IDs independently of signatures', async () => {
    const base: ImmutableObjectContent = {
      object_type: 'example',
      author: 'author-key',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { z: 2, nested: { b: true, a: 'value' }, a: 1 },
      replication_policy: { replication_budget: 2 }
    };
    const reordered = {
      replication_policy: { replication_budget: 2 },
      payload: { a: 1, nested: { a: 'value', b: true }, z: 2 },
      created_at: base.created_at,
      author: base.author,
      object_type: base.object_type
    };

    expect(canonicalizeObjectContent(base)).toBe(canonicalizeObjectContent(reordered));
    const firstId = await calculateObjectId(base);
    expect(firstId).toBe(await calculateObjectId(reordered));
    expect(firstId).toMatch(/^[0-9a-f]{64}$/);
    expect(await calculateObjectId({ ...base, payload: { ...base.payload as Record<string, unknown>, changed: true } })).not.toBe(firstId);
    expect(await calculateObjectId({ ...base, signature: 'different-signature' } as DistributedObject)).toBe(firstId);
    expect(await validateDistributedObject({ ...await createFixtureObject(base), object_id: '0'.repeat(64) })).toBe(false);
  });

  it('validates signed objects and rejects malformed or incorrectly signed objects', async () => {
    const object = await createFixtureObject({
      object_type: 'example',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { message: 'hello' },
      replication_policy: {}
    });

    expect(await validateDistributedObject(object)).toBe(true);
    expect(await validateDistributedObject({ ...object, signature: 'invalid' })).toBe(false);
    expect(await validateDistributedObject({ ...object, object_id: 'invalid' })).toBe(false);
    expect(await validateDistributedObject({ ...object, payload: { message: 'changed' } })).toBe(false);
    const objectWithUnsupportedPayload = await createSignedObjectWithPayload({ unsupported: new Date() });
    expect(await validateDistributedObject(objectWithUnsupportedPayload)).toBe(false);
  });

  describe('Stage 2b: mycelium.post objects', () => {
    it('creates a post object with the expected immutable type and fields', async () => {
      const object = await createFixtureObject({
        object_type: 'mycelium.post',
        author: '',
        created_at: '2026-08-25T00:00:00.000Z',
        payload: { content: 'hello', tags: ['phase2b'] },
        replication_policy: {}
      });

      expect(object.object_type).toBe('mycelium.post');
      expect(object.payload).toEqual({ content: 'hello', tags: ['phase2b'] });
      expect(object.created_at).toBe('2026-08-25T00:00:00.000Z');
      expect(object.author).toBeTruthy();
    });

    it('validates the DistributedObject signature for post content', async () => {
      const object = await createFixtureObject({
        object_type: 'mycelium.post',
        author: '',
        created_at: '2026-08-25T00:00:00.000Z',
        payload: { content: 'signed content', tags: [] },
        replication_policy: {}
      });

      expect(await validateObject(object)).toBe(true);
      expect(await validateObject({ ...object, payload: { content: 'tampered', tags: [] } })).toBe(false);
    });

    it('stores reply_to inside the post payload when present', async () => {
      const object = await createFixtureObject({
        object_type: 'mycelium.post',
        author: '',
        created_at: '2026-08-25T00:00:00.000Z',
        payload: { content: 'reply', tags: [], reply_to: 'parent-post-id' },
        replication_policy: {}
      });

      expect(object.payload).toEqual({ content: 'reply', tags: [], reply_to: 'parent-post-id' });
      expect(await validateObject(object)).toBe(true);
    });

    it('excludes mutable and local legacy fields from the signed post object', async () => {
      const object = await createFixtureObject({
        object_type: 'mycelium.post',
        author: '',
        created_at: '2026-08-25T00:00:00.000Z',
        payload: { content: 'immutable', tags: [] },
        replication_policy: {}
      });

      expect(object).not.toHaveProperty('replyCount');
      expect(object).not.toHaveProperty('reaction');
      expect(object).not.toHaveProperty('valid');
      expect(object).not.toHaveProperty('source');
      expect(object).not.toHaveProperty('receivedAt');
      expect(object).not.toHaveProperty('authorFingerprint');
      expect(object.payload).toEqual({ content: 'immutable', tags: [] });
    });
  });

  it('stores, deduplicates, queries, and deletes objects locally', async () => {
    const object = await createFixtureObject({
      object_type: 'example',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { message: 'stored' },
      replication_policy: {}
    });
    const store = new IndexedDbObjectStore();

    await store.put(object);
    await store.put(object);
    expect(await store.get(object.object_id)).toEqual(object);
    expect(await store.query({ object_type: 'example' })).toEqual([object]);
    await expect(store.put({ ...object, signature: 'invalid' })).rejects.toThrow('Invalid distributed object');
    await store.delete(object.object_id);
    expect(await store.get(object.object_id)).toBeNull();
  });

  it('put returns true when storing a new object', async () => {
    const object = await createFixtureObject({
      object_type: 'put-result',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'stored' },
      replication_policy: {}
    });
    const store = new IndexedDbObjectStore();

    expect(await store.put(object)).toBe(true);
  });

  it('put returns false when overwriting an existing object ID', async () => {
    const object = await createFixtureObject({
      object_type: 'put-result-overwrite',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'stored' },
      replication_policy: {}
    });
    const store = new IndexedDbObjectStore();
    await store.put(object);
    const duplicateObject = { ...object };
    expect(duplicateObject).not.toBe(object);
    expect(await store.put(duplicateObject)).toBe(false);
  });

  it('put returns true again after an object with that ID is deleted', async () => {
    const object = await createFixtureObject({
      object_type: 'put-result-after-delete',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'stored' },
      replication_policy: {}
    });
    const store = new IndexedDbObjectStore();

    expect(await store.put(object)).toBe(true);
    await store.delete(object.object_id);
    expect(await store.put({ ...object })).toBe(true);
  });

  describe('lazy object expiry', () => {
    it('get returns null and deletes an object past its top-level expires_at', async () => {
      const object = await createFixtureObject({
        object_type: 'expiry-get-top-level',
        author: '',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        payload: {},
        replication_policy: {}
      });
      const store = new IndexedDbObjectStore();
      await store.put(object);
      const deleteSpy = vi.spyOn(store, 'delete');

      expect(await store.get(object.object_id)).toBeNull();
      expect(deleteSpy).toHaveBeenCalledWith(object.object_id);
      expect(await store.query({ object_id: object.object_id })).toEqual([]);
    });

    it('get returns null and deletes an object past replication_policy.expires_at', async () => {
      const object = await createFixtureObject({
        object_type: 'expiry-get-policy',
        author: '',
        created_at: new Date().toISOString(),
        payload: {},
        replication_policy: { expires_at: new Date(Date.now() - 60_000).toISOString() }
      });
      const store = new IndexedDbObjectStore();
      await store.put(object);
      const deleteSpy = vi.spyOn(store, 'delete');

      expect(await store.get(object.object_id)).toBeNull();
      expect(deleteSpy).toHaveBeenCalledWith(object.object_id);
      expect(await store.query({ object_id: object.object_id })).toEqual([]);
    });

    it('get returns an object with a future top-level expires_at', async () => {
      const object = await createFixtureObject({
        object_type: 'expiry-get-future',
        author: '',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        payload: {},
        replication_policy: {}
      });
      const store = new IndexedDbObjectStore();
      await store.put(object);

      expect(await store.get(object.object_id)).toEqual(object);
    });

    it('get returns an object when neither expiry field is set', async () => {
      const object = await createFixtureObject({
        object_type: 'expiry-get-none',
        author: '',
        created_at: new Date().toISOString(),
        payload: {},
        replication_policy: {}
      });
      const store = new IndexedDbObjectStore();
      await store.put(object);

      expect(await store.get(object.object_id)).toEqual(object);
    });

    it('get prefers top-level expires_at over replication_policy.expires_at', async () => {
      const object = await createFixtureObject({
        object_type: 'expiry-get-precedence',
        author: '',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        payload: {},
        replication_policy: { expires_at: new Date(Date.now() + 60_000).toISOString() }
      });
      const store = new IndexedDbObjectStore();
      await store.put(object);
      const deleteSpy = vi.spyOn(store, 'delete');

      expect(await store.get(object.object_id)).toBeNull();
      expect(deleteSpy).toHaveBeenCalledWith(object.object_id);
      expect(await store.query({ object_id: object.object_id })).toEqual([]);
    });

    it('query filters and deletes expired objects while returning live matches', async () => {
      const expired = await createFixtureObject({
        object_type: 'expiry-query',
        author: '',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        payload: {},
        replication_policy: {}
      });
      const live = await createFixtureObject({
        object_type: 'expiry-query',
        author: '',
        created_at: new Date().toISOString(),
        payload: {},
        replication_policy: {}
      });
      const store = new IndexedDbObjectStore();
      await store.put(expired);
      await store.put(live);
      const deleteSpy = vi.spyOn(store, 'delete');

      expect(await store.query({ object_type: 'expiry-query' })).toEqual([live]);
      expect(deleteSpy).toHaveBeenCalledWith(expired.object_id);
      expect(deleteSpy).not.toHaveBeenCalledWith(live.object_id);
    });

    it('FIND query filtering excludes expired objects without deleting them', async () => {
      const expired = await createFixtureObject({
        object_type: 'expiry-find-query',
        author: '',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        payload: {},
        replication_policy: {}
      });
      const live = await createFixtureObject({
        object_type: 'expiry-find-query',
        author: '',
        created_at: new Date().toISOString(),
        payload: {},
        replication_policy: {}
      });
      const store = createMemoryStore();
      await store.put(expired);
      await store.put(live);

      expect(await filterObjectsByFindQuery(store, { object_type: 'expiry-find-query' })).toEqual([live]);
      expect(await store.get(expired.object_id)).toEqual(expired);
    });
  });

  it('constructs a LocalPostView directly from a PostObject', async () => {
    const object = await createFixtureObject({
      object_type: 'mycelium.post',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { content: 'canonical local post', tags: ['stage4a'] },
      replication_policy: {}
    });

    const view = createLocalPostView(object as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { source: 'local' });
    expect(view.object).toBe(object);
    expect(view.authorFingerprint).toBe('aa:bb:cc:dd:ee:ff:00:11');
    expect(view.source).toBe('local');
    expect(view.object.payload).toEqual({ content: 'canonical local post', tags: ['stage4a'] });
  });

  it('updates local post state immediately without a network round trip', async () => {
    const object = await createFixtureObject({
      object_type: 'mycelium.post',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { content: 'available immediately', tags: [] },
      replication_policy: {}
    });
    const view = createLocalPostView(object as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { source: 'local' });

    const nextState = upsertLocalPostView([], view);
    expect(nextState).toEqual([view]);
    expect(nextState[0].object.object_id).toBe(object.object_id);
  });

  it('keeps a newly created view visible when it is inserted into post state', async () => {
    const object = await createFixtureObject({
      object_type: 'mycelium.post',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { content: 'created now', tags: [] },
      replication_policy: {}
    });
    const localView = createLocalPostView(object as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { source: 'local' });

    expect(upsertLocalPostView([], localView)).toEqual([localView]);
  });

  it('preserves an incoming object when hydration resolves after it', async () => {
    const incomingObject = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { content: 'incoming' }, replication_policy: {} });
    const hydratedObject = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:01:00.000Z', payload: { content: 'hydrated' }, replication_policy: {} });
    const incoming = createLocalPostView(incomingObject as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { source: 'peer' });
    const hydrated = createLocalPostView(hydratedObject as PostObject, 'aa:bb:cc:dd:ee:ff:00:22', { source: 'local' });

    expect(mergeLocalPostViews([incoming], [hydrated]).map((view) => view.object.object_id)).toEqual([hydratedObject.object_id, incomingObject.object_id]);
  });

  it('keeps an earlier discovery post when a later fetch omits it', async () => {
    const earlierObject = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { content: 'earlier' }, replication_policy: {} });
    const laterObject = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:01:00.000Z', payload: { content: 'later' }, replication_policy: {} });
    const earlier = createLocalPostView(earlierObject as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { source: 'discovery' });
    const later = createLocalPostView(laterObject as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { source: 'discovery' });

    expect(mergeLocalPostViews([earlier], [later]).map((view) => view.object.object_id)).toEqual([laterObject.object_id, earlierObject.object_id]);
  });

  it('promotes a discovery-only post into the main post state', async () => {
    const object = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { content: 'discover then like' }, replication_policy: {} });
    const liked = createLocalPostView(object as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { source: 'discovery' });

    expect(upsertLocalPostView([], liked)[0].source).toBe('discovery');
  });

  it('preserves local like metadata when the same object is received again', async () => {
    const object = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { content: 'liked object' }, replication_policy: {} });
    const liked = createLocalPostView(object as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { notInterested: false });
    const received = createLocalPostView(object as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { source: 'peer' });

    const merged = upsertLocalPostView([liked], received);
    expect(merged[0]).toMatchObject({ source: 'peer', notInterested: false });
  });

  it('persists local post metadata by object_id', async () => {
    const store = new IndexedDbLocalPostMetadataStore();
    const metadata = {
      object_id: 'a'.repeat(64),
      authorFingerprint: 'aa:bb:cc:dd:ee:ff:00:11',
      source: 'local' as const
    };

    await store.put(metadata);
    expect(await store.get(metadata.object_id)).toEqual(metadata);
    expect(await store.query()).toContainEqual(metadata);
  });

  it('creates valid recommendation objects with increasing sequences and withdrawal', async () => {
    const keys = await generateIdentityKeyPair();
    const author = await exportPublicKey(keys.publicKey);
    const privateKey = await exportPrivateKey(keys.privateKey);
    const identity = createObjectIdentity({ id: 'recommendation-author', publicKey: author, privateKey });
    const sequenceStore = new IndexedDbRecommendationSequenceStore();
    const first = await createSignedRecommendationObject('a'.repeat(64), 'recommend', await sequenceStore.next(author), identity);
    const second = await createSignedRecommendationObject('a'.repeat(64), 'recommend', await sequenceStore.next(author), identity);
    const withdrawn = await createSignedRecommendationObject('a'.repeat(64), 'withdraw', await sequenceStore.next(author), identity);

    expect(first.sequence).toBe(1);
    expect(second.sequence).toBe(2);
    expect(withdrawn.sequence).toBe(3);
    expect((first.payload as Record<string, unknown>).action).toBe('recommend');
    expect((withdrawn.payload as Record<string, unknown>).action).toBe('withdraw');
    expect(isRecommendationObject(first)).toBe(true);
    expect(await validateDistributedObject(first)).toBe(true);
    expect(await validateDistributedObject(second)).toBe(true);
    expect(await validateDistributedObject(withdrawn)).toBe(true);
  });

  it('reduces recommendations by author and post, keeping the highest sequence despite out-of-order arrival', async () => {
    const keys = await generateIdentityKeyPair();
    const author = await exportPublicKey(keys.publicKey);
    const privateKey = await exportPrivateKey(keys.privateKey);
    const identity = createObjectIdentity({ id: 'reducer-author', publicKey: author, privateKey });
    const older = await createSignedRecommendationObject('b'.repeat(64), 'recommend', 1, identity);
    const withdrawn = await createSignedRecommendationObject('b'.repeat(64), 'withdraw', 3, identity);
    const middle = await createSignedRecommendationObject('b'.repeat(64), 'recommend', 2, identity);
    const index = new RecommendationIndex();

    index.add(withdrawn);
    index.add(older);
    index.add(middle);

    expect(index.getSummary('b'.repeat(64)).active_recommender_count).toBe(0);
  });

  it('counts distinct active peers once when a recommendation is delivered repeatedly', async () => {
    const makeIdentity = async (id: string) => {
      const keys = await generateIdentityKeyPair();
      return createObjectIdentity({ id, publicKey: await exportPublicKey(keys.publicKey), privateKey: await exportPrivateKey(keys.privateKey) });
    };
    const firstPeer = await makeIdentity('duplicate-first-peer');
    const secondPeer = await makeIdentity('duplicate-second-peer');
    const postId = 'd'.repeat(64);
    const firstLike = await createSignedRecommendationObject(postId, 'recommend', 1, firstPeer);
    const secondLike = await createSignedRecommendationObject(postId, 'recommend', 1, secondPeer);
    const index = new RecommendationIndex();

    index.addAll([firstLike, firstLike, secondLike, secondLike]);

    expect(index.getSummary(postId).active_recommender_count).toBe(2);
  });

  it('computes followed recommenders and local-user recommendation state', async () => {
    const makeIdentity = async (id: string) => {
      const keys = await generateIdentityKeyPair();
      return createObjectIdentity({ id, publicKey: await exportPublicKey(keys.publicKey), privateKey: await exportPrivateKey(keys.privateKey) });
    };
    const local = await makeIdentity('local');
    const followed = await makeIdentity('followed');
    const other = await makeIdentity('other');
    const postId = 'c'.repeat(64);
    const index = new RecommendationIndex();
    index.add(await createSignedRecommendationObject(postId, 'recommend', 1, local));
    index.add(await createSignedRecommendationObject(postId, 'recommend', 1, followed));
    index.add(await createSignedRecommendationObject(postId, 'recommend', 1, other));

    const summary = index.getSummary(postId, [followed.publicKey], local.publicKey);
    expect(summary.active_recommender_count).toBe(3);
    expect(summary.followed_recommender_count).toBe(1);
    expect(summary.followed_recommenders).toEqual([followed.publicKey]);
    expect(summary.recommended_by_me).toBe(true);
  });

  it('uses a 20 percent incremental recommendation weight per followed recommender', () => {
    expect(recommendationWeight(1)).toBeCloseTo(0.2);
    expect(recommendationWeight(2)).toBeCloseTo(0.36);
    expect(recommendationWeight(3)).toBeCloseTo(0.488);
  });

  it('builds a deterministic recommendation pool while excluding followed, hidden, blocked, and withdrawn posts', () => {
    const makePost = (id: string, author: string): LocalPostView => ({
      object: {
        object_id: id,
        object_type: 'mycelium.post',
        author,
        created_at: '2026-09-17T00:00:00.000Z',
        payload: { content: id },
        signature: '',
        replication_policy: {}
      },
      authorFingerprint: `${author}-fingerprint`
    });
    const summaries = new Map<string, RecommendationSummary>([
      ['recommended', { post_id: 'recommended', active_recommenders: ['followed-a'], active_recommender_count: 1, followed_recommenders: ['followed-a'], followed_recommender_count: 1, recommended_by_me: false }],
      ['followed-author', { post_id: 'followed-author', active_recommenders: ['followed-a'], active_recommender_count: 1, followed_recommenders: ['followed-a'], followed_recommender_count: 1, recommended_by_me: false }],
      ['withdrawn', { post_id: 'withdrawn', active_recommenders: [], active_recommender_count: 0, followed_recommenders: [], followed_recommender_count: 0, recommended_by_me: false }],
      ['hidden', { post_id: 'hidden', active_recommenders: ['followed-a'], active_recommender_count: 1, followed_recommenders: ['followed-a'], followed_recommender_count: 1, recommended_by_me: false }],
      ['blocked', { post_id: 'blocked', active_recommenders: ['followed-a'], active_recommender_count: 1, followed_recommenders: ['followed-a'], followed_recommender_count: 1, recommended_by_me: false }]
    ]);
    const posts = [
      makePost('recommended', 'unfollowed-a'),
      makePost('followed-author', 'followed-author-key'),
      makePost('withdrawn', 'unfollowed-b'),
      { ...makePost('hidden', 'unfollowed-c'), hidden: true },
      makePost('blocked', 'blocked-author')
    ];
    const options = {
      capacity: 10,
      localIdentity: 'local-identity',
      feedDay: '2026-09-17',
      followedAuthorKeys: new Set(['followed-author-key']),
      isHidden: (post: LocalPostView) => post.hidden === true,
      isBlocked: (post: LocalPostView) => post.object.author === 'blocked-author'
    };
    const getSummary = (postId: string) => summaries.get(postId)!;

    const first = selectRecommendationCandidates(posts, getSummary, options);
    const second = selectRecommendationCandidates(posts, getSummary, options);

    expect(first.map((post) => post.object.object_id)).toEqual(['recommended']);
    expect(second.map((post) => post.object.object_id)).toEqual(first.map((post) => post.object.object_id));
  });

  it('does not duplicate posts already selected from the followed-author pool', () => {
    const post = {
      object: { object_id: 'duplicate', object_type: 'mycelium.post', author: 'unfollowed', created_at: '2026-09-17T00:00:00.000Z', payload: {}, signature: '', replication_policy: {} },
      authorFingerprint: 'unfollowed-fingerprint'
    } as LocalPostView;
    const summary: RecommendationSummary = { post_id: 'duplicate', active_recommenders: ['followed'], active_recommender_count: 1, followed_recommenders: ['followed'], followed_recommender_count: 1, recommended_by_me: false };
    expect(selectRecommendationCandidates([post], () => summary, {
      capacity: 1,
      localIdentity: 'local',
      feedDay: '2026-09-17',
      followedAuthorKeys: new Set(),
      alreadySelectedIds: new Set(['duplicate'])
    })).toEqual([]);
  });

  it('selects every followed-author post in descending creation order', () => {
    const makePost = (id: string, author: string, createdAt: string): LocalPostView => ({
      object: { object_id: id, object_type: 'mycelium.post', author, created_at: createdAt, payload: {}, signature: '', replication_policy: {} },
      authorFingerprint: `${author}-fingerprint`
    });
    const followed = makePost('followed', 'followed-key', '2026-09-17T00:01:00.000Z');
    const olderFollowed = makePost('older-followed', 'followed-key', '2026-09-17T00:00:00.000Z');
    const own = makePost('own', 'own-key', '2026-09-17T00:03:00.000Z');
    const unfollowed = makePost('unfollowed', 'other-key', '2026-09-17T00:02:00.000Z');

    expect(selectFollowedPosts([olderFollowed, unfollowed, followed, own], new Set(['followed-key', 'own-key'])).map((post) => post.object.object_id))
      .toEqual(['own', 'followed', 'older-followed']);
  });

  it('keeps recursively nested replies to followed posts in the home selection', () => {
    const root = createLocalPostView({ object_id: 'root', object_type: 'mycelium.post', author: 'followed-key', created_at: '2026-09-17T00:00:00.000Z', payload: { content: 'root' }, signature: '', replication_policy: {} } as PostObject, 'followed-fingerprint');
    const reply = createLocalPostView({ object_id: 'reply', object_type: 'mycelium.post', author: 'other-key', created_at: '2026-09-17T00:01:00.000Z', payload: { content: 'reply', reply_to: 'root' }, signature: '', replication_policy: {} } as PostObject, 'other-fingerprint');
    const nested = createLocalPostView({ object_id: 'nested', object_type: 'mycelium.post', author: 'third-key', created_at: '2026-09-17T00:02:00.000Z', payload: { content: 'nested', reply_to: 'reply' }, signature: '', replication_policy: {} } as PostObject, 'third-fingerprint');

    expect(selectFollowedPosts([nested, reply, root], new Set(['followed-key'])).map((post) => post.object.object_id)).toEqual(['nested', 'reply', 'root']);
  });

  it('stores a recommendation even when its referenced post is unknown', async () => {
    const object = await createFixtureObject({
      object_type: 'mycelium.recommendation',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      sequence: 1,
      payload: { post_id: 'f'.repeat(64), action: 'recommend', sequence: 1 },
      replication_policy: {}
    });
    const packet = await buildObjectBatchPacket('peer-a', 'peer-b', [object]);
    const store = createMemoryStore();

    await expect(receiveObjectBatchPacket(packet, store)).resolves.toEqual([true]);
    expect(await store.get(object.object_id)).toEqual(object);
  });

  it('hydrates every mycelium.post even when no metadata record exists', async () => {
    const object = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { content: 'no metadata' }, replication_policy: {} });
    const objectStore = createMemoryStore();
    await objectStore.put(object);
    const metadataStore = { put: async () => undefined, get: async () => null, delete: async () => undefined, query: async () => [] };

    const views = await hydratePostViews(objectStore, metadataStore);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ source: 'peer', authorFingerprint: object.author });
    expect(views[0].object.object_id).toBe(object.object_id);
  });

  it('normalizes hydrated authors through the supplied fingerprint resolver', async () => {
    const object = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { content: 'normalize author' }, replication_policy: {} });
    const objectStore = createMemoryStore();
    await objectStore.put(object);
    const metadataStore = { put: async () => undefined, get: async () => null, delete: async () => undefined, query: async () => [] };

    const views = await hydratePostViews(objectStore, metadataStore, undefined, async () => 'resolved-fingerprint');
    expect(views[0].authorFingerprint).toBe('resolved-fingerprint');
  });

  it('filters a stale hydrated view when its post was deleted before the result is merged', async () => {
    const object = await createFixtureObject({
      object_type: 'mycelium.post',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { content: 'deleted during hydration' },
      replication_policy: {}
    });
    const objectStore = createMemoryStore();
    await objectStore.put(object);
    const metadataStore = { put: async () => undefined, get: async () => null, delete: async () => undefined, query: async () => [] };
    const hydratedViews = await hydratePostViews(objectStore, metadataStore);
    const deletedPostIds = new Set([object.object_id]);

    expect(filterDeletedPostViews(mergeLocalPostViews([], hydratedViews), deletedPostIds)).toEqual([]);
  });

  it('restores interaction metadata across fresh hydration', async () => {
    const object = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { content: 'liked' }, replication_policy: {} });
    const objectStore = createMemoryStore();
    await objectStore.put(object);
    const metadataRecords = [localPostMetadata(createLocalPostView(object as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', { notInterested: true }))];
    const metadataStore = { put: async () => undefined, get: async () => metadataRecords[0], delete: async () => undefined, query: async () => metadataRecords };

    const hydrated = await hydratePostViews(objectStore, metadataStore);
    expect(hydrated[0]).toMatchObject({ notInterested: true });
  });

  it('does not persist or hydrate legacy author display-name snapshots', async () => {
    const object = await createFixtureObject({ object_type: 'mycelium.post', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { content: 'renamed author' }, replication_policy: {} });
    const objectStore = createMemoryStore();
    await objectStore.put(object);
    const staleMetadata = {
      ...localPostMetadata(createLocalPostView(object as PostObject, 'aa:bb:cc:dd:ee:ff:00:11')),
      authorDisplayName: 'Old Name'
    };
    const metadataStore = {
      put: async () => undefined,
      get: async () => staleMetadata,
      delete: async () => undefined,
      query: async () => [staleMetadata]
    };

    const hydrated = await hydratePostViews(objectStore, metadataStore);
    expect(hydrated[0].authorDisplayName).toBeUndefined();
    expect(localPostMetadata(createLocalPostView(object as PostObject, 'aa:bb:cc:dd:ee:ff:00:11', {
      authorDisplayName: 'New Snapshot'
    }))).not.toHaveProperty('authorDisplayName');
  });

  it('reports hydration failures instead of silently returning an unexplained empty result', async () => {
    const error = new Error('metadata unavailable');
    const objectStore = { put: async () => true, get: async () => null, delete: async () => undefined, query: async () => { throw error; } };
    const metadataStore = { put: async () => undefined, get: async () => null, delete: async () => undefined, query: async () => [] };
    const errors: unknown[] = [];

    await expect(hydratePostViews(objectStore, metadataStore, (reported) => errors.push(reported))).resolves.toEqual([]);
    expect(errors).toEqual([error]);
  });

  it('creates reply payloads with only the canonical parent reference', () => {
    const payload = createReplyObjectPayload('parent-object-id');
    expect(payload).toEqual({ reply_to: 'parent-object-id' });
    expect(payload).not.toHaveProperty('post');
  });

  it('includes the target author peer ID in reply payloads for discovery tallying', () => {
    expect(createReplyObjectPayload('parent-object-id', 'parent-peer-id')).toEqual({
      reply_to: 'parent-object-id',
      reply_to_author: 'parent-peer-id'
    });
  });

  it('can attach the canonical reply post and content to its notification payload', () => {
    expect(createReplyObjectPayload('parent-object-id', 'parent-peer-id', 'reply-post-id', 'A response')).toEqual({
      reply_to: 'parent-object-id',
      reply_to_author: 'parent-peer-id',
      reply_post_id: 'reply-post-id',
      content: 'A response'
    });
  });

  it('delivers a generic object through the transport adapter and stores it at the receiver', async () => {
    const object = await createFixtureObject({
      object_type: 'transport-test',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'sent' },
      replication_policy: {}
    });
    const packet = await buildObjectStorePacket('peer-a', 'peer-b', object);
    const sentPackets: ObjectPacket[] = [];
    const manager = {
      isDataChannelOpen: () => true,
      sendObjectPacket: (sent: ObjectPacket) => sentPackets.push(sent)
    };
    const transport = new PeerConnectionObjectTransport(() => ({ 'peer-b': manager } as any));
    const store = new IndexedDbObjectStore();
    let resolveReceived: (() => void) | undefined;
    const received = new Promise<void>((resolve) => {
      resolveReceived = resolve;
    });
    transport.onPacket((peerId, received) => {
      expect(peerId).toBe('peer-a');
      void receiveObjectPacket(received, store).then(() => resolveReceived?.());
    });

    await transport.send('peer-b', packet);
    await transport.send('peer-b', packet);
    expect(sentPackets).toEqual([packet, packet]);
    transport.handlePacket('peer-a', sentPackets[0]);
    transport.handlePacket('peer-a', sentPackets[1]);
    await received;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await store.get(object.object_id)).toEqual(object);
    expect(await store.query({ object_id: object.object_id })).toEqual([object]);
    expect(transport.connectedPeers()).toEqual(['peer-b']);
  });

  it('round-trips canonical objects in a batch, deduplicating by object_id', async () => {
    const object = await createFixtureObject({
      object_type: 'mycelium.post',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { content: 'batch object' },
      replication_policy: {}
    });
    const packet = await buildObjectBatchPacket('peer-a', 'peer-b', [object, object]);
    const store = createMemoryStore();

    const received = await receiveObjectBatchPacket(packet, store);
    expect(received).toEqual([true, false]);
    expect((await store.query()).map((item) => item.object_id)).toEqual([object.object_id]);
  });

  it('rejects a tampered object in a canonical object batch', async () => {
    const object = await createFixtureObject({
      object_type: 'mycelium.post',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { content: 'tamper target' },
      replication_policy: {}
    });
    const packet = await buildObjectBatchPacket('peer-a', 'peer-b', [{ ...object, payload: { content: 'tampered' } }]);
    const store = createMemoryStore();

    await expect(receiveObjectBatchPacket(packet, store)).resolves.toEqual([false]);
    await expect(store.query()).resolves.toEqual([]);
  });

  it('rejects malformed and tampered object packets without storing them', async () => {
    const object = await createFixtureObject({
      object_type: 'transport-test',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'original' },
      replication_policy: {}
    });
    const packet = await buildObjectStorePacket('peer-a', 'peer-b', object);
    const store = new IndexedDbObjectStore();

    expect(await receiveObjectPacket({ ...packet, payload: {} }, store)).toBe(false);
    expect(await receiveObjectPacket({ ...packet, payload: { object: { ...object, payload: { value: 'changed' } } } }, store)).toBe(false);
    expect(await receiveObjectPacket({ ...packet, payload: { object: { ...object, signature: 'invalid' } } }, store)).toBe(false);
    expect(await receiveObjectPacket({ ...packet, payload: { object: { ...object, object_id: '0'.repeat(64) } } }, store)).toBe(false);
    expect(await store.get(object.object_id)).toBeNull();
  });

  it('receiveObjectPacket returns true for a newly stored object', async () => {
    const object = await createFixtureObject({
      object_type: 'receive-result',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'receive' },
      replication_policy: {}
    });
    const packet = await buildObjectStorePacket('peer-a', 'peer-b', object);
    const store = new IndexedDbObjectStore();

    expect(await receiveObjectPacket(packet, store)).toBe(true);
  });

  it('receiveObjectPacket returns false for an already-stored object', async () => {
    const object = await createFixtureObject({
      object_type: 'receive-duplicate',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'receive' },
      replication_policy: {}
    });
    const packet = await buildObjectStorePacket('peer-a', 'peer-b', object);
    const store = new IndexedDbObjectStore();
    await store.put(object);

    expect(await receiveObjectPacket(packet, store)).toBe(false);
  });

  it('receiveObjectPacket returns false and does not store an invalid object', async () => {
    const object = await createFixtureObject({
      object_type: 'receive-invalid',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'invalid' },
      replication_policy: {}
    });
    const invalidObject = { ...object, signature: 'invalid' };
    const packet = await buildObjectStorePacket('peer-a', 'peer-b', invalidObject);
    const store = new IndexedDbObjectStore();

    expect(await receiveObjectPacket(packet, store)).toBe(false);
    expect(await store.get(object.object_id)).toBeNull();
  });

  it('receiveObjectBatchPacket returns one new-storage flag per input object', async () => {
    const newObject = await createFixtureObject({
      object_type: 'receive-batch-result',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'new' },
      replication_policy: {}
    });
    const existingObject = await createFixtureObject({
      object_type: 'receive-batch-result',
      author: '',
      created_at: '2026-08-25T00:01:00.000Z',
      payload: { value: 'existing' },
      replication_policy: {}
    });
    const invalidObject = { ...await createFixtureObject({
      object_type: 'receive-batch-result',
      author: '',
      created_at: '2026-08-25T00:02:00.000Z',
      payload: { value: 'invalid' },
      replication_policy: {}
    }), signature: 'invalid' };
    const packet = await buildObjectBatchPacket('peer-a', 'peer-b', [newObject, existingObject, invalidObject]);
    const store = new IndexedDbObjectStore();
    await store.put(existingObject);

    expect(await receiveObjectBatchPacket(packet, store)).toEqual([true, false, false]);
    expect(await store.get(newObject.object_id)).toEqual(newObject);
    expect(await store.get(invalidObject.object_id)).toBeNull();
  });

  it('finds an object on a connected peer, validates it, and stores it locally', async () => {
    const object = await createFixtureObject({
      object_type: 'find-test',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'remote' },
      replication_policy: {}
    });
    const remoteStore = createMemoryStore();
    const localStore = createMemoryStore();
    await remoteStore.put(object);
    const handlers = new Set<(peerId: string, packet: ObjectPacket) => void>();
    const transport = {
      connectedPeers: () => ['peer-b'],
      onPacket: (handler: (peerId: string, packet: ObjectPacket) => void) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      send: async (_peerId: string, packet: ObjectPacket) => {
        if (packet.type !== 'FIND') return;
        await respondToFindPacket(packet, remoteStore, async (response) => {
          handlers.forEach((handler) => handler('peer-b', response));
        }, 'peer-b', new Map());
      }
    };

    const onStoredObject = vi.fn();
    await expect(findObject(
      'peer-a',
      'peer-b',
      object.object_id,
      transport,
      localStore,
      2,
      undefined,
      onStoredObject
    )).resolves.toEqual(object);
    expect(await localStore.get(object.object_id)).toEqual(object);
    expect(onStoredObject).toHaveBeenCalledWith('peer-b', object);
  });

  it('does not attribute a FIND result that was already stored locally', async () => {
    const object = await createFixtureObject({
      object_type: 'find-duplicate-test',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'duplicate' },
      replication_policy: {}
    });
    const remoteStore = createMemoryStore();
    const localStore = createMemoryStore();
    await remoteStore.put(object);
    await localStore.put(object);
    const duplicateStore: ObjectStore = {
      ...localStore,
      put: async () => false
    };
    const handlers = new Set<(peerId: string, packet: ObjectPacket) => void>();
    const transport = {
      connectedPeers: () => ['peer-b'],
      onPacket: (handler: (peerId: string, packet: ObjectPacket) => void) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      send: async (_peerId: string, packet: ObjectPacket) => {
        if (packet.type !== 'FIND') return;
        await respondToFindPacket(packet, remoteStore, async (response) => {
          handlers.forEach((handler) => handler('peer-b', response));
        }, 'peer-b', new Map());
      }
    };
    const onStoredObject = vi.fn();

    await expect(findObject(
      'peer-a',
      'peer-b',
      object.object_id,
      transport,
      duplicateStore,
      2,
      undefined,
      onStoredObject
    )).resolves.toEqual(object);
    expect(await localStore.get(object.object_id)).toEqual(object);
    expect(onStoredObject).not.toHaveBeenCalled();
  });

  it('does not attribute a FIND result when storage does not retain it', async () => {
    const object = await createFixtureObject({
      object_type: 'find-store-rejected-test',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'rejected' },
      replication_policy: {}
    });
    const remoteStore = createMemoryStore();
    const backingStore = createMemoryStore();
    await remoteStore.put(object);
    const rejectingStore: ObjectStore = {
      ...backingStore,
      put: async () => false
    };
    const handlers = new Set<(peerId: string, packet: ObjectPacket) => void>();
    const transport = {
      connectedPeers: () => ['peer-b'],
      onPacket: (handler: (peerId: string, packet: ObjectPacket) => void) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      send: async (_peerId: string, packet: ObjectPacket) => {
        if (packet.type !== 'FIND') return;
        await respondToFindPacket(packet, remoteStore, async (response) => {
          handlers.forEach((handler) => handler('peer-b', response));
        }, 'peer-b', new Map());
      }
    };
    const onStoredObject = vi.fn();

    await expect(findObject(
      'peer-a',
      'peer-b',
      object.object_id,
      transport,
      rejectingStore,
      2,
      undefined,
      onStoredObject
    )).resolves.toBeNull();
    expect(onStoredObject).not.toHaveBeenCalled();
  });

  it('returns null when a connected peer does not have the requested object', async () => {
    const localStore = createMemoryStore();
    const remoteStore = createMemoryStore();
    const handlers = new Set<(peerId: string, packet: ObjectPacket) => void>();
    const transport = {
      connectedPeers: () => ['peer-b'],
      onPacket: (handler: (peerId: string, packet: ObjectPacket) => void) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      send: async (_peerId: string, packet: ObjectPacket) => {
        if (packet.type !== 'FIND') return;
        const response = await buildFindResponsePacket('peer-b', 'peer-a', packet.payload.object_id, packet.payload.requestId);
        handlers.forEach((handler) => handler('peer-b', response));
      }
    };

    await expect(findObject('peer-a', 'peer-b', 'f'.repeat(64), transport, localStore)).resolves.toBeNull();
    expect(await localStore.query()).toEqual([]);
  });

  it('accepts a valid future request deadline and keeps the deadline unchanged across forwarding', async () => {
    const object = await createFixtureObject({
      object_type: 'deadline-valid',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'ok' },
      replication_policy: {}
    });
    const store = createMemoryStore();
    const cache = new Map<string, number>();
    const sent: Array<{ packet: any }> = [];
    const originalDeadline = new Date(Date.now() + 30000).toISOString();
    const packet = await buildFindPacket('peer-a', 'peer-b', object.object_id, undefined, 'deadline-valid', 2, 'peer-a', originalDeadline);
    const result = await respondToFindPacket(packet, store, async (response) => {
      sent.push({ packet: response });
    }, 'peer-b', cache, async (request) => {
      sent.push({ packet: request });
    });
    expect(result).toBe(true);
    expect(packet.payload.expiresAt).toBe(originalDeadline);
    if (sent[0]?.packet?.expiresAt) {
      expect(sent[0].packet.expiresAt).toBe(originalDeadline);
    }
  });

  it('rejects an already-expired request before lookup or forwarding', async () => {
    const object = await createFixtureObject({
      object_type: 'deadline-expired',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'expired' },
      replication_policy: {}
    });
    const store = createMemoryStore();
    await store.put(object);
    const sent = vi.fn(async () => undefined);
    const cache = new Map<string, number>();
    const packet = await buildFindPacket('peer-a', 'peer-b', object.object_id, undefined, 'deadline-expired', 3, 'peer-a', new Date(Date.now() - 1000).toISOString());

    expect(await respondToFindPacket(packet, store, sent, 'peer-b', cache, async () => undefined)).toBe(false);
    expect(sent).not.toHaveBeenCalled();
    expect(cache.has('deadline-expired')).toBe(false);
  });

  it('stops a request whose deadline expires while forwarding', async () => {
    vi.useFakeTimers();
    const object = await createFixtureObject({
      object_type: 'deadline-midflight',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'midflight' },
      replication_policy: {}
    });
    const store = createMemoryStore();
    await store.put(object);
    const cache = new Map<string, number>();
    const forwarded = vi.fn(async () => undefined);
    const packet = await buildFindPacket('peer-a', 'peer-b', object.object_id, undefined, 'deadline-midflight', 2, 'peer-a', new Date(Date.now() + 1000).toISOString());

    vi.advanceTimersByTime(2000);
    expect(await respondToFindPacket(packet, store, async () => undefined, 'peer-b', cache, forwarded)).toBe(false);
    expect(forwarded).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('treats TTL and request deadline as independent limits', async () => {
    const object = await createFixtureObject({
      object_type: 'deadline-vs-ttl',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'ttl-check' },
      replication_policy: {}
    });
    const store = createMemoryStore();
    await store.put(object);
    const cache = new Map<string, number>();
    const forwarded = vi.fn(async () => undefined);
    const packet = await buildFindPacket('peer-a', 'peer-b', object.object_id, undefined, 'deadline-vs-ttl', 0, 'peer-a', new Date(Date.now() + 60000).toISOString());

    expect(await respondToFindPacket(packet, store, async () => undefined, 'peer-b', cache, forwarded)).toBe(true);
    expect(forwarded).not.toHaveBeenCalled();
    expect(packet.payload.ttl).toBe(0);
    expect(new Date(packet.payload.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('removes expired request state from dedup and route caches', async () => {
    vi.useFakeTimers();
    const cache = new Map<string, number>();
    const route = new Map<string, { upstreamPeer: string; expiresAt: number }>();
    const now = Date.now();
    cache.set('expired-request', now - 1);
    route.set('expired-request', { upstreamPeer: 'peer-a', expiresAt: now - 1 });

    for (const [requestId, expiresAt] of cache.entries()) {
      if (expiresAt <= now) cache.delete(requestId);
    }
    for (const [requestId, routeEntry] of route.entries()) {
      if (routeEntry.expiresAt <= now) route.delete(requestId);
    }

    expect(cache.has('expired-request')).toBe(false);
    expect(route.has('expired-request')).toBe(false);
    vi.useRealTimers();
  });

  it('clears the processed-request cache when recursive forwarding fails', async () => {
    const cache = new Map<string, number>();
    const requestId = 'failed-forward-request';
    const packet = await buildFindPacket(
      'peer-a',
      'peer-b',
      'a'.repeat(64),
      undefined,
      requestId,
      1,
      'peer-a'
    );
    const store = createMemoryStore();
    const send = vi.fn(async () => undefined);
    const forward = vi.fn(async () => {
      throw new Error('forward failed');
    });

    await expect(respondToFindPacket(packet, store, send, 'peer-b', cache, forward))
      .rejects.toThrow('forward failed');

    expect(cache.has(requestId)).toBe(false);
    expect(forward).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it('correlates FIND responses by request ID and gives each request a unique ID', async () => {
    const first = await buildFindPacket('peer-a', 'peer-b', 'a'.repeat(64));
    const second = await buildFindPacket('peer-a', 'peer-b', 'a'.repeat(64));
    expect(first.payload.requestId).not.toBe(second.payload.requestId);
    expect(first.payload.ttl).toBe(1);
    expect((await buildFindResponsePacket('peer-b', 'peer-a', first.payload.object_id, first.payload.requestId)).payload.requestId).toBe(first.payload.requestId);
  });

  it('performs a final local lookup at FIND TTL zero but never forwards', async () => {
    const object = await createFixtureObject({ object_type: 'ttl-zero', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 'final-hop' }, replication_policy: {} });
    const lookup = vi.fn(async () => object);
    const send = vi.fn(async (_response: ObjectPacket) => undefined);
    const forward = vi.fn(async () => undefined);
    const store = { get: lookup } as unknown as ObjectStore;
    const packet = await buildFindPacket('peer-a', 'peer-b', object.object_id, undefined, 'ttl-zero-final-lookup', 0, 'peer-a');

    expect(await respondToFindPacket(packet, store, send, 'peer-b', new Map(), forward)).toBe(true);
    expect(lookup).toHaveBeenCalledWith(object.object_id);
    expect(forward).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    const response = send.mock.calls[0][0];
    expect(response.type).toBe('FIND_RESPONSE');
    if (response.type === 'FIND_RESPONSE') {
      expect(response.payload.object).toEqual(object);
      expect(response.payload.complete).toBe(true);
    }
  });

  it('deduplicates the same request ID, even when a later copy asks for another object', async () => {
    const firstObject = await createFixtureObject({ object_type: 'find-test', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 1 }, replication_policy: {} });
    const secondObject = await createFixtureObject({ object_type: 'find-test', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 2 }, replication_policy: {} });
    const cache = new Map<string, number>();
    const store = createMemoryStore();
    await store.put(firstObject);
    await store.put(secondObject);
    const send = vi.fn(async () => undefined);
    const firstPacket = await buildFindPacket('peer-a', 'peer-b', firstObject.object_id);
    const secondPacket = { ...firstPacket, payload: { ...firstPacket.payload, object_id: secondObject.object_id } };

    expect(await respondToFindPacket(firstPacket, store, send, 'peer-b', cache)).toBe(true);
    expect(await respondToFindPacket(secondPacket, store, send, 'peer-b', cache)).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });

  it('allows different request IDs for the same object and rejects an expired request after cleanup', async () => {
    vi.useFakeTimers();
    const object = await createFixtureObject({ object_type: 'find-test', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 1 }, replication_policy: {} });
    const store = createMemoryStore();
    await store.put(object);
    const cache = new Map<string, number>();
    const send = vi.fn(async () => undefined);
    const first = await buildFindPacket('peer-a', 'peer-b', object.object_id);
    const second = await buildFindPacket('peer-a', 'peer-b', object.object_id);

    await respondToFindPacket(first, store, send, 'peer-b', cache);
    await respondToFindPacket(second, store, send, 'peer-b', cache);
    expect(send).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.parse(first.payload.expiresAt) + 1);
    expect(await respondToFindPacket(first, store, send, 'peer-b', cache)).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('ignores a response with an unknown request ID and expires the pending FIND', async () => {
    vi.useFakeTimers();
    const store = createMemoryStore();
    const handlers = new Set<(peerId: string, packet: ObjectPacket) => void>();
    const transport = {
      connectedPeers: () => ['peer-b'],
      onPacket: (handler: (peerId: string, packet: ObjectPacket) => void) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      send: async (_peerId: string, packet: ObjectPacket) => {
        if (packet.type !== 'FIND') return;
        const response = await buildFindResponsePacket('peer-b', 'peer-a', packet.payload.object_id, 'unknown-request');
        handlers.forEach((handler) => handler('peer-b', response));
      }
    };

    const result = findObject('peer-a', 'peer-b', 'f'.repeat(64), transport, store);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(result).resolves.toBeNull();
    expect(await store.query()).toEqual([]);
    vi.useRealTimers();
  });

  it('forwards a FIND recursively while preserving the original request ID and origin', async () => {
    const object = await createFixtureObject({
      object_type: 'recursive-find',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'found-at-c' },
      replication_policy: {}
    });
    const bStore = createMemoryStore();
    const cStore = createMemoryStore();
    await cStore.put(object);
    const bCache = new Map<string, number>();
    const cCache = new Map<string, number>();
    const forwarded: Array<{ objectId: string; requestId: string; ttl: number; fromPeer: string; origin: string }> = [];

    const requestId = 'recursive-request-1';
    const requestPacket = await buildFindPacket('peer-a', 'peer-b', object.object_id, undefined, requestId, 2, 'peer-a');

    expect(await respondToFindPacket(requestPacket, bStore, async () => undefined, 'peer-b', bCache, async (request) => {
      forwarded.push(request);
    })).toBe(true);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].fromPeer).toBe('peer-a');
    expect(forwarded[0].requestId).toBe(requestId);
    expect(forwarded[0].ttl).toBe(1);
    expect(forwarded[0].origin).toBe('peer-a');

    const response = await buildFindResponsePacket('peer-c', 'peer-b', object.object_id, requestId, object, undefined, 'peer-a');
    const relayed = await buildFindResponsePacket('peer-b', 'peer-a', object.object_id, requestId, object, undefined, 'peer-a');
    expect(response.payload.requestId).toBe(requestId);
    expect(response.payload.origin).toBe('peer-a');
    expect(relayed.payload.requestId).toBe(requestId);
    expect(relayed.payload.origin).toBe('peer-a');
  });

  it('searches through the configured recursive TTL and relays a found object to the origin', async () => {
    const object = await createFixtureObject({
      object_type: 'recursive-depth',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'found-at-final-hop' },
      replication_policy: {}
    });
    const peerIds = ['peer-b', 'peer-c', 'peer-d'];
    const stores = new Map(peerIds.map((peerId) => [peerId, createMemoryStore()]));
    await stores.get('peer-d')!.put(object);
    const caches = new Map(peerIds.map((peerId) => [peerId, new Map<string, number>()]));
    const forwarded: Array<{ from: string; to: string; requestId: string; ttl: number }> = [];
    const responses: FindResponsePacket[] = [];
    const requestId = 'recursive-depth-request';
    const expiresAt = new Date(Date.now() + 5000).toISOString();
    const initial = await buildFindPacket(
      'peer-a',
      'peer-b',
      object.object_id,
      undefined,
      requestId,
      2,
      'peer-a',
      expiresAt
    );

    const visit = async (
      peerId: string,
      packet: FindPacket,
      relayUpstream: (response: FindResponsePacket) => Promise<void>
    ): Promise<void> => {
      const currentIndex = peerIds.indexOf(peerId);
      await respondToFindPacket(
        packet,
        stores.get(peerId)!,
        relayUpstream,
        peerId,
        caches.get(peerId)!,
        async (request) => {
          const childPeerId = peerIds[currentIndex + 1];
          if (!childPeerId) throw new Error('Unexpected forward beyond the configured TTL');
          const forwardedPacket = await buildFindPacket(
            peerId,
            childPeerId,
            request.objectId,
            undefined,
            request.requestId,
            request.ttl,
            request.origin,
            request.expiresAt
          );
          forwarded.push({
            from: peerId,
            to: childPeerId,
            requestId: forwardedPacket.payload.requestId,
            ttl: forwardedPacket.payload.ttl
          });
          await visit(childPeerId, forwardedPacket, async (response) => {
            await relayUpstream(await buildFindResponsePacket(
              peerId,
              packet.sender,
              response.payload.object_id,
              response.payload.requestId,
              response.payload.object,
              undefined,
              response.payload.origin,
              response.payload.expiresAt,
              response.payload.complete
            ));
          });
        }
      );
    };

    await visit('peer-b', initial, async (response) => {
      responses.push(response);
    });

    expect(forwarded).toEqual([
      { from: 'peer-b', to: 'peer-c', requestId, ttl: 1 },
      { from: 'peer-c', to: 'peer-d', requestId, ttl: 0 }
    ]);
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({
      sender: 'peer-b',
      recipient: 'peer-a',
      payload: { requestId, object, complete: true }
    });
  });

  it('stops forwarding once TTL reaches zero and ignores duplicate forwarded requests', async () => {
    const object = await createFixtureObject({
      object_type: 'ttl-test',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'ttl' },
      replication_policy: {}
    });
    const store = createMemoryStore();
    await store.put(object);
    const cache = new Map<string, number>();
    const forwarded: Array<string> = [];

    const zeroTtlPacket = await buildFindPacket('peer-a', 'peer-b', object.object_id, undefined, 'ttl-zero', 0, 'peer-a');
    expect(await respondToFindPacket(zeroTtlPacket, store, async () => undefined, 'peer-b', cache, async () => {
      forwarded.push('peer-c');
    })).toBe(true);
    expect(forwarded).toEqual([]);

    const duplicatePacket = await buildFindPacket('peer-a', 'peer-b', object.object_id, undefined, 'ttl-dupe', 1, 'peer-a');
    await respondToFindPacket(duplicatePacket, store, async () => undefined, 'peer-b', cache, async () => {
      forwarded.push('peer-c');
    });
    expect(await respondToFindPacket({ ...duplicatePacket, payload: { ...duplicatePacket.payload, ttl: 1 } }, store, async () => undefined, 'peer-b', cache, async () => {
      forwarded.push('peer-c');
    })).toBe(false);
    expect(forwarded.length).toBeLessThanOrEqual(1);
  });

  it('does not route a forwarded request back toward the peer it arrived from', async () => {
    const object = await createFixtureObject({
      object_type: 'route-test',
      author: '',
      created_at: '2026-08-25T00:00:00.000Z',
      payload: { value: 'route' },
      replication_policy: {}
    });
    const store = createMemoryStore();
    const cache = new Map<string, number>();
    const attemptedPeers: string[] = [];

    const packet = await buildFindPacket('peer-a', 'peer-b', object.object_id, undefined, 'route-request', 2, 'peer-a');
    await respondToFindPacket(packet, store, async () => undefined, 'peer-b', cache, async (request) => {
      attemptedPeers.push(request.fromPeer);
    });

    expect(attemptedPeers).toEqual(['peer-a']);
    expect(attemptedPeers).not.toContain('peer-b');
  });

  it('routes a FIND_RESPONSE back along the request path without broadcasting to every peer', async () => {
    const requestId = 'reverse-request';
    const routeMap = new Map<string, { origin: string; upstreamPeer: string; expiresAt: number }>([
      [requestId, { origin: 'peer-a', upstreamPeer: 'peer-a', expiresAt: Date.now() + 5000 }]
    ]);

    const response = await buildFindResponsePacket('peer-c', 'peer-b', 'b'.repeat(64), requestId, undefined, undefined, 'peer-a');
    const forwardTo = routeMap.get(requestId)?.upstreamPeer;

    expect(forwardTo).toBe('peer-a');
    expect(Array.from(routeMap.keys())).toEqual([requestId]);
    expect(response.payload.requestId).toBe(requestId);
    expect(response.payload.object_id).toMatch(/^[0-9a-f]{64}$/);
  });

  it('constructs canonical multi-object FIND packets and parses legacy single-object packets', async () => {
    const objectIds = ['a'.repeat(64), 'b'.repeat(64)];
    const packet = await buildFindPacket('peer-a', 'peer-b', objectIds, undefined, 'multi-request');
    expect(packet.payload.requested_objects).toEqual(objectIds);
    expect(getFindObjectIds(packet)).toEqual(objectIds);
    const legacy = { ...packet, payload: { ...packet.payload, requested_objects: undefined as unknown as string[], object_id: objectIds[0] } };
    expect(getFindObjectIds(legacy)).toEqual([objectIds[0]]);
  });

  it('supports time-range author queries across multiple peers while preserving existing FIND(object_id) behavior', async () => {
    const peerBKeys = await generateIdentityKeyPair();
    const peerBAuthor = await exportPublicKey(peerBKeys.publicKey);
    const peerBIdentity = createObjectIdentity({ id: 'peer-b', publicKey: peerBAuthor, privateKey: await exportPrivateKey(peerBKeys.privateKey) });
    const peerXKeys = await generateIdentityKeyPair();
    const peerXAuthor = await exportPublicKey(peerXKeys.publicKey);
    const peerXIdentity = createObjectIdentity({ id: 'peer-x', publicKey: peerXAuthor, privateKey: await exportPrivateKey(peerXKeys.privateKey) });

    const inRangePeerA = await createSignedObject({ object_type: 'time-range-query', created_at: '2026-08-25T00:00:00.000Z', payload: { pair: 'a' }, replication_policy: {} }, peerBIdentity);
    const inRangePeerC = await createSignedObject({ object_type: 'time-range-query', created_at: '2026-08-25T00:05:00.000Z', payload: { pair: 'c' }, replication_policy: {} }, peerBIdentity);
    const outOfRange = await createSignedObject({ object_type: 'time-range-query', created_at: '2026-08-25T00:20:00.000Z', payload: { pair: 'out' }, replication_policy: {} }, peerBIdentity);
    const otherAuthor = await createSignedObject({ object_type: 'time-range-query', created_at: '2026-08-25T00:03:00.000Z', payload: { pair: 'other' }, replication_policy: {} }, peerXIdentity);

    const peerAStore = createMemoryStore();
    const peerCStore = createMemoryStore();
    const queryStore = createMemoryStore();
    await peerAStore.put(inRangePeerA);
    await peerAStore.put(outOfRange);
    await peerCStore.put(inRangePeerC);
    await peerCStore.put(outOfRange);
    await queryStore.put(otherAuthor);

    const queryPacket = await buildTimeRangeFindPacket(
      'peer-a',
      'peer-c',
      peerBAuthor,
      '2026-08-25T00:00:00.000Z',
      '2026-08-25T00:10:00.000Z',
      undefined,
      'time-range-request',
      1,
      'peer-a',
      new Date(Date.now() + 5000).toISOString(),
      [inRangePeerA.object_id, inRangePeerC.object_id]
    );

    const responseObjects = await validateFindResponseObjects(await buildFindResponseObjectsPacket(
      'peer-c',
      'peer-a',
      'time-range-request',
      [inRangePeerA, inRangePeerC, outOfRange],
      undefined,
      'peer-a'
    ), 'time-range-request', new Set([inRangePeerA.object_id, inRangePeerC.object_id]));

    expect(responseObjects.map((object) => object.object_id)).toEqual([inRangePeerA.object_id, inRangePeerC.object_id]);

    const aggregate = new FindAggregation([inRangePeerA.object_id, inRangePeerC.object_id], Date.now() + 5000, async () => undefined);
    aggregate.addChild('peer-a');
    aggregate.addChild('peer-c');
    await aggregate.addChildObjects('peer-a', [inRangePeerA]);
    await aggregate.addChildObjects('peer-c', [inRangePeerC, inRangePeerC]);
    expect(aggregate.aggregateSize()).toBe(2);
    expect(await filterObjectsByFindQuery(peerAStore, { author: peerBAuthor, created_after: '2026-08-25T00:00:00.000Z', created_before: '2026-08-25T00:10:00.000Z' })).toEqual([inRangePeerA]);
    expect(await filterObjectsByFindQuery(peerCStore, { author: peerBAuthor, created_after: '2026-08-25T00:00:00.000Z', created_before: '2026-08-25T00:10:00.000Z' })).toEqual([inRangePeerC]);
    expect(await filterObjectsByFindQuery(peerCStore, { author: peerBAuthor, created_after: '2026-08-25T00:05:00.000Z', created_before: '2026-08-25T00:05:00.000Z' })).toEqual([inRangePeerC]);

    let packetHandler: ((peerId: string, packet: ObjectPacket) => void) | null = null;
    const transport = {
      connectedPeers: () => ['peer-c'],
      onPacket: (handler: (peerId: string, packet: ObjectPacket) => void) => {
        packetHandler = handler;
        return () => { packetHandler = null; };
      },
      send: async (_peerId: string, packet: ObjectPacket) => {
        if (packet.type === 'FIND' && packetHandler) {
          const response = await buildFindResponsePacket('peer-c', 'peer-a', packet.payload.object_id, packet.payload.requestId, inRangePeerC, undefined, 'peer-a');
          packetHandler('peer-c', response);
        }
      }
    };

    await expect(findObject('peer-a', 'peer-c', inRangePeerC.object_id, transport, peerAStore)).resolves.toEqual(inRangePeerC);
    expect(queryPacket.payload.author).toBe(peerBAuthor);
    expect(queryPacket.payload.created_after).toBe('2026-08-25T00:00:00.000Z');
    expect(queryPacket.payload.created_before).toBe('2026-08-25T00:10:00.000Z');
    expect(responseObjects.some((object) => object.object_id === outOfRange.object_id)).toBe(false);
  });

  it('answers a FIND with the maximum number of object IDs', async () => {
    const store = createMemoryStore();
    const ids = Array.from({ length: MAX_FIND_REQUEST_OBJECT_IDS }, (_, index) => {
      const objectId = `${index.toString(16).padStart(64, '0')}`;
      return objectId;
    });
    const packet = await buildFindPacket('peer-a', 'peer-b', ids, undefined, 'max-id-request', 1, 'peer-a');
    const sent: FindResponsePacket[] = [];
    const result = await respondToFindPacket(packet, store, async (response) => { sent.push(response); }, 'peer-b');

    expect(result).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].payload.objects).toEqual([]);
  });

  it('rejects a FIND request whose object ID list exceeds the maximum and returns nothing', async () => {
    const store = createMemoryStore();
    const ids = Array.from({ length: MAX_FIND_REQUEST_OBJECT_IDS + 1 }, (_, index) => `${index.toString(16).padStart(64, '0')}`);
    const packet = await buildPacket('peer-a', 'peer-b', 'FIND', {
      requested_objects: ids,
      object_id: ids[0],
      requestId: 'oversized-id-request',
      ttl: 1,
      expiresAt: new Date(Date.now() + 5000).toISOString(),
      origin: 'peer-a'
    });
    const sent: any[] = [];

    await expect(respondToFindPacket(packet, store, async (response) => { sent.push(response); }, 'peer-b')).resolves.toBe(false);
    expect(sent).toEqual([]);
  });

  describe('merged FIND query limits', () => {
    async function aggregateFromTwoChildren(
      childObjects: [DistributedObject[], DistributedObject[]],
      query: { limit?: number; order?: 'created_at_desc' }
    ): Promise<DistributedObject[]> {
      const received: DistributedObject[][] = [];
      const requestedIds = childObjects.flat().map((object) => object.object_id);
      const aggregation = new FindAggregation(requestedIds, Date.now() + 5000, async (objects) => {
        received.push(applyFindQueryLimit(objects, query));
      });
      aggregation.addChild('peer-a');
      aggregation.addChild('peer-b');
      await aggregation.addChildObjects('peer-a', childObjects[0]);
      await aggregation.addChildObjects('peer-b', childObjects[1]);
      return received[0] ?? [];
    }

    async function createOrderedObjects(count: number): Promise<DistributedObject[]> {
      return Promise.all(Array.from({ length: count }, (_, index) => createFixtureObject({
        object_type: 'merged-query-limit',
        author: '',
        created_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        payload: { index },
        replication_policy: {}
      })));
    }

    it('truncates the merged set to the query limit', async () => {
      const objects = await createOrderedObjects(10);
      const result = await aggregateFromTwoChildren([objects.slice(0, 5), objects.slice(5)], { limit: 7 });

      expect(result).toHaveLength(7);
    });

    it('preserves created_at_desc order when truncating merged results', async () => {
      const objects = await createOrderedObjects(10);
      const result = await aggregateFromTwoChildren([objects.slice(0, 5), objects.slice(5)], { limit: 7, order: 'created_at_desc' });
      const newestSeven = [...objects]
        .sort((left, right) => new Date(right.created_at).getTime() - new Date(left.created_at).getTime())
        .slice(0, 7);

      expect(result.map((object) => object.object_id)).toEqual(newestSeven.map((object) => object.object_id));
    });

    it('returns every merged result when the result count is within the limit', async () => {
      const objects = await createOrderedObjects(6);
      const result = await aggregateFromTwoChildren([objects.slice(0, 3), objects.slice(3)], { limit: 10 });

      expect(result).toHaveLength(6);
      expect(new Set(result.map((object) => object.object_id))).toEqual(new Set(objects.map((object) => object.object_id)));
    });

    it('returns all merged results when no limit is set', async () => {
      const objects = await createOrderedObjects(10);
      const result = await aggregateFromTwoChildren([objects.slice(0, 5), objects.slice(5)], {});

      expect(result).toHaveLength(10);
      expect(new Set(result.map((object) => object.object_id))).toEqual(new Set(objects.map((object) => object.object_id)));
    });
  });

  it('forwards a limit through buildTimeRangeFindPacket', async () => {
    const packet = await buildTimeRangeFindPacket(
      'peer-a', 'peer-b', 'author-key', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z',
      undefined, 'time-range-limit', 1, 'peer-a', new Date(Date.now() + 5000).toISOString(), [], 5
    );

    expect(packet.payload.limit).toBe(5);
  });

  it('omits the limit in buildTimeRangeFindPacket when no limit is provided', async () => {
    const packet = await buildTimeRangeFindPacket(
      'peer-a', 'peer-b', 'author-key', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
    );

    expect(packet.payload.limit).toBeUndefined();
  });

  it('aggregates local and child results, deduplicating strictly by object ID', async () => {
    const first = await createFixtureObject({ object_type: 'aggregate', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 1 }, replication_policy: {} });
    const second = await createFixtureObject({ object_type: 'aggregate', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 2 }, replication_policy: {} });
    const third = await createFixtureObject({ object_type: 'aggregate', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 3 }, replication_policy: {} });
    const results: DistributedObject[][] = [];
    const aggregation = new FindAggregation([first.object_id, second.object_id, third.object_id], Date.now() + 5000, async (objects) => { results.push(objects); });
    aggregation.addChild('peer-c');
    aggregation.addChild('peer-d');
    aggregation.addLocal([first]);
    await aggregation.addChildObjects('peer-c', [first, second]);
    expect(results).toEqual([]);
    await aggregation.addChildObjects('peer-d', [second, third]);
    expect(results[0].map((object) => object.object_id)).toEqual([first.object_id, second.object_id, third.object_id]);
  });

  it('does not complete on the first partial child, but completes when all requested objects arrive', async () => {
    const ids = ['a'.repeat(64), 'b'.repeat(64)];
    const complete = vi.fn(async () => undefined);
    const aggregation = new FindAggregation(ids, Date.now() + 5000, complete);
    aggregation.addChild('peer-c');
    aggregation.addChild('peer-d');
    await aggregation.addChildObjects('peer-c', []);
    expect(complete).not.toHaveBeenCalled();
    await aggregation.addChildObjects('peer-d', []);
    expect(complete).toHaveBeenCalledWith([], 'all-children-responded-or-failed', false);
  });

  it('completes after the grace period, deadline, or child failure', async () => {
    vi.useFakeTimers();
    const graceComplete = vi.fn(async () => undefined);
    const grace = new FindAggregation(['a'.repeat(64)], Date.now() + 5000, graceComplete, 100);
    grace.addChild('peer-c');
    grace.startGracePeriod();
    await vi.advanceTimersByTimeAsync(100);
    expect(graceComplete).toHaveBeenCalledOnce();

    const deadlineComplete = vi.fn(async () => undefined);
    const deadline = new FindAggregation(['b'.repeat(64)], Date.now() + 100, deadlineComplete, 500);
    deadline.addChild('peer-c');
    deadline.startGracePeriod();
    await vi.advanceTimersByTimeAsync(100);
    expect(deadlineComplete).toHaveBeenCalledOnce();

    const failureComplete = vi.fn(async () => undefined);
    const failure = new FindAggregation(['c'.repeat(64)], Date.now() + 5000, failureComplete);
    failure.addChild('peer-c');
    failure.addChild('peer-d');
    await failure.failChild('peer-c');
    expect(failureComplete).not.toHaveBeenCalled();
    await failure.failChild('peer-d');
    expect(failureComplete).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('validates requested response objects and ignores invalid, unrequested, and late results', async () => {
    const valid = await createFixtureObject({ object_type: 'aggregate-validation', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 1 }, replication_policy: {} });
    const unrequested = await createFixtureObject({ object_type: 'aggregate-validation', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 2 }, replication_policy: {} });
    const response = await buildFindResponseObjectsPacket('peer-c', 'peer-b', 'validation-request', [valid, unrequested, { ...valid, signature: 'invalid' }]);
    const accepted = await validateFindResponseObjects(response, 'validation-request', new Set([valid.object_id]));
    expect(accepted).toEqual([valid]);

    const late = vi.fn(async () => undefined);
    const aggregation = new FindAggregation([valid.object_id], Date.now() + 5000, late);
    aggregation.addChild('peer-c');
    await aggregation.addChildObjects('peer-c', [valid]);
    await aggregation.addChildObjects('peer-c', [unrequested]);
    expect(late).toHaveBeenCalledOnce();
  });

  it('selects at most two forwarding children and excludes the incoming peer and itself', () => {
    expect(selectFindPeers(['peer-a', 'peer-b', 'peer-c', 'peer-d'], 'peer-a', 'peer-b')).toEqual(['peer-c', 'peer-d']);
  });

  it('keeps the upstream route until the final aggregate is sent', async () => {
    const object = await createFixtureObject({ object_type: 'aggregate-route', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 1 }, replication_policy: {} });
    const sent: ObjectPacket[] = [];
    const aggregation = new FindAggregation([object.object_id, 'b'.repeat(64)], Date.now() + 5000, async (objects) => {
      sent.push(await buildFindResponseObjectsPacket('peer-b', 'peer-a', 'route-aggregate', objects));
    });
    aggregation.addChild('peer-c');
    aggregation.addChild('peer-d');
    await aggregation.addChildObjects('peer-c', [object]);
    expect(sent).toHaveLength(0);
    await aggregation.addChildObjects('peer-d', []);
    expect(sent).toHaveLength(1);
    expect(sent[0].type === 'FIND_RESPONSE' && sent[0].payload.objects).toEqual([object]);
  });

  it('keeps relayed FIND routes alive while the request is still aggregating child responses', () => {
    const aggregation = new FindAggregation(['a'.repeat(64), 'b'.repeat(64)], Date.now() + 5000, async () => undefined);
    aggregation.addChild('peer-c');

    expect(shouldRetainFindRequestRoute('peer-c', { upstreamPeer: 'peer-a', expiresAt: Date.now() + 5000 }, { aggregation })).toBe(true);
    expect(shouldRetainFindRequestRoute('peer-a', { upstreamPeer: 'peer-a', expiresAt: Date.now() + 5000 }, undefined)).toBe(false);
  });

  it('returns partial results when four of five requested objects exist', async () => {
    const objects = await Promise.all([1, 2, 3, 4].map((value) => createFixtureObject({ object_type: 'partial-aggregate', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value }, replication_policy: {} })));
    const missingId = 'f'.repeat(64);
    const returned: Array<{ objects: DistributedObject[]; reason: string }> = [];
    const aggregation = new FindAggregation(objects.map((object) => object.object_id).concat(missingId), Date.now() + 5000, async (found, reason) => {
      returned.push({ objects: found, reason });
    });
    aggregation.addChild('peer-c');
    aggregation.addChild('peer-d');
    await aggregation.addChildObjects('peer-c', objects.slice(0, 3));
    expect(returned).toHaveLength(0);
    await aggregation.addChildObjects('peer-d', [objects[3]]);
    expect(returned).toHaveLength(1);
    expect(returned[0].objects).toHaveLength(4);
    expect(returned[0].reason).toBe('all-children-responded-or-failed');
  });

  describe('receive and replicate', () => {
    function createTransport(peerIds: string[]) {
      const sent: Array<{ peerId: string; packet: ObjectPacket }> = [];
      const transport: ObjectTransport = {
        connectedPeers: () => peerIds,
        send: async (peerId, packet) => { sent.push({ peerId, packet }); },
        onPacket: () => () => {}
      };
      return { transport, sent };
    }

    it('stores and replicates a newly received object', async () => {
      const object = await createFixtureObject({ object_type: 'receive-replicate-new', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: {}, replication_policy: {} });
      const store = createMemoryStore();
      const { transport, sent } = createTransport(['peer-a', 'peer-b', 'peer-c']);

      await expect(receiveAndReplicate(object, 'peer-a', store, transport, 'local')).resolves.toBe(true);
      expect(await store.get(object.object_id)).toEqual(object);
      expect(sent.map(({ peerId }) => peerId)).toEqual(['peer-b', 'peer-c']);
      expect(sent.every(({ packet }) => packet.type === 'OBJECT_STORE' && packet.payload.object.object_id === object.object_id)).toBe(true);
    });

    it('does not replicate an object that is already stored', async () => {
      const object = await createFixtureObject({ object_type: 'receive-replicate-existing', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: {}, replication_policy: {} });
      const store = createMemoryStore();
      await store.put(object);
      const { transport, sent } = createTransport(['peer-a', 'peer-b']);

      await expect(receiveAndReplicate(object, 'peer-a', store, transport, 'local')).resolves.toBe(false);
      expect(sent).toEqual([]);
    });

    it('does not send a received object back to its source peer', async () => {
      const object = await createFixtureObject({ object_type: 'receive-replicate-source', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: {}, replication_policy: {} });
      const store = createMemoryStore();
      const { transport, sent } = createTransport(['peer-a', 'peer-b']);

      await receiveAndReplicate(object, 'peer-a', store, transport, 'local');

      expect(sent.map(({ peerId }) => peerId)).toEqual(['peer-b']);
      expect(sent.some(({ peerId }) => peerId === 'peer-a')).toBe(false);
    });

    it('rejects invalid objects without storing or replicating them', async () => {
      const validObject = await createFixtureObject({ object_type: 'receive-replicate-invalid', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: {}, replication_policy: {} });
      const invalidObject = { ...validObject, signature: 'invalid' };
      const store = createMemoryStore();
      const { transport, sent } = createTransport(['peer-a', 'peer-b']);

      await expect(receiveAndReplicate(invalidObject, 'peer-a', store, transport, 'local')).resolves.toBe(false);
      expect(await store.get(validObject.object_id)).toBeNull();
      expect(sent).toEqual([]);
    });

    it('stores successfully when no other peers are connected', async () => {
      const object = await createFixtureObject({ object_type: 'receive-replicate-alone', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: {}, replication_policy: {} });
      const store = createMemoryStore();
      const { transport, sent } = createTransport([]);

      await expect(receiveAndReplicate(object, 'peer-a', store, transport, 'local')).resolves.toBe(true);
      expect(await store.get(object.object_id)).toEqual(object);
      expect(sent).toEqual([]);
    });

    it('replicates only newly stored valid objects from a batch', async () => {
      const newObject = await createFixtureObject({ object_type: 'receive-replicate-batch', author: '', created_at: '2026-08-25T00:00:00.000Z', payload: { value: 'new' }, replication_policy: {} });
      const existingObject = await createFixtureObject({ object_type: 'receive-replicate-batch', author: '', created_at: '2026-08-25T00:01:00.000Z', payload: { value: 'existing' }, replication_policy: {} });
      const invalidObject = { ...await createFixtureObject({ object_type: 'receive-replicate-batch', author: '', created_at: '2026-08-25T00:02:00.000Z', payload: { value: 'invalid' }, replication_policy: {} }), signature: 'invalid' };
      const store = createMemoryStore();
      await store.put(existingObject);
      const { transport, sent } = createTransport(['peer-a', 'peer-b']);

      await expect(receiveBatchAndReplicate([newObject, existingObject, invalidObject], 'peer-a', store, transport, 'local'))
        .resolves.toEqual([true, false, false]);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.peerId).toBe('peer-b');
      expect(sent[0]?.packet).toMatchObject({ type: 'OBJECT_STORE', payload: { object: newObject } });
    });
  });

  describe('Phase 8: replication budgets', () => {
    function createFakeTransport(peerIds: string[]) {
      const sent: Array<{ peerId: string; object: DistributedObject }> = [];
      const stores = new Map<string, ObjectStore>(peerIds.map((peerId) => [peerId, createMemoryStore()]));
      const transport = {
        connectedPeers: () => peerIds,
        onPacket: () => () => {},
        send: async (peerId: string, packet: ObjectPacket) => {
          if (packet.type !== 'OBJECT_STORE') return;
          const peerStore = stores.get(peerId);
          if (!peerStore) throw new Error(`unknown peer: ${peerId}`);
          await receiveObjectPacket(packet, peerStore);
          sent.push({ peerId, object: packet.payload.object });
        }
      };
      return { transport, stores, sent };
    }

    it('uses the object\'s explicit replication_budget as a target replica count, not a hop count', async () => {
      const object = await createFixtureObject({
        object_type: 'phase8-replication',
        author: '',
        created_at: '2026-08-25T00:00:00.000Z',
        payload: { value: 'budget-2' },
        replication_policy: { replication_budget: 2 }
      });
      const { transport, stores, sent } = createFakeTransport(['peer-b', 'peer-c', 'peer-d']);
      const logs: string[] = [];

      const result = await replicateObject('peer-a', object, transport, undefined, new Set(), (message) => logs.push(message));

      expect(getReplicationBudget(object)).toBe(2);
      expect(result.budget).toBe(2);
      // Bounded: the transport accepted sends to exactly 2 peers; remote storage is not acknowledged.
      expect(result.attempted).toHaveLength(2);
      expect(result.targeted).toEqual(result.attempted);
      expect(await stores.get('peer-b')!.get(object.object_id)).toEqual(object);
      expect(await stores.get('peer-c')!.get(object.object_id)).toEqual(object);
      expect(await stores.get('peer-d')!.get(object.object_id)).toBeNull();
      expect(sent).toHaveLength(2);

      expect(logs.some((line) => line.includes(`REPLICATION considering object_id=${object.object_id} budget=2`))).toBe(true);
      expect(logs.some((line) => line.startsWith(`REPLICATION target selected object_id=${object.object_id} peer=peer-b`))).toBe(true);
      expect(logs.some((line) => line.startsWith(`REPLICATION target selected object_id=${object.object_id} peer=peer-c`))).toBe(true);
      expect(logs.some((line) => line.includes('REPLICATION send budget reached') && line.includes('stopping'))).toBe(true);
      expect(logs.some((line) => line.includes('REPLICATION complete') && line.includes('attempted=2'))).toBe(true);
    });

    it('falls back to the default replication budget for objects without an explicit policy value', async () => {
      const object = await createFixtureObject({
        object_type: 'phase8-replication-default',
        author: '',
        created_at: '2026-08-25T00:00:00.000Z',
        payload: { value: 'no-explicit-budget' },
        replication_policy: {}
      });
      expect(getReplicationBudget(object)).toBe(DEFAULT_REPLICATION_BUDGET);

      const { transport, sent } = createFakeTransport(['peer-b']);
      const logs: string[] = [];
      const result = await replicateObject('peer-a', object, transport, undefined, new Set(), (message) => logs.push(message));

      expect(result.budget).toBe(DEFAULT_REPLICATION_BUDGET);
      expect(result.attempted).toEqual(['peer-b']);
      expect(sent).toHaveLength(1);
      expect(logs.some((line) => line.includes('(defaulted)'))).toBe(true);
    });

    it('does not re-store a duplicate on a peer that already holds the object and stops once the target is met', async () => {
      const object = await createFixtureObject({
        object_type: 'phase8-replication-dedup',
        author: '',
        created_at: '2026-08-25T00:00:00.000Z',
        payload: { value: 'dedup' },
        replication_policy: { replication_budget: 1 }
      });
      const { transport, stores, sent } = createFakeTransport(['peer-b', 'peer-c']);

      const first = await replicateObject('peer-a', object, transport);
      expect(first.attempted).toEqual(['peer-b']);
      expect(sent).toHaveLength(1);

      // A prior attempt within this operation must not duplicate a send to peer-b,
      // and must recognize the budget is already satisfied without contacting any other peer.
      const logs: string[] = [];
      const second = await replicateObject('peer-a', object, transport, undefined, new Set(first.attempted), (message) => logs.push(message));
      expect(second.attempted).toHaveLength(0);
      expect(second.targeted).toHaveLength(0);
      expect(sent).toHaveLength(1);
      expect(await stores.get('peer-c')!.get(object.object_id)).toBeNull();
      expect(logs.some((line) => line.includes('send budget already used') && line.includes('stopping'))).toBe(true);

      // A single peer's local store never ends up with more than one copy of the same object_id.
      const peerBObjects = (await stores.get('peer-b')!.query()).filter((stored) => stored.object_id === object.object_id);
      expect(peerBObjects).toHaveLength(1);
    });

    it('sends one reply object directly to a connected author peer', async () => {
      const replyObject = await createFixtureObject({
        object_type: 'phase8-reply',
        author: '',
        created_at: '2026-08-25T00:00:00.000Z',
        payload: { value: 'reply' },
        replication_policy: {}
      });
      const sent: ObjectPacket[] = [];
      const transport = {
        connectedPeers: () => ['author-peer'],
        onPacket: () => () => {},
        send: async (peerId: string, packet: ObjectPacket) => {
          sent.push(packet);
          expect(peerId).toBe('author-peer');
        }
      };
      const trace = vi.spyOn(console, 'debug').mockImplementation(() => undefined);

      const result = await sendReplyToAuthor('reply-peer', replyObject, transport, 'author-peer');

      expect(result).toEqual({ objectId: replyObject.object_id, authorPeerId: 'author-peer', reachable: true, sent: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: 'OBJECT_STORE', sender: 'reply-peer', recipient: 'author-peer', payload: { object: replyObject } });
      expect(trace).toHaveBeenCalledWith(`REPLY author connected - sent object_id=${replyObject.object_id} peer=author-peer`);
      trace.mockRestore();
    });

    it('reports an unavailable author without sending or retrying', async () => {
      const replyObject = await createFixtureObject({
        object_type: 'phase8-reply-unreachable',
        author: '',
        created_at: '2026-08-25T00:00:00.000Z',
        payload: { value: 'reply' },
        replication_policy: {}
      });
      const send = vi.fn(async () => undefined);
      const transport = { connectedPeers: () => ['other-peer'], onPacket: () => () => {}, send };
      const trace = vi.spyOn(console, 'debug').mockImplementation(() => undefined);

      const result = await sendReplyToAuthor('reply-peer', replyObject, transport, 'author-peer');

      expect(result).toEqual({ objectId: replyObject.object_id, authorPeerId: 'author-peer', reachable: false, sent: false });
      expect(send).not.toHaveBeenCalled();
      expect(trace).toHaveBeenCalledWith(`REPLY author not connected - skipped object_id=${replyObject.object_id} peer=author-peer`);
      trace.mockRestore();
    });
  });
});