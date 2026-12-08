import { verifySignedString } from '../crypto/identity';
import { canonicalTransportBindingBytes, TransportBindingError, type SignedTransportBinding } from '../crypto/transport-binding';
import type { TransportAddressPolicy } from '../crypto/transport-address-policy';
import { addTransportBindingSourceObservation } from '../storage/transport-binding-revisions';
import { verifyBootstrapReleaseKeyManifest } from './bootstrap-release-trust';
import {
  loadCachedTransportBindingsForNamespace,
  TransportBindingCache
} from './transport-binding-discovery';

export const BOOTSTRAP_SEED_DOMAIN = 'mycelium.bootstrap-seed-list';
export const BOOTSTRAP_SEED_VERSION = 1;

export const DEFAULT_BOOTSTRAP_MAX_SOURCES = 16;
export const DEFAULT_BOOTSTRAP_MAX_URL_LENGTH = 2048;
export const DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_BOOTSTRAP_MAX_RECORDS = 128;
export const DEFAULT_BOOTSTRAP_MAX_CONCURRENT = 4;
export const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 15_000;

export interface BootstrapSourceConfig {
  namespace: string;
  /** @deprecated Retained for callers that previously scoped one subject identity. */
  fingerprint?: string;
  endpoints?: readonly string[];
  seedMirrors?: readonly string[];
  releaseKeyManifest?: unknown;
  rootPublicKeyBase64Spki?: string;
  minimumReleaseManifestSequence?: number;
  minimumSeedSequence?: number;
  now?: Date | number | string;
  addressPolicy?: TransportAddressPolicy;
  fetch?: BootstrapFetch;
  allowHttpInTestFetch?: boolean;
  maxSources?: number;
  maxUrlLength?: number;
  maxResponseBytes?: number;
  maxRecords?: number;
  maxConcurrency?: number;
  timeoutMs?: number;
  /** @deprecated Used only for records matching this cache's own namespace and fingerprint. */
  cache?: TransportBindingCache;
}

export interface BootstrapFetchResponse {
  ok?: boolean;
  status?: number;
  headers?: { get: (name: string) => string | null };
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer?: () => Promise<ArrayBuffer>;
  text?: () => Promise<string>;
}

export type BootstrapFetch = (
  input: string,
  init?: { signal?: AbortSignal }
) => Promise<BootstrapFetchResponse>;

export interface BootstrapSourceFailure {
  source: string;
  code: string;
  message: string;
}

export interface BootstrapSourcesResult {
  fetched: SignedTransportBinding[];
  cached: SignedTransportBinding[];
  seed: SignedTransportBinding[];
  sourceFailures: BootstrapSourceFailure[];
  seedFailures: BootstrapSourceFailure[];
  seedSequence?: number;
}

export interface BootstrapSeedArtifact {
  domain: typeof BOOTSTRAP_SEED_DOMAIN;
  schema_version: typeof BOOTSTRAP_SEED_VERSION;
  network_namespace: string;
  sequence: number;
  issued_at: string;
  expires_at: string;
  records: unknown[];
  signature: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(code: string, message: string): never {
  throw new TransportBindingError(code, message);
}

function exactKeys(value: unknown, fields: readonly string[], code: string): asserts value is Record<string, unknown> {
  if (!isObject(value) || Object.keys(value).sort().join('\0') !== [...fields].sort().join('\0')) {
    fail(code, 'Unexpected or missing object fields');
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('INVALID_RECORD', 'Only safe integer numbers are supported');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return fail('INVALID_RECORD', 'Value contains unsupported JSON types');
}

export function canonicalBootstrapSeedPayloadBytes(artifact: Omit<BootstrapSeedArtifact, 'signature'>): Uint8Array {
  return new TextEncoder().encode(`mycelium.bootstrap-seed-list.v1\n${canonicalJson(artifact)}`);
}

function decodeBase64(value: unknown, code: string): Uint8Array {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    fail(code, 'Invalid base64 value');
  }
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    fail(code, 'Invalid base64 value');
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  let encoded = '';
  for (const byte of bytes) encoded += String.fromCharCode(byte);
  if (btoa(encoded) !== value) fail(code, 'Non-canonical base64 value');
  return bytes;
}

function parseTimestamp(value: unknown, field: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    fail('INVALID_TIMESTAMP', `${field} must use YYYY-MM-DDTHH:mm:ssZ`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, 19) + 'Z' !== value) {
    fail('INVALID_TIMESTAMP', `${field} is not valid UTC`);
  }
  return milliseconds;
}

function currentTime(now: Date | number | string | undefined): number {
  if (now === undefined) return Date.now();
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string') return parseTimestamp(now, 'now');
  fail('INVALID_TIMESTAMP', 'now must be a valid Date, epoch milliseconds, or UTC timestamp');
}

function boundedLimit(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail('INVALID_CONFIG', 'Invalid bootstrap bound');
  }
  return value;
}

function validateEndpoint(
  value: string,
  maxUrlLength: number,
  allowHttpInTestFetch: boolean
): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxUrlLength) {
    fail('INVALID_SOURCE_URL', 'Bootstrap source URL is missing or exceeds the URL length cap');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail('INVALID_SOURCE_URL', 'Bootstrap source URL is malformed');
  }
  if (url.protocol !== 'https:' && !(allowHttpInTestFetch && url.protocol === 'http:')) {
    fail('INVALID_SOURCE_URL', 'Bootstrap source URL must use HTTPS');
  }
  if (url.username || url.password || url.hash) {
    fail('INVALID_SOURCE_URL', 'Bootstrap source URL must not contain credentials or fragments');
  }
  return url.toString();
}

function sourceLabel(url: string): string {
  try {
    const value = new URL(url).host;
    return value.slice(0, 64);
  } catch {
    return url.slice(0, 64);
  }
}

async function boundedFetch(
  fetchImpl: BootstrapFetch,
  url: string,
  timeoutMs: number,
  maxResponseBytes: number
): Promise<Uint8Array> {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let rejectTimeout!: (reason: unknown) => void;
  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const timer = setTimeout(() => {
    const error = new TransportBindingError('SOURCE_TIMEOUT', 'Bootstrap source timed out');
    controller.abort();
    if (reader) {
      const activeReader = reader;
      reader = undefined;
      void activeReader.cancel(error).catch(() => {});
    }
    rejectTimeout(error);
  }, timeoutMs);
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(url, { signal: controller.signal });
        if (response.status !== undefined && (response.status < 200 || response.status >= 300)) {
          if (response.body) void response.body.cancel().catch(() => {});
          fail('SOURCE_HTTP_ERROR', `Bootstrap source returned HTTP ${response.status}`);
        }
        if (response.ok === false) {
          if (response.body) void response.body.cancel().catch(() => {});
          fail('SOURCE_HTTP_ERROR', 'Bootstrap source returned an unsuccessful response');
        }
        const contentLength = response.headers?.get('content-length');
        if (contentLength && /^\d+$/.test(contentLength.trim()) && Number(contentLength) > maxResponseBytes) {
          if (response.body) void response.body.cancel().catch(() => {});
          fail('RESPONSE_TOO_LARGE', 'Bootstrap response exceeds the byte cap');
        }

        if (response.body && typeof response.body.getReader === 'function') {
          const activeReader = response.body.getReader();
          reader = activeReader;
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          let completed = false;
          try {
            while (true) {
              const { done, value } = await activeReader.read();
              if (done) {
                completed = true;
                break;
              }
              if (value.byteLength > maxResponseBytes - totalBytes) {
                void activeReader.cancel().catch(() => {});
                fail('RESPONSE_TOO_LARGE', 'Bootstrap response exceeds the byte cap');
              }
              chunks.push(value);
              totalBytes += value.byteLength;
            }
          } catch (error) {
            if (!completed) void activeReader.cancel(error).catch(() => {});
            throw error;
          } finally {
            activeReader.releaseLock();
            reader = undefined;
          }
          const bytes = new Uint8Array(totalBytes);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return bytes;
        }

        // Test adapters may expose only arrayBuffer/text; production Fetch responses stream above.
        let bytes: Uint8Array;
        if (response.arrayBuffer) {
          bytes = new Uint8Array(await response.arrayBuffer());
        } else if (response.text) {
          bytes = new TextEncoder().encode(await response.text());
        } else {
          fail('INVALID_RESPONSE', 'Bootstrap source returned no readable body');
        }
        if (bytes.byteLength > maxResponseBytes) fail('RESPONSE_TOO_LARGE', 'Bootstrap response exceeds the byte cap');
        return bytes;
      })(),
      timeout
    ]);
  } catch (error) {
    if (controller.signal.aborted) fail('SOURCE_TIMEOUT', 'Bootstrap source timed out');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function decodeUtf8Json(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    fail('INVALID_RESPONSE', 'Bootstrap response is not valid UTF-8');
  }
  try {
    return JSON.parse(text);
  } catch {
    fail('INVALID_RESPONSE', 'Bootstrap response is not valid JSON');
  }
}

function signedRecordKey(record: SignedTransportBinding): string {
  return canonicalJson(record);
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  work: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < values.length) {
      const index = next;
      next += 1;
      results[index] = await work(values[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
  return results;
}

function parseSourceResponse(
  value: unknown,
  namespace: string,
  maxRecords: number
): SignedTransportBinding[] {
  exactKeys(value, ['type', 'schema_version', 'network_namespace', 'records'], 'INVALID_RESPONSE');
  const response = value as Record<string, unknown>;
  if (response.type !== 'MYCELIUM_TRANSPORT_BINDING_LIST'
    || response.schema_version !== 1
    || response.network_namespace !== namespace
    || !Array.isArray(response.records)
    || response.records.length > maxRecords) {
    fail('INVALID_RESPONSE', 'Malformed, wrong-namespace, or oversized source response');
  }
  return response.records as SignedTransportBinding[];
}

function canonicalRecord(record: SignedTransportBinding): string {
  try {
    return `${canonicalJson(record.binding)}\n${record.signature}`;
  } catch {
    fail('INVALID_RECORD', 'Candidate record contains unsupported JSON values');
  }
}

function mergeCandidates(records: readonly SignedTransportBinding[]): {
  records: SignedTransportBinding[];
  conflicted: Set<string>;
} {
  const byPeerRevision = new Map<string, SignedTransportBinding>();
  const conflicted = new Set<string>();
  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || !record.binding || typeof record.binding !== 'object'
      || !Number.isSafeInteger(record.binding.revision)) {
      continue;
    }
    let canonical: string;
    try {
      canonical = canonicalRecord(record);
    } catch {
      continue;
    }
    const peerId = record.binding.peer_id;
    if (typeof peerId !== 'string') continue;
    const identityPeerKey = `${record.binding.mycelium_fingerprint}\0${peerId}`;
    const revisionKey = `${identityPeerKey}\0${record.binding.revision}`;
    const known = byPeerRevision.get(revisionKey);
    if (known && canonicalRecord(known) !== canonical) {
      conflicted.add(identityPeerKey);
      continue;
    }
    byPeerRevision.set(revisionKey, record);
  }
  const highestByPeer = new Map<string, SignedTransportBinding>();
  for (const record of byPeerRevision.values()) {
    const identityPeerKey = `${record.binding.mycelium_fingerprint}\0${record.binding.peer_id}`;
    if (conflicted.has(identityPeerKey)) continue;
    const known = highestByPeer.get(identityPeerKey);
    if (!known || record.binding.revision > known.binding.revision) {
      highestByPeer.set(identityPeerKey, record);
    } else if (record.binding.revision === known.binding.revision) {
      if (canonicalRecord(record) !== canonicalRecord(known)) conflicted.add(identityPeerKey);
    }
  }
  return {
    records: [...highestByPeer.entries()]
      .filter(([identityPeerKey]) => !conflicted.has(identityPeerKey))
      .map(([, record]) => record)
      .sort((left, right) => left.binding.mycelium_fingerprint.localeCompare(right.binding.mycelium_fingerprint)
        || left.binding.peer_id.localeCompare(right.binding.peer_id)),
    conflicted
  };
}

export async function verifyBootstrapSeedArtifact(
  value: unknown,
  options: {
    namespace: string;
    trustedPublicKeysBase64Spki: readonly string[];
    minimumSequence?: number;
    now?: Date | number | string;
  }
): Promise<BootstrapSeedArtifact & { records: SignedTransportBinding[] }> {
  exactKeys(value, [
    'domain', 'schema_version', 'network_namespace', 'sequence',
    'issued_at', 'expires_at', 'records', 'signature'
  ], 'INVALID_SEED_SCHEMA');
  const seed = value as unknown as BootstrapSeedArtifact;
  if (seed.domain !== BOOTSTRAP_SEED_DOMAIN || seed.schema_version !== BOOTSTRAP_SEED_VERSION) {
    fail('INVALID_SEED_SCHEMA', 'Unsupported seed artifact domain or schema');
  }
  if (seed.network_namespace !== options.namespace) fail('WRONG_SEED_NAMESPACE', 'Seed namespace does not match');
  if (!Number.isSafeInteger(seed.sequence) || seed.sequence < 0) fail('INVALID_SEED_SEQUENCE', 'Invalid seed sequence');
  if (options.minimumSequence !== undefined
    && (!Number.isSafeInteger(options.minimumSequence) || options.minimumSequence < 0)) {
    fail('INVALID_CONFIG', 'minimumSequence is invalid');
  }
  if (options.minimumSequence !== undefined && seed.sequence < options.minimumSequence) {
    fail('SEED_TOO_OLD', 'Seed sequence is below the configured minimum');
  }
  const issued = parseTimestamp(seed.issued_at, 'issued_at');
  const expires = parseTimestamp(seed.expires_at, 'expires_at');
  const now = currentTime(options.now);
  if (expires <= issued || issued > now || expires <= now || (expires - issued) > 30 * 24 * 60 * 60 * 1000) {
    fail('SEED_EXPIRED_OR_INVALID_LIFETIME', 'Seed is expired or has an invalid lifetime');
  }
  if (!Array.isArray(seed.records) || seed.records.length > DEFAULT_BOOTSTRAP_MAX_RECORDS) {
    fail('INVALID_SEED_RECORD_COUNT', 'Seed record count exceeds the configured cap');
  }
  if (typeof seed.signature !== 'string') fail('INVALID_SEED_SIGNATURE', 'Seed signature is missing');
  const signature = decodeBase64(seed.signature, 'INVALID_SEED_SIGNATURE');
  if (signature.length !== 64) fail('INVALID_SEED_SIGNATURE', 'Seed signature must be 64-byte IEEE-P1363');
  const payload: Omit<BootstrapSeedArtifact, 'signature'> = {
    domain: seed.domain,
    schema_version: seed.schema_version,
    network_namespace: seed.network_namespace,
    sequence: seed.sequence,
    issued_at: seed.issued_at,
    expires_at: seed.expires_at,
    records: seed.records
  };
  const signingBytes = new TextDecoder().decode(canonicalBootstrapSeedPayloadBytes(payload));
  let valid = false;
  for (const publicKey of options.trustedPublicKeysBase64Spki) {
    try {
      if (await verifySignedString(publicKey, signingBytes, seed.signature)) {
        valid = true;
        break;
      }
    } catch {
      // Try the next explicitly trusted key.
    }
  }
  if (!valid) fail('INVALID_SEED_SIGNATURE', 'Seed signature verification failed');
  return { ...seed, records: seed.records as SignedTransportBinding[] };
}

export async function fetchBootstrapSources(
  config: BootstrapSourceConfig
): Promise<BootstrapSourcesResult> {
  const maxSources = boundedLimit(config.maxSources, DEFAULT_BOOTSTRAP_MAX_SOURCES, 1, DEFAULT_BOOTSTRAP_MAX_SOURCES);
  const maxUrlLength = boundedLimit(config.maxUrlLength, DEFAULT_BOOTSTRAP_MAX_URL_LENGTH, 1, DEFAULT_BOOTSTRAP_MAX_URL_LENGTH);
  const maxResponseBytes = boundedLimit(config.maxResponseBytes, DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES, 1, DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES);
  const maxRecords = boundedLimit(config.maxRecords, DEFAULT_BOOTSTRAP_MAX_RECORDS, 1, DEFAULT_BOOTSTRAP_MAX_RECORDS);
  const maxConcurrency = boundedLimit(config.maxConcurrency, DEFAULT_BOOTSTRAP_MAX_CONCURRENT, 1, 16);
  const timeoutMs = boundedLimit(config.timeoutMs, DEFAULT_BOOTSTRAP_TIMEOUT_MS, 1, 60_000);
  if (typeof config.namespace !== 'string' || config.namespace.length < 1
    || (config.fingerprint !== undefined
      && (typeof config.fingerprint !== 'string' || config.fingerprint.length < 1))) {
    fail('INVALID_CONFIG', 'Bootstrap namespace is required and an optional fingerprint must be non-empty');
  }

  const fetchImpl = config.fetch ?? (globalThis.fetch as unknown as BootstrapFetch);
  if (typeof fetchImpl !== 'function') fail('INVALID_CONFIG', 'A fetch implementation is required');

  const endpoints: string[] = [];
  const sourceFailures: BootstrapSourceFailure[] = [];
  for (const endpoint of [...new Set((config.endpoints ?? []).slice(0, maxSources))]) {
    try {
      endpoints.push(validateEndpoint(endpoint, maxUrlLength, config.allowHttpInTestFetch === true));
    } catch (error) {
      sourceFailures.push({
        source: endpoint,
        code: error instanceof TransportBindingError ? error.code : 'INVALID_SOURCE_URL',
        message: error instanceof Error ? error.message : 'Invalid bootstrap source URL'
      });
    }
  }
  const sourceCandidates: SignedTransportBinding[] = [];
  const candidateProvenance = new Map<string, string[]>();

  await mapWithConcurrency(endpoints, maxConcurrency, async (source) => {
    try {
      const bytes = await boundedFetch(fetchImpl, source, timeoutMs, maxResponseBytes);
      const records = parseSourceResponse(decodeUtf8Json(bytes), config.namespace, maxRecords);
      const merged = mergeCandidates(records);
      if (merged.conflicted.size > 0) {
        throw new TransportBindingError('CONFLICTING_RECORDS', 'Source contains conflicting Peer/revision records');
      }
      for (const record of merged.records) {
        const key = signedRecordKey(record);
        sourceCandidates.push(record);
        const sources = candidateProvenance.get(key) ?? [];
        if (!sources.includes(sourceLabel(source))) sources.push(sourceLabel(source));
        candidateProvenance.set(key, sources);
      }
    } catch (error) {
      sourceFailures.push({
        source,
        code: error instanceof TransportBindingError ? error.code : 'SOURCE_FETCH_FAILED',
        message: error instanceof Error ? error.message : 'Bootstrap source failed'
      });
    }
  });

  const mergedFetched = mergeCandidates(sourceCandidates);
  if (mergedFetched.conflicted.size > 0) {
    sourceFailures.push({
      source: 'sources',
      code: 'CONFLICTING_RECORDS',
      message: 'Conflicting Peer/revision candidates were omitted'
    });
  }

  const seedFailures: BootstrapSourceFailure[] = [];
  let trustedKeys: string[] = [];
  let seedCandidates: SignedTransportBinding[] = [];
  const seedProvenance = new Map<string, string[]>();
  let seedSequence: number | undefined;
  if ((config.seedMirrors ?? []).length > 0) {
    try {
      if (config.releaseKeyManifest === undefined) {
        throw new TransportBindingError('NO_RELEASE_KEY_MANIFEST', 'No root-signed release-key manifest was supplied');
      }
      const verifiedManifest = await verifyBootstrapReleaseKeyManifest(config.releaseKeyManifest, {
        namespace: config.namespace,
        rootPublicKeyBase64Spki: config.rootPublicKeyBase64Spki,
        minimumSequence: config.minimumReleaseManifestSequence,
        now: config.now
      });
      trustedKeys = verifiedManifest.keys;
    } catch (error) {
      seedFailures.push({
        source: 'release-key-manifest',
        code: error instanceof TransportBindingError ? error.code : 'INVALID_RELEASE_KEY_MANIFEST',
        message: error instanceof Error ? error.message : 'Release-key manifest verification failed'
      });
    }
    if (trustedKeys.length === 0) {
      if (seedFailures.length === 0) {
        seedFailures.push({
          source: 'seed',
          code: 'NO_ACTIVE_RELEASE_KEYS',
          message: 'No active root-authorized release signing key is available'
        });
      }
    } else {
      const mirrors: string[] = [];
      for (const mirror of [...new Set((config.seedMirrors ?? []).slice(0, maxSources))]) {
        try {
          mirrors.push(validateEndpoint(mirror, maxUrlLength, config.allowHttpInTestFetch === true));
        } catch (error) {
          seedFailures.push({
            source: mirror,
            code: error instanceof TransportBindingError ? error.code : 'INVALID_SEED_MIRROR_URL',
            message: error instanceof Error ? error.message : 'Invalid seed mirror URL'
          });
        }
      }
      const validSeeds: BootstrapSeedArtifact[] = [];
      await mapWithConcurrency(mirrors, maxConcurrency, async (mirror) => {
        try {
          const bytes = await boundedFetch(fetchImpl, mirror, timeoutMs, maxResponseBytes);
          const artifact = await verifyBootstrapSeedArtifact(decodeUtf8Json(bytes), {
            namespace: config.namespace,
            trustedPublicKeysBase64Spki: trustedKeys,
            minimumSequence: config.minimumSeedSequence,
            now: config.now
          }) as BootstrapSeedArtifact;
          validSeeds.push(artifact);
        } catch (error) {
          seedFailures.push({
            source: mirror,
            code: error instanceof TransportBindingError ? error.code : 'SEED_FETCH_FAILED',
            message: error instanceof Error ? error.message : 'Seed mirror failed'
          });
        }
      });
      validSeeds.sort((left, right) => right.sequence - left.sequence);
      if (validSeeds.length > 0) {
        const highestSequence = validSeeds[0].sequence;
        const highest = validSeeds.filter((artifact) => artifact.sequence === highestSequence);
        const identities = new Set(highest.map((artifact) => canonicalJson({
          domain: artifact.domain,
          schema_version: artifact.schema_version,
          network_namespace: artifact.network_namespace,
          sequence: artifact.sequence,
          issued_at: artifact.issued_at,
          expires_at: artifact.expires_at,
          records: artifact.records,
          signature: artifact.signature
        })));
        if (identities.size > 1) {
          seedFailures.push({
            source: 'seed-mirrors',
            code: 'SEED_EQUIVOCATION',
            message: 'Valid seed mirrors disagree at the highest sequence'
          });
        } else {
          const selected = highest[0];
          seedSequence = selected.sequence;
          const merged = mergeCandidates(selected.records as SignedTransportBinding[]);
          if (merged.conflicted.size > 0) {
            seedFailures.push({
              source: 'seed',
              code: 'CONFLICTING_RECORDS',
              message: 'Seed contains conflicting Peer/revision records'
            });
          } else {
            seedCandidates = merged.records;
            for (const record of seedCandidates) {
              seedProvenance.set(signedRecordKey(record), mirrors.map(sourceLabel));
            }
          }
        }
      }
    }
  }

  const allCandidates = mergeCandidates([...mergedFetched.records, ...seedCandidates]);
  if (allCandidates.conflicted.size > 0) {
    if (mergedFetched.records.length > 0) {
      sourceFailures.push({
        source: 'sources-and-seed',
        code: 'CONFLICTING_RECORDS',
        message: 'Conflicting source and seed candidates were omitted'
      });
    }
    if (seedCandidates.length > 0) {
      seedFailures.push({
        source: 'seed-and-sources',
        code: 'CONFLICTING_RECORDS',
        message: 'Conflicting source and seed candidates were omitted'
      });
    }
  }

  const acceptedFetched: SignedTransportBinding[] = [];
  const acceptedSeed: SignedTransportBinding[] = [];
  const acceptedKeys = new Set<string>();
  const observedAt = new Date(currentTime(config.now)).toISOString();
  for (const record of allCandidates.records) {
    try {
      const cache = config.cache?.namespace === config.namespace
        && config.cache.fingerprint === record.binding.mycelium_fingerprint
        ? config.cache
        : new TransportBindingCache(config.namespace, record.binding.mycelium_fingerprint);
      await cache.apply([record], config.now);
      const key = signedRecordKey(record);
      acceptedKeys.add(key);
      if (candidateProvenance.has(key)) acceptedFetched.push(structuredClone(record));
      if (seedProvenance.has(key)) acceptedSeed.push(structuredClone(record));
      for (const source of new Set([
        ...(candidateProvenance.get(key) ?? []),
        ...(seedProvenance.get(key) ?? [])
      ])) {
        try {
          await addTransportBindingSourceObservation(
            config.namespace,
            record.binding.mycelium_fingerprint,
            record.binding.peer_id,
            { source, observedAt },
            currentTime(config.now)
          );
        } catch (error) {
          const provenanceFailure = {
            source,
            code: 'PROVENANCE_STORAGE_FAILED',
            message: error instanceof Error ? error.message : 'Could not store bootstrap provenance'
          };
          if (candidateProvenance.has(key)) sourceFailures.push(provenanceFailure);
          if (seedProvenance.has(key)) seedFailures.push(provenanceFailure);
        }
      }
    } catch (error) {
      const failure = {
        source: 'cache',
        code: error instanceof TransportBindingError ? error.code : 'CACHE_REJECTED_RECORD',
        message: error instanceof Error ? error.message : 'Verified record was rejected by the cache'
      };
      if (candidateProvenance.has(signedRecordKey(record))) sourceFailures.push(failure);
      if (seedProvenance.has(signedRecordKey(record))) seedFailures.push(failure);
    }
  }

  let cached: SignedTransportBinding[] = [];
  try {
    cached = (await loadCachedTransportBindingsForNamespace(config.namespace, config.now))
      .filter((record) => !acceptedKeys.has(signedRecordKey(record)));
  } catch (error) {
    sourceFailures.push({
      source: 'cache',
      code: 'CACHE_UNAVAILABLE',
      message: error instanceof Error ? error.message : 'Could not enumerate cached bootstrap bindings'
    });
  }

  return {
    fetched: acceptedFetched,
    cached,
    seed: acceptedSeed,
    sourceFailures,
    seedFailures,
    seedSequence
  };
}
