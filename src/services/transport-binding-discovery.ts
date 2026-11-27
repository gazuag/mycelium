import {
  canonicalTransportBindingBytes,
  TransportBindingError,
  verifyTransportBinding,
  type SignedTransportBinding
} from '../crypto/transport-binding';
import {
  advanceTransportBindingRevisions,
  loadTransportBindingHighestRevision,
  loadTransportBindingRecord
} from '../storage/transport-binding-revisions';

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RECORD_BYTES = 16 * 1024;
const MAX_REQUEST_BYTES = 32 * 1024;
const OPEN = 1;

type BindingResponse =
  | { type: 'TRANSPORT_BINDING_RESULT'; request_id: string; ok: true; records: unknown[] }
  | { type: 'TRANSPORT_BINDING_RESULT'; request_id: string; ok: true; revision: number }
  | { type: 'TRANSPORT_BINDING_RESULT'; request_id: string | null; ok: false; error: { code: string; message: string } };

const pending = new Map<string, {
  resolve: (response: BindingResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

function createRequestId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `transport-binding-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function isResponse(value: unknown): value is BindingResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  if (response.type !== 'TRANSPORT_BINDING_RESULT'
    || (typeof response.request_id !== 'string' && response.request_id !== null)
    || typeof response.ok !== 'boolean') return false;
  if (!response.ok) {
    const error = response.error;
    return !!error && typeof error === 'object' && typeof (error as Record<string, unknown>).code === 'string'
      && typeof (error as Record<string, unknown>).message === 'string';
  }
  return (Array.isArray(response.records) && !('revision' in response))
    || (Number.isSafeInteger(response.revision) && !('records' in response));
}

export function handleTransportBindingResult(value: unknown): boolean {
  if (!isResponse(value) || typeof value.request_id !== 'string') return false;
  const request = pending.get(value.request_id);
  if (!request) return false;
  pending.delete(value.request_id);
  clearTimeout(request.timer);
  request.resolve(value);
  return true;
}

function sendRequest(socket: WebSocket, message: Record<string, unknown>): Promise<BindingResponse> {
  if (socket.readyState !== OPEN) return Promise.reject(new Error('Transport-binding request failed: WebSocket not open'));
  const wire = JSON.stringify(message);
  if (new TextEncoder().encode(wire).byteLength > MAX_REQUEST_BYTES) {
    return Promise.reject(new TransportBindingError('REQUEST_TOO_LARGE', 'Transport-binding request exceeds 32 KiB'));
  }
  return new Promise((resolve, reject) => {
    const requestId = message.request_id;
    if (typeof requestId !== 'string') {
      reject(new TransportBindingError('INVALID_REQUEST_ID', 'Transport-binding request ID is invalid'));
      return;
    }
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('Transport-binding request failed: timeout'));
    }, REQUEST_TIMEOUT_MS);
    pending.set(requestId, { resolve, reject, timer });
    try {
      socket.send(wire);
    } catch (error) {
      clearTimeout(timer);
      pending.delete(requestId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export interface TransportBindingRevisionUpdate {
  namespace: string;
  fingerprint: string;
  peerId: string;
  revision: number;
  expectedRevision: number;
}

export class TransportBindingCache {
  private readonly records = new Map<string, SignedTransportBinding>();
  private readonly knownRecords = new Map<string, SignedTransportBinding>();

  constructor(
    readonly namespace: string,
    readonly fingerprint: string
  ) {}

  get dialableRecords(): SignedTransportBinding[] {
    const now = Date.now();
    return [...this.records.keys()].sort()
      .map((peerId) => this.records.get(peerId)!)
      .filter(({ binding }) => Date.parse(binding.expires_at) > now
        && binding.address_leases.some((lease) => Date.parse(lease.expires_at) > now))
      .map((record) => structuredClone(record));
  }

  async apply(records: unknown[], now?: Date | number | string): Promise<void> {
    if (!Array.isArray(records)) throw new TransportBindingError('INVALID_RECORD', 'Records must be an array');
    const seen = new Set<string>();
    const staged: Array<{
      peerId: string;
      revision: number;
      record: SignedTransportBinding;
      revoked: boolean;
      expectedRevision: number;
      shouldAdvance: boolean;
    }> = [];
    for (const candidate of records) {
      const binding = candidate && typeof candidate === 'object'
        ? (candidate as { binding?: { peer_id?: unknown; revision?: unknown } }).binding
        : undefined;
      const peerId = binding?.peer_id;
      if (typeof peerId !== 'string' || seen.has(peerId)) {
        throw new TransportBindingError('DUPLICATE_PEER_ID', 'Invalid or duplicate Peer ID in binding result');
      }
      seen.add(peerId);
      const stored = await loadTransportBindingRecord(this.namespace, this.fingerprint, peerId);
      const expectedRevision = Math.max(
        stored?.revision ?? -1,
        this.knownRecords.get(peerId)?.binding.revision ?? -1
      );
      const knownRecord = stored?.revision === expectedRevision && stored.record
        ? stored.record as SignedTransportBinding
        : this.knownRecords.get(peerId);
      const candidateRevision = binding?.revision;
      const replay = Number.isSafeInteger(candidateRevision)
        && candidateRevision === expectedRevision
        && knownRecord !== undefined
        && isSameSignedRecord(candidate, knownRecord);
      const verified = await verifyTransportBinding(candidate, {
        namespace: this.namespace,
        highestSeenRevision: replay ? expectedRevision - 1 : expectedRevision,
        now
      });
      if (verified.binding.mycelium_fingerprint !== this.fingerprint) {
        throw new TransportBindingError('FINGERPRINT_MISMATCH', 'Binding identity does not match cache');
      }
      staged.push({
        peerId,
        revision: verified.binding.revision,
        record: verified,
        revoked: verified.binding.revoked,
        expectedRevision,
        shouldAdvance: !replay
      });
    }
    await advanceTransportBindingRevisions(staged.filter(({ shouldAdvance }) => shouldAdvance).map(({ peerId, revision, expectedRevision, record }) => ({
      namespace: this.namespace,
      fingerprint: this.fingerprint,
      peerId,
      revision,
      expectedRevision,
      record
    })));
    for (const item of staged) {
      this.knownRecords.set(item.peerId, item.record);
      if (item.revoked) this.records.delete(item.peerId);
      else this.records.set(item.peerId, item.record);
    }
  }
}

export async function getTransportBindings(
  socket: WebSocket,
  namespace: string,
  fingerprint: string,
  cache = new TransportBindingCache(namespace, fingerprint)
): Promise<SignedTransportBinding[]> {
  const response = await sendRequest(socket, {
    type: 'TRANSPORT_BINDING_GET',
    request_id: createRequestId(),
    namespace,
    fingerprint
  });
  if (!response.ok) throw new TransportBindingError(response.error.code, response.error.message);
  if (!('records' in response) || !Array.isArray(response.records)) {
    throw new TransportBindingError('INVALID_RESPONSE', 'Transport-binding GET response has no records');
  }
  await cache.apply(response.records);
  return cache.dialableRecords;
}

export async function publishTransportBinding(
  socket: WebSocket,
  record: SignedTransportBinding
): Promise<number> {
  const { binding } = record;
  const expectedRevision = await loadTransportBindingHighestRevision(
    binding.network_namespace,
    binding.mycelium_fingerprint,
    binding.peer_id
  );
  await verifyTransportBinding(record, {
    namespace: binding.network_namespace,
    highestSeenRevision: expectedRevision
  });
  if (new TextEncoder().encode(JSON.stringify(record)).byteLength > MAX_RECORD_BYTES) {
    throw new TransportBindingError('RECORD_TOO_LARGE', 'Transport-binding record exceeds 16 KiB');
  }
  const response = await sendRequest(socket, {
    type: 'TRANSPORT_BINDING_PUBLISH',
    request_id: createRequestId(),
    namespace: binding.network_namespace,
    record
  });
  if (!response.ok) throw new TransportBindingError(response.error.code, response.error.message);
  if (!('revision' in response) || response.revision !== binding.revision) {
    throw new TransportBindingError('INVALID_RESPONSE', 'Transport-binding PUBLISH response revision mismatch');
  }
  await advanceTransportBindingRevisions([{
    namespace: binding.network_namespace,
    fingerprint: binding.mycelium_fingerprint,
    peerId: binding.peer_id,
    revision: binding.revision,
    expectedRevision,
    record
  }]);
  return response.revision;
}

function isSameSignedRecord(candidate: unknown, known: SignedTransportBinding): boolean {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  const record = candidate as { binding?: unknown; signature?: unknown };
  if (typeof record.signature !== 'string' || record.signature !== known.signature
    || !record.binding || typeof record.binding !== 'object' || Array.isArray(record.binding)) return false;
  try {
    const binding = record.binding as SignedTransportBinding['binding'];
    const left = new TextDecoder().decode(canonicalTransportBindingBytes(binding));
    const right = new TextDecoder().decode(canonicalTransportBindingBytes(known.binding));
    return left === right;
  } catch {
    return false;
  }
}
