import { selectFollowedPosts, type LocalPostView, type RecommendationSummary } from '../object-layer';
import type { HomeFeedInjection } from './homeFeedInjection';


export function selectHomeFeedBaselinePosts(
  posts: readonly LocalPostView[],
  followedAuthorKeys: ReadonlySet<string>,
  ownAuthorKeys: ReadonlySet<string>
): LocalPostView[] {
  return selectFollowedPosts(posts, new Set([...followedAuthorKeys, ...ownAuthorKeys]));
}

export interface HomeFeedPost extends LocalPostView {
  homeFeedSource?: 'followed' | 'recommendation' | 'discovery';
  recommendationSummary?: RecommendationSummary;
}

export function sortHomeFeedPosts(
  posts: readonly HomeFeedPost[],
  now = Date.now()
): HomeFeedPost[] {
  const isRecentFollowedPost = (post: HomeFeedPost) => {
    if (post.homeFeedSource !== 'followed') return false;
    const createdAt = Date.parse(post.object.created_at);
    return Number.isFinite(createdAt) && createdAt <= now && now - createdAt < 60 * 60 * 1000;
  };
  return [...posts].sort((left, right) => {
    const recentFollowedDifference = Number(isRecentFollowedPost(right)) - Number(isRecentFollowedPost(left));
    if (recentFollowedDifference !== 0) return recentFollowedDifference;
    const leftTime = left.injectedAt ?? Date.parse(left.object.created_at);
    const rightTime = right.injectedAt ?? Date.parse(right.object.created_at);
    if (rightTime !== leftTime) return rightTime - leftTime;
    const sourcePriority = (post: HomeFeedPost) => post.homeFeedSource === 'recommendation' ? 0
      : post.homeFeedSource === 'discovery' ? 1 : 2;
    return sourcePriority(left) - sourcePriority(right);
  });
}

export function countRecentFollowedPosts(
  posts: readonly LocalPostView[],
  now = Date.now(),
  windowMs = 60 * 60 * 1000
): number {
  const cutoff = now - windowMs;
  return posts.filter((post) => {
    const createdAt = Date.parse(post.object.created_at);
    return Number.isFinite(createdAt) && createdAt >= cutoff && createdAt <= now;
  }).length;
}

export function diversifyHomeFeedPosts(posts: readonly LocalPostView[], seed: string): LocalPostView[] {
  const hash = (value: string): number => {
    let result = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      result ^= value.charCodeAt(index);
      result = Math.imul(result, 16777619);
    }
    return result >>> 0;
  };
  const buckets = new Map<string, LocalPostView[]>();
  for (const post of posts) {
    const author = post.authorFingerprint || post.object.author;
    const bucket = buckets.get(author) ?? [];
    bucket.push(post);
    buckets.set(author, bucket);
  }
  for (const [author, bucket] of buckets) {
    bucket.sort((left, right) => hash(`${seed}:${left.object.object_id}`) - hash(`${seed}:${right.object.object_id}`)
      || left.object.object_id.localeCompare(right.object.object_id));
    buckets.set(author, bucket);
  }
  const authors = [...buckets.keys()].sort((left, right) => hash(`${seed}:author:${left}`) - hash(`${seed}:author:${right}`)
    || left.localeCompare(right));
  const result: LocalPostView[] = [];
  while (authors.length > 0) {
    for (let index = authors.length - 1; index >= 0; index -= 1) {
      const author = authors[index];
      const bucket = buckets.get(author);
      const next = bucket?.shift();
      if (next) result.push(next);
      if (!bucket || bucket.length === 0) authors.splice(index, 1);
    }
  }
  return result;
}

export interface ComposeHomeFeedOptions {
  baseline: readonly LocalPostView[];
  recommendations: readonly LocalPostView[];
  discovery: readonly LocalPostView[];
  injections: readonly HomeFeedInjection[];
  getRecommendationSummary: (postId: string) => RecommendationSummary;
  replyCounts: ReadonlyMap<string, number>;
}

export function composeHomeFeed({
  baseline,
  recommendations,
  discovery,
  injections,
  getRecommendationSummary,
  replyCounts,
}: ComposeHomeFeedOptions): HomeFeedPost[] {
  const selectedIds = new Set<string>();
  const followedPosts = [...baseline]
    .sort((left, right) => Date.parse(right.object.created_at) - Date.parse(left.object.created_at))
    .flatMap((post) => {
    const id = post.object.object_id;
    if (selectedIds.has(id)) return [];
    selectedIds.add(id);
    return [{ ...post, homeFeedSource: 'followed' as const, recommendationSummary: getRecommendationSummary(id) }];
  });

  const recommendationsById = new Map(recommendations.map((post) => [post.object.object_id, post]));
  const discoveryById = new Map([...discovery].sort((left, right) =>
    (replyCounts.get(right.object.object_id) ?? 0) - (replyCounts.get(left.object.object_id) ?? 0)
    || Date.parse(right.object.created_at) - Date.parse(left.object.created_at)
    || left.object.object_id.localeCompare(right.object.object_id)
  ).map((post) => [post.object.object_id, post]));
  const composed: HomeFeedPost[] = [...followedPosts];
  for (const injection of injections) {
    if (selectedIds.has(injection.postId)) continue;
    const post = injection.source === 'recommendation'
      ? recommendationsById.get(injection.postId)
      : discoveryById.get(injection.postId);
    if (!post) continue;
    selectedIds.add(injection.postId);
    composed.push({
      ...post,
      homeFeedSource: injection.source,
      recommendationSummary: getRecommendationSummary(injection.postId),
      injectedAt: injection.injectedAt
    });
  }
  return composed;
}
