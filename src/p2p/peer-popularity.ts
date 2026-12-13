import type { ObjectSupplyObservation } from './local-observations';

const POPULAR_CONTENT_TYPES = new Set(['mycelium.post', 'mycelium.recommendation']);

export interface LocalPeerPopularityScore {
  readonly peer_id: string;
  readonly package_count: number;
  readonly score: number;
}

export interface LocalPeerPackage {
  readonly object_id: string;
  readonly author_peer_id: string;
  readonly reply_to_author_peer_id?: string;
}

export interface ServerPeerPopularityScore {
  readonly peer_id: string;
  readonly activity_score: number;
}

export interface CombinedPeerPopularityScore extends ServerPeerPopularityScore {}

export function estimateLocalPeerPopularity(
  observations: readonly ObjectSupplyObservation[],
  now = Date.now(),
  localPackages: readonly LocalPeerPackage[] = [],
  excludedPeerIds: ReadonlySet<string> = new Set()
): LocalPeerPopularityScore[] {
  const packageIdsByPeer = new Map<string, Set<string>>();
  for (const observation of observations) {
    if (!observation || observation.validated !== true
      || !POPULAR_CONTENT_TYPES.has(observation.object_type)
      || typeof observation.object_id !== 'string'
      || typeof observation.expires_at !== 'string'
      || !Number.isFinite(Date.parse(observation.expires_at))
      || Date.parse(observation.expires_at) <= now) continue;

    const peerIds = new Set([
      observation.object_author_peer_id,
      observation.reply_to_author_peer_id
    ].filter((peerId): peerId is string => typeof peerId === 'string' && peerId.length > 0));
    for (const peerId of peerIds) {
      if (excludedPeerIds.has(peerId)) continue;
      const packageIds = packageIdsByPeer.get(peerId) ?? new Set<string>();
      packageIds.add(observation.object_id);
      packageIdsByPeer.set(peerId, packageIds);
    }
  }

  // The local object store is also a source of already-known posts. Including it
  // backfills authors from before this counter was introduced; object IDs dedupe
  // these packages against the persistent supply observations above.
  for (const localPackage of localPackages) {
    if (!localPackage.object_id || !localPackage.author_peer_id) continue;
    const peerIds = new Set([
      localPackage.author_peer_id,
      localPackage.reply_to_author_peer_id
    ].filter((peerId): peerId is string => typeof peerId === 'string' && peerId.length > 0));
    for (const peerId of peerIds) {
      if (excludedPeerIds.has(peerId)) continue;
      const packageIds = packageIdsByPeer.get(peerId) ?? new Set<string>();
      packageIds.add(localPackage.object_id);
      packageIdsByPeer.set(peerId, packageIds);
    }
  }

  const counts = [...packageIdsByPeer.entries()].map(([peer_id, packageIds]) => ({
    peer_id,
    package_count: packageIds.size,
    logCount: Math.log1p(packageIds.size)
  }));
  if (counts.length === 0) return [];
  const meanLogCount = counts.reduce((total, item) => total + item.logCount, 0) / counts.length;

  return counts.map(({ peer_id, package_count, logCount }) => ({
    peer_id,
    package_count,
    // Centre each peer against the observed peer group and use log/tanh scaling
    // so a prolific peer cannot grow without bound.
    score: round(clamp(5.5 + 4.5 * Math.tanh(logCount - meanLogCount), 1, 10))
  })).sort((left, right) => right.score - left.score || left.peer_id.localeCompare(right.peer_id));
}

export function combinePeerPopularityScores(
  serverScores: readonly ServerPeerPopularityScore[],
  localScores: readonly LocalPeerPopularityScore[]
): CombinedPeerPopularityScore[] {
  const serverById = new Map(serverScores
    .filter((item) => typeof item.peer_id === 'string' && Number.isFinite(item.activity_score))
    .map((item) => [item.peer_id, clamp(item.activity_score, 1, 10)]));
  const localById = new Map(localScores.map((item) => [item.peer_id, clamp(item.score, 1, 10)]));
  const peerIds = new Set([...serverById.keys(), ...localById.keys()]);

  return [...peerIds].map((peer_id) => {
    const server = serverById.get(peer_id);
    const local = localById.get(peer_id);
    return {
      peer_id,
      activity_score: round(server !== undefined && local !== undefined
        ? (server + local) / 2
        : server ?? local ?? 1)
    };
  }).sort((left, right) => right.activity_score - left.activity_score || left.peer_id.localeCompare(right.peer_id));
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
