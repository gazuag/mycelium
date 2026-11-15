import type { Contact, SignedProfile, WebPushCapability } from '../types';
import { exportEncryptionPrivateKey, exportEncryptionPublicKey, generateEncryptionKeyPair } from '../crypto/dm-crypto';
import { compareFeedKey } from '../object-layer/feed-page';
import type { InboxBackfillState } from '../object-layer/inbox-sync';
import type { FeedCursor } from '../object-layer/types';

const DB_NAME = 'mycelium_p2p';
const DB_VERSION = 13;
const IDENTITY_STORE = 'identity';
const CONTACT_STORE = 'contacts';
export const PEER_METADATA_STATE_STORE = 'peer_metadata_state';
const PROFILE_STORE = 'profiles';
const DISCOVERY_STORE = 'discovery_interactions';
const INBOX_CURSOR_STORE = 'inbox_cursors';
const FEED_CURSOR_STORE = 'feed_cursors';
export const PEER_CONNECTION_OBSERVATION_STORE = 'peer_connection_observations';
export const FIND_FORWARDING_OBSERVATION_STORE = 'find_forwarding_observations';
export const OBJECT_SUPPLY_OBSERVATION_STORE = 'object_supply_observations';
export const MAX_CONNECTION_OBSERVATION_SESSIONS = 20;
let identityLoadPromise: Promise<CompleteLocalIdentityRecord | null> | null = null;

interface InboxCursorRecord {
  identity: string;
  cursor?: string;
  backfill_cursor?: string;
  backfill_end?: string;
  updated_at: string;
}

interface FeedCursorRecord extends FeedCursor {
  key: string;
  updated_at: string;
}

export interface LocalIdentityRecord {
  key: string;
  publicKey: string;
  privateKey: string;
  id?: string;
  encryptionPublicKey?: string;
  encryptionPrivateKey?: string;
  metadataSequence?: number;
}

export interface CompleteLocalIdentityRecord extends LocalIdentityRecord {
  encryptionPublicKey: string;
  encryptionPrivateKey: string;
}

export interface PeerMetadataStateRecord {
  publicKey: string;
  fingerprint: string;
  highestSequence: number;
}

export interface PeerMetadataContactUpdate {
  authenticatedDisplayName: string;
  follower: boolean;
  webPush: WebPushCapability | undefined;
  verifiedEncryptionPublicKey?: string;
}

export type AcceptPeerMetadataResult =
  | { status: 'accepted'; contact: Contact; highestSequence: number; encryptionKeyChanged: boolean }
  | { status: 'stale'; highestSequence: number }
  | { status: 'identity-mismatch' }
  | { status: 'invalid-input' }
  | { status: 'storage-failure' };

export async function ensureIdentityEncryptionKeyPair(identity: LocalIdentityRecord): Promise<CompleteLocalIdentityRecord> {
  if (identity.encryptionPublicKey && identity.encryptionPrivateKey) {
    return identity as CompleteLocalIdentityRecord;
  }
  const keyPair = await generateEncryptionKeyPair();
  return {
    ...identity,
    encryptionPublicKey: await exportEncryptionPublicKey(keyPair.publicKey),
    encryptionPrivateKey: await exportEncryptionPrivateKey(keyPair.privateKey)
  };
}

export function identityBackupFields(identity: CompleteLocalIdentityRecord) {
  if (identity.metadataSequence !== undefined && !isValidMetadataSequence(identity.metadataSequence)) {
    throw new Error('Identity metadata sequence is invalid.');
  }
  return {
    key: identity.key,
    publicKey: identity.publicKey,
    privateKey: identity.privateKey,
    id: identity.id,
    encryptionPublicKey: identity.encryptionPublicKey,
    encryptionPrivateKey: identity.encryptionPrivateKey,
    ...(identity.metadataSequence === undefined
      ? {}
      : { metadataSequence: identity.metadataSequence })
  };
}

export async function loadCurrentIdentityBackupFields(
  publicKey: string,
  fallbackId: string
): Promise<ReturnType<typeof identityBackupFields>> {
  const identity = await loadIdentity();
  if (!identity || identity.publicKey !== publicKey) {
    throw new Error('The active identity could not be verified in local storage.');
  }
  return identityBackupFields({
    ...identity,
    id: identity.id ?? fallbackId
  });
}

export async function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (db.objectStoreNames.contains('message_queue')) db.deleteObjectStore('message_queue');
      if (db.objectStoreNames.contains('direct_chat_messages')) db.deleteObjectStore('direct_chat_messages');
      if (!db.objectStoreNames.contains(IDENTITY_STORE)) {
        db.createObjectStore(IDENTITY_STORE, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(CONTACT_STORE)) {
        db.createObjectStore(CONTACT_STORE, { keyPath: 'publicKey' });
      }
      if (!db.objectStoreNames.contains(PEER_METADATA_STATE_STORE)) {
        db.createObjectStore(PEER_METADATA_STATE_STORE, { keyPath: 'publicKey' });
      }
      if (!db.objectStoreNames.contains(PROFILE_STORE)) {
        db.createObjectStore(PROFILE_STORE, { keyPath: 'author' });
      }
      if (db.objectStoreNames.contains('posts')) db.deleteObjectStore('posts');
      if (!db.objectStoreNames.contains(DISCOVERY_STORE)) {
        db.createObjectStore(DISCOVERY_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(INBOX_CURSOR_STORE)) {
        db.createObjectStore(INBOX_CURSOR_STORE, { keyPath: 'identity' });
      }
      if (!db.objectStoreNames.contains(FEED_CURSOR_STORE)) {
        db.createObjectStore(FEED_CURSOR_STORE, { keyPath: 'key' });
      }
      for (const storeName of [
        PEER_CONNECTION_OBSERVATION_STORE,
        FIND_FORWARDING_OBSERVATION_STORE,
        OBJECT_SUPPLY_OBSERVATION_STORE
      ]) {
        if (!db.objectStoreNames.contains(storeName)) {
          const store = db.createObjectStore(storeName, { keyPath: 'id' });
          store.createIndex('expires_at', 'expires_at');
        }
      }
      // Remove the obsolete v10 peer-candidate store without touching other data.
      if (db.objectStoreNames.contains('peer_candidates')) db.deleteObjectStore('peer_candidates');
      if (event.oldVersion < 11) {
        const identityStore = request.transaction!.objectStore(IDENTITY_STORE);
        const cursorRequest = identityStore.openCursor();
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) return;
          const identity = cursor.value as LocalIdentityRecord;
          if (identity.key === 'local' && identity.metadataSequence === undefined) {
            cursor.update({ ...identity, metadataSequence: 0 });
          }
          cursor.continue();
        };
      }
      if (event.oldVersion < 13) {
        const connections = request.transaction!.objectStore(PEER_CONNECTION_OBSERVATION_STORE);
        const cursorRequest = connections.openCursor();
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) return;
          const observation = cursor.value as { success_count?: unknown; [key: string]: unknown };
          const successCount = Number.isSafeInteger(observation.success_count)
            ? Math.min(MAX_CONNECTION_OBSERVATION_SESSIONS, Math.max(0, observation.success_count as number))
            : 0;
          if (observation.success_count !== successCount) {
            cursor.update({ ...observation, success_count: successCount });
          }
          cursor.continue();
        };
      }
    };

    request.onblocked = () => {
      console.warn('IndexedDB upgrade is blocked by another open connection.');
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
      };
      resolve(database);
    };
    request.onerror = () => reject(request.error);
  });
}

export async function saveIdentity(payload: LocalIdentityRecord) {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDENTITY_STORE, 'readwrite');
    const store = tx.objectStore(IDENTITY_STORE);
    const request = store.get(payload.key);
    request.onsuccess = () => {
      const current = request.result as LocalIdentityRecord | undefined;
      let next = payload;
      const currentSequence = current?.metadataSequence;
      const payloadSequence = payload.metadataSequence;
      if (current?.publicKey === payload.publicKey
        && currentSequence !== undefined
        && (isValidMetadataSequence(currentSequence)
          ? (!isValidMetadataSequence(payloadSequence) || payloadSequence < currentSequence)
          : !isValidMetadataSequence(payloadSequence))) {
        next = { ...payload, metadataSequence: currentSequence };
      }
      store.put(next);
    };
    request.onerror = () => reject(request.error);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function parseIdentityMetadataSequence(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isValidMetadataSequence(value)) {
    throw new Error('Identity backup metadata sequence is invalid.');
  }
  return value;
}

/**
 * Sequence allocation assumes one active metadata publisher per identity.
 * Separate devices importing the same identity are not coordinated.
 */
export async function nextLocalMetadataSequence(): Promise<number> {
  const db = await openDatabase();
  return new Promise<number>((resolve, reject) => {
    const tx = db.transaction(IDENTITY_STORE, 'readwrite');
    const store = tx.objectStore(IDENTITY_STORE);
    let sequence: number | null = null;
    let failureMessage = 'Local metadata sequence allocation failed.';
    const request = store.get('local');
    request.onsuccess = () => {
      const identity = request.result as LocalIdentityRecord | undefined;
      if (!identity) {
        failureMessage = 'Local identity is unavailable for metadata sequence allocation.';
        tx.abort();
        return;
      }
      const current = identity.metadataSequence;
      if (!isValidMetadataSequence(current)) {
        failureMessage = 'Local metadata sequence counter is missing or invalid.';
        tx.abort();
        return;
      }
      if (current === Number.MAX_SAFE_INTEGER) {
        failureMessage = 'Local metadata sequence counter is exhausted.';
        tx.abort();
        return;
      }
      sequence = current + 1;
      store.put({ ...identity, metadataSequence: sequence });
    };
    request.onerror = () => reject(request.error);
    tx.oncomplete = () => {
      if (sequence === null) reject(new Error('Local metadata sequence allocation completed without a sequence.'));
      else resolve(sequence);
    };
    tx.onerror = () => reject(tx.error ?? new Error('Local metadata sequence allocation failed.'));
    tx.onabort = () => reject(new Error(failureMessage));
  });
}

export async function saveIdentityIfAbsent(payload: LocalIdentityRecord): Promise<{
  identity: LocalIdentityRecord;
  created: boolean;
}> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDENTITY_STORE, 'readwrite');
    const store = tx.objectStore(IDENTITY_STORE);
    let result: { identity: LocalIdentityRecord; created: boolean } | undefined;
    const existing = store.get('local');
    existing.onsuccess = () => {
      if (existing.result) {
        result = { identity: existing.result as LocalIdentityRecord, created: false };
        return;
      }

      const candidate = { ...payload, key: 'local' };
      const add = store.add(candidate);
      add.onsuccess = () => {
        result = { identity: candidate, created: true };
      };
      add.onerror = () => reject(add.error);
    };
    existing.onerror = () => reject(existing.error);
    tx.oncomplete = () => {
      if (result) resolve(result);
      else reject(new Error('Identity initialization completed without a result.'));
    };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Identity initialization transaction aborted.'));
  });
}

export function loadIdentity(): Promise<CompleteLocalIdentityRecord | null> {
  if (!identityLoadPromise) {
    identityLoadPromise = loadAndMigrateIdentity().finally(() => {
      identityLoadPromise = null;
    });
  }
  return identityLoadPromise;
}

async function loadAndMigrateIdentity(): Promise<CompleteLocalIdentityRecord | null> {
  const db = await openDatabase();
  return new Promise<CompleteLocalIdentityRecord | null>((resolve, reject) => {
    const tx = db.transaction(IDENTITY_STORE, 'readonly');
    const store = tx.objectStore(IDENTITY_STORE);
    const request = store.get('local');
    request.onsuccess = () => {
      const stored = request.result as LocalIdentityRecord | undefined;
      if (!stored) {
        resolve(null);
        return;
      }
      void (async () => {
        const complete = await ensureIdentityEncryptionKeyPair(stored);
        if (!stored.encryptionPublicKey || !stored.encryptionPrivateKey) await saveIdentity(complete);
        resolve(complete);
      })().catch(reject);
    };
    request.onerror = () => reject(request.error);
  });
}

export async function deleteIdentity() {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDENTITY_STORE, 'readwrite');
    const store = tx.objectStore(IDENTITY_STORE);
    store.delete('local');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadInboxCursor(identityKey: string): Promise<string | null> {
  validateIdentityKey(identityKey);
  const db = await openDatabase();
  return new Promise<string | null>((resolve, reject) => {
    const transaction = db.transaction(INBOX_CURSOR_STORE, 'readonly');
    const request = transaction.objectStore(INBOX_CURSOR_STORE).get(identityKey);
    request.onsuccess = () => resolve((request.result as InboxCursorRecord | undefined)?.cursor ?? null);
    request.onerror = () => reject(request.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

export async function loadInboxBackfillState(identityKey: string): Promise<InboxBackfillState | null> {
  validateIdentityKey(identityKey);
  const db = await openDatabase();
  return new Promise<InboxBackfillState | null>((resolve, reject) => {
    const transaction = db.transaction(INBOX_CURSOR_STORE, 'readonly');
    const request = transaction.objectStore(INBOX_CURSOR_STORE).get(identityKey);
    request.onsuccess = () => {
      const record = request.result as InboxCursorRecord | undefined;
      resolve(record?.backfill_cursor && record.backfill_end
        ? { cursor: record.backfill_cursor, end: record.backfill_end }
        : null);
    };
    request.onerror = () => reject(request.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

export async function saveInboxBackfillState(
  identityKey: string,
  state: InboxBackfillState | null
): Promise<void> {
  validateIdentityKey(identityKey);
  if (state) {
    const cursorTime = validateIsoCursor(state.cursor);
    const endTime = validateIsoCursor(state.end);
    if (cursorTime > endTime) throw new Error('Inbox backfill cursor must not exceed its end timestamp');
  }
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(INBOX_CURSOR_STORE, 'readwrite');
    const store = transaction.objectStore(INBOX_CURSOR_STORE);
    const request = store.get(identityKey);
    request.onsuccess = () => {
      const existing = request.result as InboxCursorRecord | undefined;
      const next: InboxCursorRecord = {
        ...existing,
        identity: identityKey,
        updated_at: new Date().toISOString()
      };
      if (state) {
        next.backfill_cursor = state.cursor;
        next.backfill_end = state.end;
      } else {
        delete next.backfill_cursor;
        delete next.backfill_end;
      }
      store.put(next);
    };
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('Inbox backfill state transaction aborted'));
  });
}

export async function saveInboxCursor(identityKey: string, cursor: string): Promise<string> {
  validateIdentityKey(identityKey);
  const cursorTime = validateIsoCursor(cursor);
  const db = await openDatabase();
  return new Promise<string>((resolve, reject) => {
    const transaction = db.transaction(INBOX_CURSOR_STORE, 'readwrite');
    const store = transaction.objectStore(INBOX_CURSOR_STORE);
    const request = store.get(identityKey);
    let resultingCursor = cursor;
    request.onsuccess = () => {
      const existing = request.result as InboxCursorRecord | undefined;
      if (existing?.cursor && Date.parse(existing.cursor) > cursorTime) resultingCursor = existing.cursor;
      store.put({
        ...existing,
        identity: identityKey,
        cursor: resultingCursor,
        updated_at: new Date().toISOString()
      });
    };
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => resolve(resultingCursor);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('Inbox cursor transaction aborted'));
  });
}

export async function loadFeedCursor(localPublicKey: string, peerId: string): Promise<FeedCursor | null> {
  const key = feedCursorKey(localPublicKey, peerId);
  const db = await openDatabase();
  return new Promise<FeedCursor | null>((resolve, reject) => {
    const transaction = db.transaction(FEED_CURSOR_STORE, 'readonly');
    const request = transaction.objectStore(FEED_CURSOR_STORE).get(key);
    request.onsuccess = () => {
      const record = request.result as FeedCursorRecord | undefined;
      resolve(record ? { created_at: record.created_at, object_id: record.object_id } : null);
    };
    request.onerror = () => reject(request.error);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('Feed cursor transaction aborted'));
  });
}

export async function saveFeedCursor(
  localPublicKey: string,
  peerId: string,
  cursor: FeedCursor
): Promise<void> {
  const key = feedCursorKey(localPublicKey, peerId);
  validateFeedCursor(cursor);
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(FEED_CURSOR_STORE, 'readwrite');
    const store = transaction.objectStore(FEED_CURSOR_STORE);
    const request = store.get(key);
    request.onsuccess = () => {
      const existing = request.result as FeedCursorRecord | undefined;
      if (existing && compareFeedKey(cursor, existing) <= 0) return;
      store.put({
        key,
        created_at: cursor.created_at,
        object_id: cursor.object_id,
        updated_at: new Date().toISOString()
      } satisfies FeedCursorRecord);
    };
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('Feed cursor transaction aborted'));
  });
}

function feedCursorKey(localPublicKey: string, peerId: string): string {
  validateIdentityKey(localPublicKey);
  if (typeof peerId !== 'string' || peerId.trim().length === 0) {
    throw new Error('Feed cursor peer id must not be empty');
  }
  return `${localPublicKey}|${peerId}`;
}

function validateFeedCursor(cursor: FeedCursor): void {
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) {
    throw new Error('Feed cursor must be an object');
  }
  validateIsoCursor(cursor.created_at);
  if (typeof cursor.object_id !== 'string' || !/^[0-9a-f]{64}$/.test(cursor.object_id)) {
    throw new Error('Feed cursor object id must be a lowercase SHA-256 id');
  }
}

function validateIdentityKey(identityKey: string): void {
  if (typeof identityKey !== 'string' || identityKey.trim().length === 0) {
    throw new Error('Inbox cursor identity key must not be empty');
  }
}

function validateIsoCursor(cursor: string): number {
  const match = typeof cursor === 'string'
    ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})$/i.exec(cursor)
    : null;
  const timestamp = typeof cursor === 'string' ? Date.parse(cursor) : Number.NaN;
  if (!match || !Number.isFinite(timestamp)) {
    throw new Error('Inbox cursor must be a valid ISO timestamp');
  }

  const [, year, month, day, hour, minute, second, fraction = ''] = match;
  const calendar = new Date(0);
  calendar.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  calendar.setUTCHours(Number(hour), Number(minute), Number(second), Number((fraction + '000').slice(0, 3)));
  if (calendar.getUTCFullYear() !== Number(year)
    || calendar.getUTCMonth() !== Number(month) - 1
    || calendar.getUTCDate() !== Number(day)
    || calendar.getUTCHours() !== Number(hour)
    || calendar.getUTCMinutes() !== Number(minute)
    || calendar.getUTCSeconds() !== Number(second)) {
    throw new Error('Inbox cursor must be a valid ISO timestamp');
  }
  return timestamp;
}

export async function saveContact(contact: Contact) {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CONTACT_STORE, 'readwrite');
    const store = tx.objectStore(CONTACT_STORE);
    store.put(contact);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function acceptPeerMetadata(
  publicKey: string,
  fingerprint: string,
  sequence: number,
  fields: PeerMetadataContactUpdate
): Promise<AcceptPeerMetadataResult> {
  if (typeof publicKey !== 'string'
    || !publicKey.trim()
    || typeof fingerprint !== 'string'
    || !fingerprint.trim()
    || !Number.isSafeInteger(sequence)
    || sequence < 1
    || !fields
    || typeof fields !== 'object'
    || typeof fields.authenticatedDisplayName !== 'string'
    || typeof fields.follower !== 'boolean'
    || (fields.webPush !== undefined
      && (!fields.webPush
        || typeof fields.webPush !== 'object'
        || typeof fields.webPush.endpoint !== 'string'
        || typeof fields.webPush.p256dh !== 'string'
        || typeof fields.webPush.auth !== 'string'))
    || (fields.verifiedEncryptionPublicKey !== undefined
      && (typeof fields.verifiedEncryptionPublicKey !== 'string'
        || fields.verifiedEncryptionPublicKey.length === 0))) {
    return { status: 'invalid-input' };
  }

  let db: IDBDatabase;
  try {
    db = await openDatabase();
  } catch {
    return { status: 'storage-failure' };
  }

  return new Promise<AcceptPeerMetadataResult>((resolve) => {
    let outcome: AcceptPeerMetadataResult = { status: 'storage-failure' };
    let settled = false;
    const settle = (result: AcceptPeerMetadataResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let tx: IDBTransaction;
    try {
      tx = db.transaction([CONTACT_STORE, PEER_METADATA_STATE_STORE], 'readwrite');
    } catch {
      settle({ status: 'storage-failure' });
      return;
    }

    const contacts = tx.objectStore(CONTACT_STORE);
    const states = tx.objectStore(PEER_METADATA_STATE_STORE);
    let state: PeerMetadataStateRecord | undefined;
    let currentContact: Contact | undefined;
    let readsRemaining = 2;
    const processReads = () => {
      readsRemaining -= 1;
      if (readsRemaining !== 0) return;

      if ((state && state.fingerprint !== fingerprint)
        || (currentContact && (
          currentContact.publicKey !== publicKey
          || currentContact.fingerprint !== fingerprint
        ))) {
        outcome = { status: 'identity-mismatch' };
        return;
      }
      if (state && (!Number.isSafeInteger(state.highestSequence) || state.highestSequence < 1)) {
        outcome = { status: 'storage-failure' };
        return;
      }
      if (state && sequence <= state.highestSequence) {
        outcome = { status: 'stale', highestSequence: state.highestSequence };
        return;
      }

      const { contact: nextContact, encryptionKeyChanged } = buildUpdatedMetadataContact(
        currentContact,
        publicKey,
        fingerprint,
        fields
      );
      const nextState: PeerMetadataStateRecord = {
        publicKey,
        fingerprint,
        highestSequence: sequence
      };
      outcome = {
        status: 'accepted',
        contact: nextContact,
        highestSequence: sequence,
        encryptionKeyChanged
      };
      contacts.put(nextContact);
      states.put(nextState);
    };
    const stateRequest = states.get(publicKey);
    stateRequest.onsuccess = () => {
      state = stateRequest.result as PeerMetadataStateRecord | undefined;
      processReads();
    };
    stateRequest.onerror = () => {
      try {
        tx.abort();
      } catch {
        settle({ status: 'storage-failure' });
      }
    };
    const contactRequest = contacts.get(publicKey);
    contactRequest.onsuccess = () => {
      currentContact = contactRequest.result as Contact | undefined;
      processReads();
    };
    contactRequest.onerror = () => {
      try {
        tx.abort();
      } catch {
        settle({ status: 'storage-failure' });
      }
    };
    tx.oncomplete = () => settle(outcome);
    tx.onerror = () => settle({ status: 'storage-failure' });
    tx.onabort = () => settle({ status: 'storage-failure' });
  });
}

function buildUpdatedMetadataContact(
  current: Contact | undefined,
  publicKey: string,
  fingerprint: string,
  fields: PeerMetadataContactUpdate
): { contact: Contact; encryptionKeyChanged: boolean } {
  let encryptionFields: Pick<Contact, 'encryptionPublicKey' | 'encryptionKeyChanged'> = {};
  let encryptionKeyChanged = false;
  if (fields.verifiedEncryptionPublicKey) {
    if (current?.encryptionPublicKey
      && current.encryptionPublicKey !== fields.verifiedEncryptionPublicKey) {
      encryptionFields = {
        encryptionPublicKey: current.encryptionPublicKey,
        encryptionKeyChanged: true
      };
      encryptionKeyChanged = true;
    } else if (current?.encryptionPublicKey === fields.verifiedEncryptionPublicKey) {
      encryptionFields = {
        encryptionPublicKey: current.encryptionPublicKey,
        ...(current.encryptionKeyChanged === undefined
          ? {}
          : { encryptionKeyChanged: current.encryptionKeyChanged })
      };
    } else {
      encryptionFields = {
        encryptionPublicKey: fields.verifiedEncryptionPublicKey,
        ...(current?.encryptionKeyChanged === undefined
          ? {}
          : { encryptionKeyChanged: current.encryptionKeyChanged })
      };
    }
  } else if (current) {
    encryptionFields = {
      ...(current.encryptionPublicKey === undefined
        ? {}
        : { encryptionPublicKey: current.encryptionPublicKey }),
      ...(current.encryptionKeyChanged === undefined
        ? {}
        : { encryptionKeyChanged: current.encryptionKeyChanged })
    };
  }

  return {
    contact: {
      ...(current ?? {
        publicKey,
        fingerprint,
        addedAt: new Date().toISOString(),
        followed: false
      }),
      publicKey,
      fingerprint,
      authenticatedDisplayName: fields.authenticatedDisplayName,
      follower: fields.follower,
      webPush: fields.webPush,
      online: true,
      connected: true,
      ...encryptionFields
    },
    encryptionKeyChanged
  };
}

export async function clearContactWebPushCapabilityIfMatches(
  publicKey: string,
  fingerprint: string,
  expectedCapability: WebPushCapability
): Promise<Contact | null> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CONTACT_STORE, 'readwrite');
    const store = tx.objectStore(CONTACT_STORE);
    const request = store.get(publicKey);
    let updatedContact: Contact | null = null;

    request.onsuccess = () => {
      const current = request.result as Contact | undefined;
      if (!current
        || current.publicKey !== publicKey
        || current.fingerprint !== fingerprint
        || !sameWebPushCapability(current.webPush, expectedCapability)) return;
      updatedContact = { ...current, webPush: undefined };
      store.put(updatedContact);
    };
    request.onerror = () => reject(request.error);
    tx.oncomplete = () => resolve(updatedContact);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Contact update transaction aborted'));
  });
}

export async function loadContacts(): Promise<Contact[]> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CONTACT_STORE, 'readonly');
    const store = tx.objectStore(CONTACT_STORE);
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result as Contact[]);
    request.onerror = () => reject(request.error);
  });
}

function sameWebPushCapability(
  current: WebPushCapability | undefined,
  expected: WebPushCapability
): boolean {
  return current !== undefined
    && current.endpoint === expected.endpoint
    && current.p256dh === expected.p256dh
    && current.auth === expected.auth;
}

function isValidMetadataSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export async function deleteContact(publicKey: string) {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CONTACT_STORE, 'readwrite');
    const store = tx.objectStore(CONTACT_STORE);
    store.delete(publicKey);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveProfile(profile: SignedProfile) {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(PROFILE_STORE, 'readwrite');
    const store = tx.objectStore(PROFILE_STORE);
    store.put(profile);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadProfile(author: string): Promise<SignedProfile | null> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PROFILE_STORE, 'readonly');
    const store = tx.objectStore(PROFILE_STORE);
    const request = store.get(author);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
}

export async function saveDiscoveryInteraction(interaction: { id: string; type: 'seen' | 'liked' | 'disliked' | 'notInterested' | 'saved'; timestamp: string }) {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(DISCOVERY_STORE, 'readwrite');
    const store = tx.objectStore(DISCOVERY_STORE);
    store.put(interaction);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadDiscoveryInteractions() {
  const db = await openDatabase();
  return new Promise<any[]>((resolve, reject) => {
    const tx = db.transaction(DISCOVERY_STORE, 'readonly');
    const store = tx.objectStore(DISCOVERY_STORE);
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function clearAllLocalData() {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(
      [
        IDENTITY_STORE,
        CONTACT_STORE,
        PROFILE_STORE,
        DISCOVERY_STORE,
        INBOX_CURSOR_STORE,
        FEED_CURSOR_STORE,
        PEER_METADATA_STATE_STORE,
        PEER_CONNECTION_OBSERVATION_STORE,
        FIND_FORWARDING_OBSERVATION_STORE,
        OBJECT_SUPPLY_OBSERVATION_STORE
      ],
      'readwrite'
    );

    const stores = [
      tx.objectStore(IDENTITY_STORE),
      tx.objectStore(CONTACT_STORE),
      tx.objectStore(PROFILE_STORE),
      tx.objectStore(DISCOVERY_STORE),
      tx.objectStore(INBOX_CURSOR_STORE),
      tx.objectStore(FEED_CURSOR_STORE),
      tx.objectStore(PEER_METADATA_STATE_STORE),
      tx.objectStore(PEER_CONNECTION_OBSERVATION_STORE),
      tx.objectStore(FIND_FORWARDING_OBSERVATION_STORE),
      tx.objectStore(OBJECT_SUPPLY_OBSERVATION_STORE)
    ];

    stores.forEach((store) => store.clear());

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
