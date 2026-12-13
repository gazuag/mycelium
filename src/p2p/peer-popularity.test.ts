import { describe, expect, it } from 'vitest';
import type { ObjectSupplyObservation } from './local-observations';
import { combinePeerPopularityScores, estimateLocalPeerPopularity } from './peer-popularity';

const now = Date.parse('2026-12-13T12:00:00.000Z');

function supply(
  objectId: string,
  authorPeerId: string,
  options: Partial<ObjectSupplyObservation> = {}
): ObjectSupplyObservation {
  return {
    id: `supplier:${objectId}`,
    supplier_peer_id: 'supplier-peer',
    supplier_identity_kind: 'session',
    object_id: objectId,
    object_type: 'mycelium.post',
    object_author: 'author-public-key',
    object_author_verified: true,
    object_author_peer_id: authorPeerId,
    validated: true,
    first_observed_at: new Date(now).toISOString(),
    last_observed_at: new Date(now).toISOString(),
    updated_at: new Date(now).toISOString(),
    expires_at: new Date(now + 90 * 24 * 60 * 60 * 1000).toISOString(),
    ...options
  };
}

describe('local peer popularity', () => {
  it('counts unique packages once even when several suppliers delivered them', () => {
    const scores = estimateLocalPeerPopularity([
      supply('same-object', 'author-a'),
      supply('same-object', 'author-a', { id: 'another-supplier:same-object', supplier_peer_id: 'another-supplier' }),
      supply('other-object', 'author-a'),
      supply('third-object', 'author-b')
    ], now);
    expect(scores.find((item) => item.peer_id === 'author-a')?.package_count).toBe(2);
    expect(scores.find((item) => item.peer_id === 'author-b')?.package_count).toBe(1);
  });

  it('counts a reply package for both its author and its reply target', () => {
    const scores = estimateLocalPeerPopularity([
      supply('reply-1', 'reply-author', { reply_to_author_peer_id: 'parent-author' })
    ], now);
    expect(scores.map((item) => item.peer_id).sort()).toEqual(['parent-author', 'reply-author']);
    expect(scores.every((item) => item.package_count === 1)).toBe(true);
  });

  it('backfills authors from local posts and deduplicates them against supply observations', () => {
    const scores = estimateLocalPeerPopularity(
      [supply('existing-post', 'author-a')],
      now,
      [
        { object_id: 'existing-post', author_peer_id: 'author-a' },
        { object_id: 'older-post', author_peer_id: 'author-b', reply_to_author_peer_id: 'author-a' }
      ]
    );
    expect(scores.find((item) => item.peer_id === 'author-a')?.package_count).toBe(2);
    expect(scores.find((item) => item.peer_id === 'author-b')?.package_count).toBe(1);
  });

  it('ignores expired, invalid and non-content object observations', () => {
    const scores = estimateLocalPeerPopularity([
      supply('expired', 'author-a', { expires_at: new Date(now - 1).toISOString() }),
      supply('private', 'author-b', { object_type: 'mycelium.dm' }),
      ({ ...supply('unvalidated', 'author-c'), validated: false } as unknown as ObjectSupplyObservation)
    ], now);
    expect(scores).toEqual([]);
  });

  it('excludes the local identity from the comparison cohort and suggestions', () => {
    const scores = estimateLocalPeerPopularity([
      supply('own-1', 'self'),
      supply('own-2', 'self'),
      supply('other-1', 'peer-a'),
      supply('other-2', 'peer-b')
    ], now, [], new Set(['self']));
    expect(scores.map((item) => item.peer_id).sort()).toEqual(['peer-a', 'peer-b']);
    expect(scores.every((item) => item.score === 5.5)).toBe(true);
  });

  it('uses a bounded logarithmic relative score around the peer-group average', () => {
    const observations = [
      ...Array.from({ length: 20 }, (_, index) => supply(`a-${index}`, 'author-a')),
      ...Array.from({ length: 2 }, (_, index) => supply(`b-${index}`, 'author-b'))
    ];
    const scores = estimateLocalPeerPopularity(observations, now);
    const prolific = scores.find((item) => item.peer_id === 'author-a')!;
    const quieter = scores.find((item) => item.peer_id === 'author-b')!;
    expect(prolific.score).toBeGreaterThan(quieter.score);
    expect(prolific.score).toBeLessThanOrEqual(10);
    expect(quieter.score).toBeGreaterThanOrEqual(1);
  });

  it('averages server and local scores when both exist, otherwise uses the available score', () => {
    expect(combinePeerPopularityScores(
      [{ peer_id: 'both', activity_score: 9 }, { peer_id: 'server-only', activity_score: 7 }],
      [{ peer_id: 'both', package_count: 4, score: 5 }, { peer_id: 'local-only', package_count: 2, score: 8 }]
    )).toEqual([
      { peer_id: 'local-only', activity_score: 8 },
      { peer_id: 'server-only', activity_score: 7 },
      { peer_id: 'both', activity_score: 7 }
    ].sort((left, right) => right.activity_score - left.activity_score || left.peer_id.localeCompare(right.peer_id)));
  });
});
