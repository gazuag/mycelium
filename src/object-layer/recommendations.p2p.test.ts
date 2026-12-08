import { describe, expect, it } from 'vitest';
import { selectP2PDiscoverySample } from './recommendations';
import type { DistributedObject, LocalPostView } from './types';

function post(id: string, replyTo?: string): LocalPostView {
  const object: DistributedObject = {
    object_id: id.padStart(64, '0'),
    object_type: 'mycelium.post',
    author: 'author-' + id,
    created_at: '2026-12-01T10:00:00.000Z',
    payload: replyTo ? { content: 'reply', reply_to: replyTo.padStart(64, '0') } : { content: 'post' },
    signature: 'sig',
    replication_policy: { replication_budget: 3 }
  };
  return { object: object as LocalPostView['object'], authorFingerprint: 'author-' + id };
}

function recommendation(id: string, author: string): DistributedObject {
  return {
    object_id: (id + author).padEnd(64, '0').slice(0, 64),
    object_type: 'mycelium.recommendation',
    author,
    created_at: '2026-12-01T10:00:00.000Z',
    sequence: 1,
    payload: { post_id: id.padStart(64, '0'), action: 'recommend' },
    signature: 'sig',
    replication_policy: { replication_budget: 3 }
  };
}

describe('selectP2PDiscoverySample', () => {
  it('returns only root posts and applies a bounded sample size', () => {
    const selected = selectP2PDiscoverySample([post('1'), post('2'), post('3'), post('4', '1')], [], 2, () => 0.5);
    expect(selected).toHaveLength(2);
    expect(selected.every((item) => !('reply_to' in (item.object.payload as object)))).toBe(true);
  });

  it('biases selection toward posts with replies and community recommendations', () => {
    const selected = selectP2PDiscoverySample(
      [post('1'), post('2'), post('3', '1'), post('4', '1')],
      [recommendation('1', 'peer-a'), recommendation('1', 'peer-b')],
      3,
      () => 0.5
    );
    expect(selected[0]?.object.object_id).toBe('1'.padStart(64, '0'));
  });

  it('handles invalid random values safely', () => {
    expect(() => selectP2PDiscoverySample([post('1')], [], 1, () => Number.NaN)).not.toThrow();
  });
});
