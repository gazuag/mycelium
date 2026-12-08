import {
  canonicalTransportBindingBytes,
  type SignedTransportBinding
} from '../crypto/transport-binding';
import { validateTransportAddress } from '../crypto/transport-address-policy';
import { isPeerFingerprint } from './protocol';
import type { BootstrapSourcesResult } from '../services/bootstrap-sources';

const DEFAULT_MAX_CANDIDATES = 128;
const MAX_INPUT_RECORDS = 4096;
const DEFAULT_MAX_CONCURRENT_ATTEMPTS = 2;
const DEFAULT_BACKOFF_BASE_MS = 5_000;
const DEFAULT_BACKOFF_MAX_MS = 5 * 60_000;

export interface BootstrapCoordinatorOptions {
  readonly namespace: string;
  readonly loadCandidates: () => Promise<BootstrapSourcesResult | readonly SignedTransportBinding[]>;
  readonly getConnectedPeers: () => readonly string[];
  readonly getSelfFingerprint: () => string | undefined;
  readonly isBlocked: (fingerprint: string) => boolean;
  readonly attempt: (candidate: SignedTransportBinding) => Promise<boolean>;
  readonly maxCandidates?: number;
  readonly maxConcurrentAttempts?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly now?: () => number;
  readonly onAttemptError?: (fingerprint: string, error: unknown) => void;
  readonly onCandidates?: (candidates: readonly SignedTransportBinding[]) => void;
}

interface PeerFailure {
  attempts: number;
  retryAt: number;
}

interface CandidateSet {
  records: SignedTransportBinding[];
  conflicted: Set<string>;
}

function isSourceResult(
  value: BootstrapSourcesResult | readonly SignedTransportBinding[]
): value is BootstrapSourcesResult {
  return !Array.isArray(value);
}

function canonicalRecord(record: SignedTransportBinding): string {
  return `${new TextDecoder().decode(canonicalTransportBindingBytes(record.binding))}\n${record.signature}`;
}

function candidateScope(record: SignedTransportBinding): string {
  return `${record.binding.mycelium_fingerprint}\0${record.binding.peer_id}`;
}

function validTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) + 'Z' === value
    ? parsed
    : undefined;
}

function compareIdentityCandidates(
  left: SignedTransportBinding,
  right: SignedTransportBinding,
  now: number
): number {
  const activeLeaseExpiry = (candidate: SignedTransportBinding) => Math.max(
    0,
    ...candidate.binding.address_leases
      .filter((lease) => (validTimestamp(lease.expires_at) ?? -Infinity) > now)
      .map((lease) => validTimestamp(lease.expires_at) ?? 0)
  );
  return activeLeaseExpiry(right) - activeLeaseExpiry(left)
    || (validTimestamp(right.binding.expires_at) ?? 0) - (validTimestamp(left.binding.expires_at) ?? 0)
    || (validTimestamp(right.binding.issued_at) ?? 0) - (validTimestamp(left.binding.issued_at) ?? 0)
    || left.binding.peer_id.localeCompare(right.binding.peer_id);
}

function mergeCandidates(records: readonly SignedTransportBinding[], now: number, namespace: string): CandidateSet {
  const byRevision = new Map<string, SignedTransportBinding>();
  const conflicted = new Set<string>();
  const unique = new Map<string, SignedTransportBinding>();

  for (const candidate of records) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const binding = candidate.binding;
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)
      || typeof candidate.signature !== 'string' || candidate.signature.length < 1
      || binding.domain !== 'mycelium.transport-binding'
      || binding.schema_version !== 1
      || binding.network_namespace !== namespace
      || !isPeerFingerprint(binding.mycelium_fingerprint)
      || typeof binding.peer_id !== 'string' || !/^[A-Za-z0-9]{1,128}$/.test(binding.peer_id)
      || binding.transport_key_type !== 'libp2p-ed25519'
      || !Number.isSafeInteger(binding.revision) || binding.revision < 0
      || binding.revoked !== false
      || typeof binding.mycelium_public_key !== 'string' || binding.mycelium_public_key.length < 1
      || (validTimestamp(binding.issued_at) ?? Infinity) > now
      || (validTimestamp(binding.expires_at) ?? -Infinity) <= now
      || !Array.isArray(binding.address_leases) || binding.address_leases.length > 8) continue;

    const validLease = binding.address_leases.some((lease) => {
      if (!lease || lease.type !== 'multiaddr' || typeof lease.address !== 'string'
        || (validTimestamp(lease.expires_at) ?? -Infinity) <= now) return false;
      try {
        validateTransportAddress(lease.address, binding.peer_id, 'any');
        return true;
      } catch {
        return false;
      }
    });
    if (!validLease) continue;

    let canonical: string;
    try {
      canonical = canonicalRecord(candidate);
    } catch {
      continue;
    }
    const scope = candidateScope(candidate);
    const revisionKey = `${scope}\0${binding.revision}`;
    const known = byRevision.get(revisionKey);
    if (known && canonicalRecord(known) !== canonical) {
      conflicted.add(scope);
      continue;
    }
    byRevision.set(revisionKey, candidate);
    unique.set(canonical, candidate);
  }

  const highestByScope = new Map<string, SignedTransportBinding>();
  for (const candidate of unique.values()) {
    const scope = candidateScope(candidate);
    if (conflicted.has(scope)) continue;
    const current = highestByScope.get(scope);
    if (!current || candidate.binding.revision > current.binding.revision) {
      highestByScope.set(scope, candidate);
    }
  }

  const byIdentity = new Map<string, SignedTransportBinding>();
  for (const candidate of highestByScope.values()) {
    const fingerprint = candidate.binding.mycelium_fingerprint;
    const current = byIdentity.get(fingerprint);
    if (!current || compareIdentityCandidates(candidate, current, now) < 0) {
      byIdentity.set(fingerprint, candidate);
    }
  }
  return {
    records: [...byIdentity.values()].sort((left, right) => (
      left.binding.mycelium_fingerprint.localeCompare(right.binding.mycelium_fingerprint)
      || left.binding.peer_id.localeCompare(right.binding.peer_id)
    )),
    conflicted
  };
}

function candidatesFromResult(
  result: BootstrapSourcesResult | readonly SignedTransportBinding[]
): readonly SignedTransportBinding[] {
  return isSourceResult(result)
    ? [...result.fetched, ...result.seed, ...result.cached]
    : result;
}

function positiveBound(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error('Invalid bootstrap coordinator bound');
  }
  return value;
}

/** Schedules verified binding candidates through the caller's existing connection path. */
export class BootstrapCoordinator {
  private readonly maxCandidates: number;
  private readonly maxConcurrentAttempts: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly failures = new Map<string, PeerFailure>();
  private readonly activePeers = new Set<string>();
  private stopped = false;
  private refreshPromise: Promise<void> | null = null;

  constructor(private readonly options: BootstrapCoordinatorOptions) {
    if (!options.namespace) throw new Error('Bootstrap coordinator namespace is required');
    this.maxCandidates = positiveBound(options.maxCandidates, DEFAULT_MAX_CANDIDATES, 512);
    this.maxConcurrentAttempts = positiveBound(
      options.maxConcurrentAttempts,
      DEFAULT_MAX_CONCURRENT_ATTEMPTS,
      DEFAULT_MAX_CONCURRENT_ATTEMPTS
    );
    this.backoffBaseMs = positiveBound(options.backoffBaseMs, DEFAULT_BACKOFF_BASE_MS, 60 * 60_000);
    this.backoffMaxMs = positiveBound(options.backoffMaxMs, DEFAULT_BACKOFF_MAX_MS, 24 * 60 * 60_000);
  }

  refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.runRefresh().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  stop(): void {
    this.stopped = true;
  }

  dispose(): void {
    this.stop();
  }

  private async runRefresh(): Promise<void> {
    const result = await this.options.loadCandidates();
    if (this.stopped) return;
    const raw = candidatesFromResult(result);
    if (raw.length > MAX_INPUT_RECORDS) {
      throw new Error('Bootstrap candidate input exceeds the bounded normalization limit');
    }

    const normalized = mergeCandidates(raw, (this.options.now ?? Date.now)(), this.options.namespace);
    const self = this.options.getSelfFingerprint();
    const queue = normalized.records
      .filter(({ binding }) => binding.mycelium_fingerprint !== self
        && !this.options.isBlocked(binding.mycelium_fingerprint))
      .slice(0, this.maxCandidates);
    const currentIdentities = new Set(queue.map(({ binding }) => binding.mycelium_fingerprint));
    for (const fingerprint of this.failures.keys()) {
      if (!currentIdentities.has(fingerprint)) this.failures.delete(fingerprint);
    }
    this.options.onCandidates?.(queue);
    const running = new Set<Promise<void>>();
    let next = 0;

    const launch = (candidate: SignedTransportBinding): Promise<void> => {
      const fingerprint = candidate.binding.mycelium_fingerprint;
      this.activePeers.add(fingerprint);
      const task = this.tryCandidate(candidate).finally(() => {
        this.activePeers.delete(fingerprint);
        running.delete(task);
      });
      running.add(task);
      return task;
    };

    while (!this.stopped && (next < queue.length || running.size > 0)) {
      while (!this.stopped && next < queue.length && running.size < this.maxConcurrentAttempts) {
        const candidate = queue[next++];
        const fingerprint = candidate.binding.mycelium_fingerprint;
        if (this.activePeers.has(fingerprint)
          || this.options.getConnectedPeers().includes(fingerprint)
          || fingerprint === this.options.getSelfFingerprint()
          || this.options.isBlocked(fingerprint)) continue;
        const failure = this.failures.get(fingerprint);
        if (failure && failure.retryAt > (this.options.now ?? Date.now)()) continue;
        launch(candidate);
      }
      if (running.size > 0) await Promise.race(running);
    }
    await Promise.all(running);
  }

  private async tryCandidate(candidate: SignedTransportBinding): Promise<void> {
    const fingerprint = candidate.binding.mycelium_fingerprint;
    let connected = false;
    try {
      connected = await this.options.attempt(candidate);
    } catch (error) {
      this.options.onAttemptError?.(fingerprint, error);
    }
    if (connected) {
      this.failures.delete(fingerprint);
      return;
    }
    const attempts = (this.failures.get(fingerprint)?.attempts ?? 0) + 1;
    const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * (2 ** (attempts - 1)));
    this.failures.set(fingerprint, {
      attempts,
      retryAt: (this.options.now ?? Date.now)() + delay
    });
  }
}
