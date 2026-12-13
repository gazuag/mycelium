export type HomeFeedInjectionSource = 'recommendation' | 'discovery';

export interface HomeFeedInjection {
  readonly postId: string;
  readonly source: HomeFeedInjectionSource;
  readonly injectedAt: number;
}

export interface HomeFeedInjectionState {
  readonly targetPerHour: number;
  readonly injections: readonly HomeFeedInjection[];
}

export interface HomeFeedInjectionCandidates {
  readonly recommendations: readonly string[];
  readonly discovery: readonly string[];
}

export const DEFAULT_HOME_FEED_TARGET_PER_HOUR = 10;
export const HOME_FEED_TARGET_WINDOW_MS = 60 * 60 * 1000;
export const HOME_FEED_INJECTION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_HOME_FEED_INJECTIONS = 5_000;

export const EMPTY_HOME_FEED_INJECTION_STATE: HomeFeedInjectionState = {
  targetPerHour: DEFAULT_HOME_FEED_TARGET_PER_HOUR,
  injections: []
};

export function homeFeedInjectionStorageKey(identityId: string): string {
  if (!identityId.trim()) throw new Error('Home feed injection settings require an identity ID');
  return `myceliumHomeFeedInjections:${identityId}`;
}

export function isValidHomeFeedTarget(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 100;
}

function isInjection(value: unknown): value is HomeFeedInjection {
  if (!value || typeof value !== 'object') return false;
  const injection = value as Partial<HomeFeedInjection>;
  return typeof injection.postId === 'string'
    && injection.postId.length > 0
    && (injection.source === 'recommendation' || injection.source === 'discovery')
    && Number.isFinite(injection.injectedAt);
}

export function parseHomeFeedInjectionState(raw: string | null): HomeFeedInjectionState {
  if (raw === null) return EMPTY_HOME_FEED_INJECTION_STATE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Stored Home feed injection state is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Stored Home feed injection state must be an object');
  }
  const state = parsed as { targetPerHour?: unknown; injections?: unknown };
  // Older versions stored two post-count thresholds. Keep their injection history,
  // but migrate the obsolete thresholds to the new hourly target.
  const targetPerHour = state.targetPerHour ?? DEFAULT_HOME_FEED_TARGET_PER_HOUR;
  if (!isValidHomeFeedTarget(Number(targetPerHour))
    || !Array.isArray(state.injections)
    || !state.injections.every(isInjection)) {
    throw new Error('Stored Home feed injection state has an invalid shape');
  }
  const uniqueIds = new Set(state.injections.map((injection) => injection.postId));
  if (uniqueIds.size !== state.injections.length) {
    throw new Error('Stored Home feed injection state contains duplicate post IDs');
  }
  return {
    targetPerHour: Number(targetPerHour),
    injections: Number(targetPerHour) === 0 ? [] : state.injections as HomeFeedInjection[]
  };
}

export class HomeFeedInjectionScheduler {
  private state: HomeFeedInjectionState;

  constructor(
    initialState: HomeFeedInjectionState,
    private readonly persist: (state: HomeFeedInjectionState) => void
  ) {
    this.state = initialState;
  }

  getState(): HomeFeedInjectionState {
    return this.state;
  }

  setTargetPerHour(targetPerHour: number): boolean {
    if (!isValidHomeFeedTarget(targetPerHour)) {
      throw new Error('Home feed target must be a whole number between 0 and 100');
    }
    if (targetPerHour === this.state.targetPerHour) return false;
    this.commit({
      ...this.state,
      targetPerHour,
      ...(targetPerHour === 0 ? { injections: [] } : {})
    });
    return true;
  }

  reconcile(
    followedPostsInLastHour: number,
    followedPostIds: ReadonlySet<string>,
    candidates: HomeFeedInjectionCandidates,
    now = Date.now()
  ): boolean {
    if (!Number.isSafeInteger(followedPostsInLastHour) || followedPostsInLastHour < 0) {
      throw new Error('Followed post count must be a non-negative whole number');
    }
    if (!Number.isFinite(now)) throw new Error('Home feed reconciliation time must be finite');

    const recentInjectedIds = new Set(this.state.injections
      .filter((injection) => !followedPostIds.has(injection.postId)
        && injection.injectedAt <= now
        && now - injection.injectedAt < HOME_FEED_TARGET_WINDOW_MS)
      .map((injection) => injection.postId));
    const deficit = Math.max(0, this.state.targetPerHour - followedPostsInLastHour - recentInjectedIds.size);
    if (deficit === 0) return false;

    const alreadyInjected = new Set(this.state.injections.map((injection) => injection.postId));
    const selected: HomeFeedInjection[] = [];
    const addFrom = (source: HomeFeedInjectionSource, ids: readonly string[], limit: number) => {
      for (const postId of ids) {
        if (selected.length >= deficit || selected.filter((item) => item.source === source).length >= limit) break;
        if (!postId || alreadyInjected.has(postId) || followedPostIds.has(postId)
          || selected.some((item) => item.postId === postId)) continue;
        selected.push({ postId, source, injectedAt: now });
      }
    };

    // Prefer a balanced mix when both pools are available, then use either pool
    // to fill any remaining places.
    const recommendationQuota = Math.ceil(deficit / 2);
    const discoveryQuota = deficit - recommendationQuota;
    addFrom('recommendation', candidates.recommendations, recommendationQuota);
    addFrom('discovery', candidates.discovery, discoveryQuota);
    if (selected.length < deficit) {
      addFrom('recommendation', candidates.recommendations, deficit);
      addFrom('discovery', candidates.discovery, deficit);
    }
    if (selected.length === 0) return false;

    const retained = this.state.injections.filter((injection) => now - injection.injectedAt <= HOME_FEED_INJECTION_RETENTION_MS);
    this.commit({
      ...this.state,
      injections: [...retained, ...selected].slice(-MAX_HOME_FEED_INJECTIONS)
    });
    return true;
  }

  private commit(next: HomeFeedInjectionState): void {
    this.state = next;
    this.persist(next);
  }
}
