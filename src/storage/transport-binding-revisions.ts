export interface TransportBindingRevisionUpdate {
  namespace: string;
  fingerprint: string;
  peerId: string;
  revision: number;
  expectedRevision: number;
  record?: unknown;
}

export interface StoredTransportBindingRevision {
  key: string;
  namespace: string;
  fingerprint: string;
  peerId: string;
  revision: number;
  record?: unknown;
}

const DATABASE_NAME = 'mycelium_transport_binding_revisions';
const DATABASE_VERSION = 1;
const STORE_NAME = 'highest_seen_revisions';

function recordKey(namespace: string, fingerprint: string, peerId: string): string {
  return JSON.stringify([namespace, fingerprint, peerId]);
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'key' });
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

async function loadTransportBindingRevisionRecord(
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
  return (await loadTransportBindingRevisionRecord(namespace, fingerprint, peerId))?.revision ?? -1;
}

export async function loadTransportBindingRecord(
  namespace: string,
  fingerprint: string,
  peerId: string
): Promise<StoredTransportBindingRevision | undefined> {
  return loadTransportBindingRevisionRecord(namespace, fingerprint, peerId);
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

  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    let failure: Error | undefined;
    for (const record of records) {
      const request = store.get(record.key);
      request.onsuccess = () => {
        if (failure) return;
        const current = request.result as StoredTransportBindingRevision | undefined;
        const currentRevision = current?.revision ?? -1;
        if (currentRevision !== record.expectedRevision || record.revision <= currentRevision) {
          failure = new Error('Transport-binding revision changed or is not newer than the stored revision');
          transaction.abort();
          return;
        }
        const { expectedRevision: _expectedRevision, ...stored } = record;
        store.put(stored);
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
