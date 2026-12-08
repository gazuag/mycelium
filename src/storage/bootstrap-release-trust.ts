export interface BootstrapReleaseManifestHead {
  namespace: string;
  sequence: number;
  payloadDigest: string;
}

const DATABASE_NAME = 'mycelium_bootstrap_trust';
const DATABASE_VERSION = 1;
const STORE_NAME = 'release_manifest_heads';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'namespace' });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open bootstrap trust storage'));
    request.onblocked = () => reject(new Error('Bootstrap trust storage upgrade is blocked'));
  });
}

/**
 * Atomically advances the locally remembered root-signed manifest sequence.
 * A same-sequence manifest must have the same canonical payload digest.
 * Clearing browser site data also clears this rollback protection.
 */
export async function advanceBootstrapReleaseManifestHead(
  next: BootstrapReleaseManifestHead
): Promise<void> {
  if (!next.namespace || !Number.isSafeInteger(next.sequence) || next.sequence < 0
    || !/^[0-9a-f]{64}$/.test(next.payloadDigest)) {
    throw new Error('Invalid bootstrap release manifest head');
  }

  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(next.namespace);
    request.onsuccess = () => {
      const current = request.result as BootstrapReleaseManifestHead | undefined;
      if (current) {
        if (!Number.isSafeInteger(current.sequence) || current.sequence < 0
          || !/^[0-9a-f]{64}$/.test(current.payloadDigest)) {
          transaction.abort();
          return;
        }
        if (next.sequence < current.sequence
          || (next.sequence === current.sequence && next.payloadDigest !== current.payloadDigest)) {
          transaction.abort();
          return;
        }
      }
      if (!current || next.sequence > current.sequence) store.put(next);
    };
    request.onerror = () => {
      try { transaction.abort(); } catch { /* transaction may already be inactive */ }
    };
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(new Error('Bootstrap release manifest rollback or equivocation detected'));
    };
  });
}
