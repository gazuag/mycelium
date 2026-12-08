export interface TransportBindingRevisionUpdate {
  namespace: string;
  fingerprint: string;
  peerId: string;
  revision: number;
  expectedRevision: number;
  record?: unknown;
}

export interface TransportBindingSourceObservation {
  source: string;
  observedAt: string;
}

export interface StoredTransportBindingRevision {
  key: string;
  namespace: string;
  fingerprint: string;
  peerId: string;
  revision: number;
  record?: unknown;
  sourceObservations?: TransportBindingSourceObservation[];
}

export const MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE = 128;
export const MAX_TRANSPORT_BINDING_RECORDS_PER_NAMESPACE = 512;
export const MAX_TRANSPORT_BINDING_SOURCE_OBSERVATIONS = 8;
export const TRANSPORT_BINDING_SOURCE_OBSERVATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const DATABASE_NAME = 'mycelium_transport_binding_revisions';
const DATABASE_VERSION = 3;
const STORE_NAME = 'highest_seen_revisions';
const SCOPE_INDEX = 'namespace_fingerprint';
const NAMESPACE_INDEX = 'namespace';
const MAX_SOURCE_LABEL_LENGTH = 64;

function recordKey(namespace: string, fingerprint: string, peerId: string): string {
  return JSON.stringify([namespace, fingerprint, peerId]);
}

function scopeRange(namespace: string, fingerprint: string): IDBKeyRange {
  return IDBKeyRange.only([namespace, fingerprint]);
}

function isStoredRevisionRecord(value: unknown): value is StoredTransportBindingRevision {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.key === 'string'
    && typeof record.namespace === 'string'
    && typeof record.fingerprint === 'string'
    && typeof record.peerId === 'string'
    && Number.isSafeInteger(record.revision)
    && record.key === recordKey(record.namespace, record.fingerprint, record.peerId);
}

function storedRevisionHead(value: unknown): number {
  if (value === undefined) return -1;
  if (!value || typeof value !== 'object') return NaN;
  const revision = (value as Record<string, unknown>).revision;
  return Number.isSafeInteger(revision) && typeof revision === 'number' && revision >= 0 ? revision : NaN;
}

function copyStoredRecord(record: StoredTransportBindingRevision): StoredTransportBindingRevision {
  const now = Date.now();
  const sourceObservations = (Array.isArray(record.sourceObservations) ? record.sourceObservations : [])
    .filter((item) => item && typeof item.source === 'string'
      && item.source.length > 0 && item.source.length <= MAX_SOURCE_LABEL_LENGTH
      && /^[\x20-\x7e]+$/.test(item.source)
      && typeof item.observedAt === 'string'
      && Number.isFinite(Date.parse(item.observedAt))
      && new Date(Date.parse(item.observedAt)).toISOString() === item.observedAt
      && Date.parse(item.observedAt) >= now - TRANSPORT_BINDING_SOURCE_OBSERVATION_RETENTION_MS
      && Date.parse(item.observedAt) <= now + 5 * 60 * 1000)
    .sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt))
    .slice(0, MAX_TRANSPORT_BINDING_SOURCE_OBSERVATIONS);
  return {
    ...structuredClone(record),
    sourceObservations
  };
}

function hasSameSourceObservations(
  existing: unknown,
  retained: TransportBindingSourceObservation[]
): boolean {
  return Array.isArray(existing)
    && existing.length === retained.length
    && existing.every((item, index) => item?.source === retained[index].source
      && item?.observedAt === retained[index].observedAt);
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
      const store = request.transaction!.objectStore(STORE_NAME);
      if (!store.indexNames.contains(SCOPE_INDEX)) {
        store.createIndex(SCOPE_INDEX, ['namespace', 'fingerprint'], { unique: false });
      }
      if (!store.indexNames.contains(NAMESPACE_INDEX)) {
        store.createIndex(NAMESPACE_INDEX, 'namespace', { unique: false });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open transport-binding revision storage'));
    request.onblocked = () => reject(new Error('Transport-binding revision storage upgrade is blocked'));
  });
}

export async function loadTransportBindingRevisionRecord(
  namespace: string,
  fingerprint: string,
  peerId: string
): Promise<StoredTransportBindingRevision | undefined> {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).get(recordKey(namespace, fingerprint, peerId));
    let value: StoredTransportBindingRevision | undefined;
    request.onsuccess = () => {
      value = request.result as StoredTransportBindingRevision | undefined;
    };
    request.onerror = () => {
      database.close();
      reject(request.error ?? new Error('Could not load transport-binding revision'));
    };
    transaction.oncomplete = () => {
      database.close();
      resolve(value);
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not load transport-binding revision'));
    };
  });
}

export async function loadTransportBindingHighestRevision(
  namespace: string,
  fingerprint: string,
  peerId: string
): Promise<number> {
  const record = await loadTransportBindingRevisionRecord(namespace, fingerprint, peerId);
  if (!record) return -1;
  if (!Number.isSafeInteger(record.revision) || record.revision < 0) {
    throw new Error('Stored transport-binding revision is invalid');
  }
  return record.revision;
}

export async function loadTransportBindingRecord(
  namespace: string,
  fingerprint: string,
  peerId: string
): Promise<StoredTransportBindingRevision | undefined> {
  const record = await loadTransportBindingRevisionRecord(namespace, fingerprint, peerId);
  return isStoredRevisionRecord(record) ? copyStoredRecord(record) : undefined;
}

export async function loadTransportBindingRecords(
  namespace: string,
  fingerprint: string,
  limit = MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE
): Promise<StoredTransportBindingRevision[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('Transport-binding record limit must be a positive safe integer');
  }
  const boundedLimit = Math.min(limit, MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE);
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.index(SCOPE_INDEX).openCursor(scopeRange(namespace, fingerprint));
    let value: StoredTransportBindingRevision[] = [];
    let rowCount = 0;
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      rowCount += 1;
      const stored = cursor.value as unknown;
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        const record = stored as StoredTransportBindingRevision;
        if (rowCount <= boundedLimit) {
          if (isStoredRevisionRecord(record)
            && record.namespace === namespace
            && record.fingerprint === fingerprint) {
            const copy = copyStoredRecord(record);
            value.push(copy);
            if (record.sourceObservations !== undefined
              && !hasSameSourceObservations(record.sourceObservations, copy.sourceObservations ?? [])) {
              cursor.update({ ...record, sourceObservations: copy.sourceObservations });
            }
          }
        } else if (rowCount > MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE
          && (record.record !== undefined || record.sourceObservations?.length)) {
          cursor.update({ ...record, record: undefined, sourceObservations: [] });
        }
      }
      cursor.continue();
    };
    request.onerror = () => {
      database.close();
      reject(request.error ?? new Error('Could not enumerate transport-binding revisions'));
    };
    transaction.oncomplete = () => {
      database.close();
      value.sort((left, right) => left.peerId.localeCompare(right.peerId));
      resolve(value);
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not enumerate transport-binding revisions'));
    };
  });
}

export async function loadTransportBindingRecordsForNamespace(
  namespace: string,
  limit = MAX_TRANSPORT_BINDING_RECORDS_PER_NAMESPACE
): Promise<StoredTransportBindingRevision[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('Transport-binding record limit must be a positive safe integer');
  }
  const boundedLimit = Math.min(limit, MAX_TRANSPORT_BINDING_RECORDS_PER_NAMESPACE);
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    // The namespace index's primary-key order gives a stable, deterministic cap.
    const request = transaction.objectStore(STORE_NAME)
      .index(NAMESPACE_INDEX)
      .openCursor(IDBKeyRange.only(namespace));
    const value: StoredTransportBindingRevision[] = [];
    const identityRowCounts = new Map<string, number>();
    let rowsExamined = 0;
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || rowsExamined >= boundedLimit) return;
      rowsExamined += 1;
      const stored = cursor.value as unknown;
      if (isStoredRevisionRecord(stored)
        && stored.namespace === namespace) {
        const identityRowCount = (identityRowCounts.get(stored.fingerprint) ?? 0) + 1;
        identityRowCounts.set(stored.fingerprint, identityRowCount);
        if (identityRowCount <= MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE) {
          value.push(copyStoredRecord(stored));
        } else if (stored.record !== undefined || stored.sourceObservations?.length) {
          cursor.update({ ...stored, record: undefined, sourceObservations: [] });
        }
      }
      cursor.continue();
    };
    request.onerror = () => {
      database.close();
      reject(request.error ?? new Error('Could not enumerate namespace transport-binding revisions'));
    };
    transaction.oncomplete = () => {
      database.close();
      value.sort((left, right) => left.fingerprint.localeCompare(right.fingerprint)
        || left.peerId.localeCompare(right.peerId));
      resolve(value);
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not enumerate namespace transport-binding revisions'));
    };
  });
}

export async function clearTransportBindingRecordPayload(
  namespace: string,
  fingerprint: string,
  peerId: string,
  expectedRevision: number
): Promise<void> {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const key = recordKey(namespace, fingerprint, peerId);
    const request = store.get(key);
    request.onsuccess = () => {
      const current = request.result as StoredTransportBindingRevision | undefined;
      if (current?.revision === expectedRevision) {
        store.put({ ...current, record: undefined, sourceObservations: [] });
      }
    };
    request.onerror = () => transaction.abort();
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? request.error ?? new Error('Could not prune transport-binding record'));
    };
  });
}

export async function addTransportBindingSourceObservation(
  namespace: string,
  fingerprint: string,
  peerId: string,
  observation: TransportBindingSourceObservation,
  now = Date.now()
): Promise<void> {
  if (typeof observation.source !== 'string'
    || observation.source.length < 1
    || observation.source.length > MAX_SOURCE_LABEL_LENGTH
    || !/^[\x20-\x7e]+$/.test(observation.source)
    || typeof observation.observedAt !== 'string') {
    throw new Error('Transport-binding source observation is invalid');
  }
  const observedAt = Date.parse(observation.observedAt);
  if (!Number.isFinite(observedAt)
    || new Date(observedAt).toISOString() !== observation.observedAt
    || !Number.isFinite(now)
    || observedAt > now + 5 * 60 * 1000
    || observedAt < now - TRANSPORT_BINDING_SOURCE_OBSERVATION_RETENTION_MS) {
    throw new Error('Transport-binding source observation timestamp is invalid or outside retention');
  }

  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(recordKey(namespace, fingerprint, peerId));
    request.onsuccess = () => {
      const current = request.result as StoredTransportBindingRevision | undefined;
      if (!current) {
        transaction.abort();
        return;
      }
      const retained = (Array.isArray(current.sourceObservations) ? current.sourceObservations : [])
        .filter((item) => item && typeof item.source === 'string'
          && item.source.length > 0 && item.source.length <= MAX_SOURCE_LABEL_LENGTH
          && /^[\x20-\x7e]+$/.test(item.source)
          && typeof item.observedAt === 'string'
          && Number.isFinite(Date.parse(item.observedAt))
          && new Date(Date.parse(item.observedAt)).toISOString() === item.observedAt
          && Date.parse(item.observedAt) >= now - TRANSPORT_BINDING_SOURCE_OBSERVATION_RETENTION_MS
          && Date.parse(item.observedAt) <= now + 5 * 60 * 1000)
        .filter((item) => item.source !== observation.source || item.observedAt !== observation.observedAt);
      retained.push(structuredClone(observation));
      retained.sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt));
      store.put({
        ...current,
        sourceObservations: retained.slice(0, MAX_TRANSPORT_BINDING_SOURCE_OBSERVATIONS)
      });
    };
    request.onerror = () => transaction.abort();
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? request.error ?? new Error('Could not store transport-binding source observation'));
    };
  });
}

export async function advanceTransportBindingRevisions(updates: TransportBindingRevisionUpdate[]): Promise<void> {
  const seen = new Set<string>();
  const records = updates.map((update) => {
    if (!Number.isSafeInteger(update.revision) || update.revision < 0
      || !Number.isSafeInteger(update.expectedRevision) || update.expectedRevision < -1) {
      throw new Error('Transport-binding revision update is invalid');
    }
    const key = recordKey(update.namespace, update.fingerprint, update.peerId);
    if (seen.has(key)) throw new Error('Transport-binding revision update contains a duplicate Peer ID');
    seen.add(key);
    return { ...update, key };
  });
  if (records.length === 0) return;
  const groupedPayloads = new Map<string, number>();
  for (const record of records) {
    if (record.record !== undefined) {
      const scope = JSON.stringify([record.namespace, record.fingerprint]);
      const count = (groupedPayloads.get(scope) ?? 0) + 1;
      if (count > MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE) {
        throw new Error(`Transport-binding cache capacity of ${MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE} records exceeded`);
      }
      groupedPayloads.set(scope, count);
    }
  }

  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    let failure: Error | undefined;
    const groups = new Map<string, typeof records>();
    for (const record of records) {
      const scope = JSON.stringify([record.namespace, record.fingerprint]);
      const group = groups.get(scope) ?? [];
      group.push(record);
      groups.set(scope, group);
    }
    const currentRows = new Map<string, unknown>();
    const scopeRowCounts = new Map<string, number>();
    let remaining = groups.size + records.length;
    const commit = () => {
      if (failure || remaining !== 0) return;
      for (const record of records) {
        const currentValue = currentRows.get(record.key);
        const currentRevision = storedRevisionHead(currentValue);
        if (!Number.isSafeInteger(currentRevision)) {
          failure = new Error('Stored transport-binding revision is invalid');
          transaction.abort();
          return;
        }
        if (currentRevision !== record.expectedRevision || record.revision <= currentRevision) {
          failure = new Error('Transport-binding revision changed or is not newer than the stored revision');
          transaction.abort();
          return;
        }
      }
      for (const [scope, group] of groups) {
        const newRecords = group.filter((record) => {
          const current = currentRows.get(record.key);
          if (!current || typeof current !== 'object') return true;
          const currentRecord = current as Record<string, unknown>;
          return currentRecord.namespace !== record.namespace
            || currentRecord.fingerprint !== record.fingerprint;
        }).length;
        if (newRecords > 0
          && (scopeRowCounts.get(scope) ?? 0) + newRecords > MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE) {
          failure = new Error(`Transport-binding cache capacity of ${MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE} records exceeded`);
          transaction.abort();
          return;
        }
      }
      for (const record of records) {
        const currentValue = currentRows.get(record.key);
        const current = isStoredRevisionRecord(currentValue) ? currentValue : undefined;
        const { expectedRevision: _expectedRevision, ...stored } = record;
        store.put({
          ...stored,
          sourceObservations: current ? copyStoredRecord(current).sourceObservations : []
        });
      }
    };
    for (const [scope, group] of groups) {
      const { namespace, fingerprint } = group[0];
      const updatedKeys = new Set(group.map((record) => record.key));
      let retainedPayloads = 0;
      let rowCount = 0;
      const availablePayloads = MAX_TRANSPORT_BINDING_RECORDS_PER_SCOPE
        - (groupedPayloads.get(scope) ?? 0);
      const request = store.index(SCOPE_INDEX).openCursor(scopeRange(namespace, fingerprint));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          scopeRowCounts.set(scope, rowCount);
          remaining -= 1;
          commit();
          return;
        }
        rowCount += 1;
        const current = cursor.value as Record<string, unknown>;
        const isUpdated = typeof current.key === 'string' && updatedKeys.has(current.key);
        if (!isUpdated && current.record !== undefined) {
          if (retainedPayloads < availablePayloads) {
            retainedPayloads += 1;
          } else {
            cursor.update({ ...current, record: undefined, sourceObservations: [] });
          }
        }
        cursor.continue();
      };
      request.onerror = () => {
        failure = request.error instanceof Error ? request.error : new Error('Could not read transport-binding revision');
        transaction.abort();
      };
    }
    for (const record of records) {
      const request = store.get(record.key);
      request.onsuccess = () => {
        currentRows.set(record.key, request.result);
        remaining -= 1;
        commit();
      };
      request.onerror = () => {
        failure = request.error instanceof Error ? request.error : new Error('Could not read transport-binding revision');
        transaction.abort();
      };
    }
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(failure ?? transaction.error ?? new Error('Could not store transport-binding revision'));
    };
  });
}
