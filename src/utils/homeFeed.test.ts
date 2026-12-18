import { describe, expect, it, vi } from 'vitest';
import { selectFollowedPosts, type LocalPostView, type RecommendationSummary } from '../object-layer';
import { composeHomeFeed, countRecentFollowedPosts, diversifyHomeFeedPosts, selectHomeFeedBaselinePosts, sortHomeFeedPosts } from './homeFeed';
import {
  DEFAULT_HOME_FEED_TARGET_PER_HOUR,
  EMPTY_HOME_FEED_INJECTION_STATE,
  HomeFeedInjectionScheduler,
  homeFeedInjectionStorageKey,
  isValidHomeFeedTarget,
  parseHomeFeedInjectionState
} from './homeFeedInjection';

function makePost(
  id: string,
  author = 'author-a',
  createdAt = '2026-12-13T10:00:00.000Z'
): LocalPostView {
  return {
    object: {
      object_id: id,
      object_type: 'mycelium.post',
      author,
      created_at: createdAt,
      payload: { content: id, tags: [] },
      signature: 'signature',
      replication_policy: {}
    },
    authorFingerprint: author
  };
}

const summary = (postId: string): RecommendationSummary => ({
  post_id: postId,
  active_recommenders: [],
  active_recommender_count: 0,
  followed_recommenders: [],
  followed_recommender_count: 0,
  recommended_by_me: false
});

describe('Home feed baseline selection', () => {
  it('includes the local author and replies to local posts without counting them as followed posts', () => {
    const own = makePost('own-post', 'my-public-key');
    const reply = {
      ...makePost('reply-to-own', 'other-author'),
      object: {
        ...makePost('reply-to-own', 'other-author').object,
        payload: { content: 'reply', tags: [], reply_to: 'own-post' }
      }
    };
    const followed = makePost('followed-post', 'followed-key');
    const unrelated = makePost('unrelated', 'unfollowed-key');
    const baseline = selectHomeFeedBaselinePosts(
      [own, reply, followed, unrelated],
      new Set(['followed-key']),
      new Set(['my-public-key', 'my-fingerprint'])
    );

    expect(baseline.map((post) => post.object.object_id)).toEqual([
      'own-post', 'reply-to-own', 'followed-post'
    ]);
    const followedOnly = selectFollowedPosts(
      [own, reply, followed, unrelated],
      new Set(['followed-key'])
    );
    expect(countRecentFollowedPosts(followedOnly, Date.parse('2026-12-13T10:30:00.000Z'))).toBe(1);
  });
});

describe('hourly Home feed injection', () => {
  it('defaults to ten new posts per hour and migrates older threshold settings', () => {
    expect(DEFAULT_HOME_FEED_TARGET_PER_HOUR).toBe(10);
    expect(EMPTY_HOME_FEED_INJECTION_STATE).toEqual({ targetPerHour: 10, injections: [] });
    expect(parseHomeFeedInjectionState(JSON.stringify({
      recommendationThreshold: 2,
      discoveryThreshold: 6,
      recommendationPostsSinceInjection: 3,
      discoveryPostsSinceInjection: 7,
      injections: [{ postId: 'old-injection', source: 'discovery', injectedAt: 123 }]
    }))).toEqual({
      targetPerHour: 10,
      injections: [{ postId: 'old-injection', source: 'discovery', injectedAt: 123 }]
    });
  });

  it('validates a target from zero through one hundred', () => {
    expect([0, 1, 10, 100].every(isValidHomeFeedTarget)).toBe(true);
    expect([-1, 1.5, 101, Number.NaN, Number.POSITIVE_INFINITY].some(isValidHomeFeedTarget)).toBe(false);
    const scheduler = new HomeFeedInjectionScheduler(EMPTY_HOME_FEED_INJECTION_STATE, vi.fn());
    expect(() => scheduler.setTargetPerHour(101)).toThrow('between 0 and 100');
  });

  it('fills the hourly deficit with a balanced recommendation/discovery mix', () => {
    const persist = vi.fn();
    const scheduler = new HomeFeedInjectionScheduler(EMPTY_HOME_FEED_INJECTION_STATE, persist);
    const changed = scheduler.reconcile(4, new Set(['followed-1']), {
      recommendations: ['rec-1', 'rec-2', 'rec-3', 'rec-4'],
      discovery: ['disc-1', 'disc-2', 'disc-3', 'disc-4']
    }, 1_000);

    expect(changed).toBe(true);
    expect(scheduler.getState().injections).toEqual([
      { postId: 'rec-1', source: 'recommendation', injectedAt: 1_000 },
      { postId: 'rec-2', source: 'recommendation', injectedAt: 1_000 },
      { postId: 'rec-3', source: 'recommendation', injectedAt: 1_000 },
      { postId: 'disc-1', source: 'discovery', injectedAt: 1_000 },
      { postId: 'disc-2', source: 'discovery', injectedAt: 1_000 },
      { postId: 'disc-3', source: 'discovery', injectedAt: 1_000 }
    ]);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('fills a new user feed from discovery when there are no followed posts', () => {
    const scheduler = new HomeFeedInjectionScheduler(EMPTY_HOME_FEED_INJECTION_STATE, vi.fn());
    scheduler.reconcile(0, new Set(), {
      recommendations: [],
      discovery: Array.from({ length: 12 }, (_, index) => `post-${index}`)
    }, 50_000);
    expect(scheduler.getState().injections).toHaveLength(10);
    expect(scheduler.getState().injections.every((item) => item.source === 'discovery')).toBe(true);
  });

  it('clears discovery injections when the user sets the target to zero', () => {
    const scheduler = new HomeFeedInjectionScheduler({
      targetPerHour: 10,
      injections: [{ postId: 'old-discovery', source: 'discovery', injectedAt: 100 }]
    }, vi.fn());
    scheduler.setTargetPerHour(0);
    expect(scheduler.getState()).toEqual({ targetPerHour: 0, injections: [] });
  });

  it('treats the target as a minimum, never a hard cap on followed posts', () => {
    const scheduler = new HomeFeedInjectionScheduler(EMPTY_HOME_FEED_INJECTION_STATE, vi.fn());
    expect(scheduler.reconcile(14, new Set(), {
      recommendations: ['rec-1'],
      discovery: ['disc-1']
    }, 100)).toBe(false);
    expect(scheduler.getState().injections).toEqual([]);
  });

  it('counts only recent injections toward the current hour and never injects a package twice', () => {
    const scheduler = new HomeFeedInjectionScheduler({
      targetPerHour: 2,
      injections: [{ postId: 'old', source: 'discovery', injectedAt: 1 }]
    }, vi.fn());
    scheduler.reconcile(0, new Set(), {
      recommendations: ['old', 'rec-new'],
      discovery: ['disc-new']
    }, 2 * 60 * 60 * 1000);
    expect(scheduler.getState().injections).toEqual([
      { postId: 'old', source: 'discovery', injectedAt: 1 },
      { postId: 'rec-new', source: 'recommendation', injectedAt: 7_200_000 },
      { postId: 'disc-new', source: 'discovery', injectedAt: 7_200_000 }
    ]);
    expect(scheduler.reconcile(0, new Set(), {
      recommendations: ['old', 'rec-new'],
      discovery: ['disc-new']
    }, 7_200_001)).toBe(false);
  });

  it('reconciles when the target changes and persists the new value', () => {
    const persist = vi.fn();
    const scheduler = new HomeFeedInjectionScheduler(EMPTY_HOME_FEED_INJECTION_STATE, persist);
    expect(scheduler.setTargetPerHour(4)).toBe(true);
    expect(scheduler.getState().targetPerHour).toBe(4);
    expect(scheduler.setTargetPerHour(4)).toBe(false);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('keeps the original package timestamp while local injection time controls feed ordering', () => {
    const original = makePost('old-discovery', 'peer-a', '2020-01-01T00:00:00.000Z');
    const feed = composeHomeFeed({
      baseline: [makePost('followed', 'followed-peer', '2026-12-13T09:00:00.000Z')],
      recommendations: [],
      discovery: [original],
      injections: [{ postId: 'old-discovery', source: 'discovery', injectedAt: 900 }],
      getRecommendationSummary: summary,
      replyCounts: new Map()
    });
    const injected = feed.find((post) => post.object.object_id === 'old-discovery');
    expect(injected?.injectedAt).toBe(900);
    expect(injected?.object.created_at).toBe('2020-01-01T00:00:00.000Z');
  });

  it('deduplicates IDs across candidate pools and includes only recorded injection occurrences', () => {
    const feed = composeHomeFeed({
      baseline: [makePost('shared-base'), makePost('followed-1')],
      recommendations: [makePost('shared-base'), makePost('shared-candidate'), makePost('unrecorded-rec')],
      discovery: [makePost('shared-base'), makePost('shared-candidate'), makePost('discovery-high'), makePost('unrecorded-discovery')],
      injections: [
        { postId: 'shared-base', source: 'recommendation', injectedAt: 1 },
        { postId: 'shared-candidate', source: 'recommendation', injectedAt: 2 },
        { postId: 'shared-candidate', source: 'discovery', injectedAt: 3 },
        { postId: 'discovery-high', source: 'discovery', injectedAt: 4 }
      ],
      getRecommendationSummary: summary,
      replyCounts: new Map([['discovery-high', 10]])
    });

    expect(feed.map((post) => post.object.object_id)).toEqual([
      'shared-base', 'followed-1', 'shared-candidate', 'discovery-high'
    ]);
    expect(feed.find((post) => post.object.object_id === 'shared-candidate')?.homeFeedSource).toBe('recommendation');
    expect(feed.find((post) => post.object.object_id === 'shared-candidate')?.injectedAt).toBe(2);
    expect(feed.find((post) => post.object.object_id === 'shared-candidate')?.recommendationSummary)
      .toEqual(summary('shared-candidate'));
  });

  it('counts only followed posts inside the rolling hour window', () => {
    const now = Date.parse('2026-12-13T10:00:00.000Z');
    expect(countRecentFollowedPosts([
      makePost('inside', 'peer-a', '2026-12-13T09:30:00.000Z'),
      makePost('outside', 'peer-a', '2026-12-13T08:59:59.000Z'),
      makePost('future', 'peer-a', '2026-12-13T10:00:01.000Z')
    ], now)).toBe(1);
  });

  it('prioritizes recent followed posts, then keeps injected posts in local arrival order', () => {
    const now = Date.parse('2026-12-13T10:00:00.000Z');
    const followedOld = { ...makePost('followed-old', 'followed', '2026-12-13T08:00:00.000Z'), homeFeedSource: 'followed' as const };
    const followedNew = { ...makePost('followed-new', 'followed', '2026-12-13T09:30:00.000Z'), homeFeedSource: 'followed' as const };
    const recommendation = { ...makePost('recommendation'), homeFeedSource: 'recommendation' as const, injectedAt: now - 5_000 };
    const discovery = { ...makePost('discovery'), homeFeedSource: 'discovery' as const, injectedAt: now - 5_000 };

    expect(sortHomeFeedPosts([
      discovery,
      followedOld,
      recommendation,
      followedNew
    ], now).map((post) => post.object.object_id)).toEqual([
      'followed-new',
      'recommendation',
      'discovery',
      'followed-old'
    ]);
  });

  it('keeps each identity home-feed schedule isolated', () => {
    expect(homeFeedInjectionStorageKey('alice')).not.toBe(homeFeedInjectionStorageKey('bob'));
    expect(() => homeFeedInjectionStorageKey(' ')).toThrow('identity ID');
  });

  it('retries the hourly shortfall when candidates arrive after an empty discovery pool', () => {
    const scheduler = new HomeFeedInjectionScheduler({ targetPerHour: 2, injections: [] }, vi.fn());
    expect(scheduler.reconcile(0, new Set(), { recommendations: [], discovery: [] }, 1_000)).toBe(false);
    expect(scheduler.reconcile(0, new Set(), {
      recommendations: ['rec-later'],
      discovery: ['disc-later']
    }, 2_000)).toBe(true);
    expect(scheduler.getState().injections.map((item) => item.postId)).toEqual(['rec-later', 'disc-later']);
  });

  it('interleaves discovery posts from different peers before taking another from the same peer', () => {
    const posts = [
      makePost('a1', 'author-a'),
      makePost('a2', 'author-a'),
      makePost('a3', 'author-a'),
      makePost('b1', 'author-b'),
      makePost('b2', 'author-b'),
      makePost('c1', 'author-c')
    ];
    const diversified = diversifyHomeFeedPosts(posts, 'identity:hour');
    expect(new Set(diversified.slice(0, 3).map((post) => post.authorFingerprint)).size).toBe(3);
    expect(diversifyHomeFeedPosts(posts, 'identity:hour').map((post) => post.object.object_id))
      .toEqual(diversified.map((post) => post.object.object_id));
  });
});
