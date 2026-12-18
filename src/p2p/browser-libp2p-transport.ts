import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey, peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { WebRTC } from '@multiformats/multiaddr-matcher';
import type { Libp2p } from 'libp2p';
import {
  MAX_TRANSPORT_BINDING_LIFETIME_SECONDS,
  signTransportBinding,
  transportBindingFingerprint,
  type SignedTransportBinding
} from '../crypto/transport-binding';
import { getTransportBindings, publishTransportBinding } from '../services/transport-binding-discovery';
import { addTransportBindingSourceObservation, advanceTransportBindingRevisions, loadTransportBindingHighestRevision } from '../storage/transport-binding-revisions';
import { parseSecureRelayAddress } from './libp2p-relay-address';

export const MYCELIUM_MAINNET_NAMESPACE = 'mycelium:mainnet';
const TRANSPORT_KEY_DATABASE = 'mycelium_browser_libp2p_transport';
const TRANSPORT_KEY_STORE = 'transport_identity';
const TRANSPORT_KEY_RECORD = 'ed25519-private-key-protobuf';
const RELAY_DIAL_TIMEOUT_MS = 15_000;
const ADDRESS_WAIT_TIMEOUT_MS = 15_000;

export interface MyceliumTransportIdentity {
  publicKey: string;
  privateKey: string;
}

type BrowserLibp2pNode = Libp2p;

interface BrowserLibp2pTransportOptions {
  relayMultiaddr?: string;
  namespace?: string;
  addressWaitTimeoutMs?: number;
  addressCheckIntervalMs?: number;
  bindingRefreshBeforeExpiryMs?: number;
  bindingRetryIntervalMs?: number;
  addressChangeDebounceMs?: number;
  createNode?: (privateKey: Awaited<ReturnType<typeof generateKeyPair>>) => Promise<BrowserLibp2pNode>;
  ensureRelayReservation?: (
    node: BrowserLibp2pNode,
    relayPeerId: ReturnType<typeof peerIdFromString>
  ) => Promise<void>;
  publishBinding?: (socket: WebSocket, record: SignedTransportBinding) => Promise<number>;
}

interface CircuitRelayTransportHandle {
  reservationStore: {
    addRelay(
      peerId: ReturnType<typeof peerIdFromString>,
      type: 'configured'
    ): Promise<unknown>;
  };
}

const circuitRelayTransports = new WeakMap<object, CircuitRelayTransportHandle>();

async function ensureConfiguredRelayReservation(
  node: BrowserLibp2pNode,
  relayPeerId: ReturnType<typeof peerIdFromString>
): Promise<void> {
  const relayTransport = circuitRelayTransports.get(node);
  if (!relayTransport) return;

  // A relay reservation belongs to the underlying connection. After a relay
  // process restart the connection may be open again while its old reservation
  // has been removed. addRelay() is idempotent for a live reservation and
  // recreates it when the old connection/reservation is stale.
  await relayTransport.reservationStore.addRelay(relayPeerId, 'configured');
}

function openTransportKeyDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(TRANSPORT_KEY_DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(TRANSPORT_KEY_STORE)) {
        request.result.createObjectStore(TRANSPORT_KEY_STORE);
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open libp2p transport-key storage'));
    request.onblocked = () => reject(new Error('Libp2p transport-key storage upgrade is blocked'));
  });
}

interface StoredTransportKey {
  fingerprint: string;
  privateKeyProtobuf: number[];
}

async function loadTransportKey(): Promise<StoredTransportKey | undefined> {
  const database = await openTransportKeyDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(TRANSPORT_KEY_STORE, 'readonly');
    const request = transaction.objectStore(TRANSPORT_KEY_STORE).get(TRANSPORT_KEY_RECORD);
    let value: StoredTransportKey | undefined;
    request.onsuccess = () => {
      const stored = request.result as StoredTransportKey | number[] | undefined;
      if (stored && !Array.isArray(stored)
        && typeof stored.fingerprint === 'string'
        && Array.isArray(stored.privateKeyProtobuf)) {
        value = stored;
      }
    };
    request.onerror = () => {
      database.close();
      reject(request.error ?? new Error('Could not load libp2p transport key'));
    };
    transaction.oncomplete = () => {
      database.close();
      resolve(value);
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not load libp2p transport key'));
    };
  });
}

async function storeTransportKeyIfIdentityMatches(
  fingerprint: string,
  bytes: Uint8Array,
  generatedKey: Awaited<ReturnType<typeof generateKeyPair>>
): Promise<Awaited<ReturnType<typeof generateKeyPair>>> {
  const database = await openTransportKeyDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(TRANSPORT_KEY_STORE, 'readwrite');
    const store = transaction.objectStore(TRANSPORT_KEY_STORE);
    const request = store.get(TRANSPORT_KEY_RECORD);
    let result: Awaited<ReturnType<typeof generateKeyPair>> | undefined;
    request.onsuccess = () => {
      const current = request.result as StoredTransportKey | number[] | undefined;
      if (current && !Array.isArray(current) && current.fingerprint === fingerprint
        && Array.isArray(current.privateKeyProtobuf)) {
        result = privateKeyFromProtobuf(new Uint8Array(current.privateKeyProtobuf));
        return;
      }
      store.put({ fingerprint, privateKeyProtobuf: Array.from(bytes) } satisfies StoredTransportKey, TRANSPORT_KEY_RECORD);
      result = generatedKey;
    };
    request.onerror = () => {
      reject(request.error ?? new Error('Could not check existing libp2p transport key'));
      transaction.abort();
    };
    transaction.oncomplete = () => {
      database.close();
      if (!result) reject(new Error('Libp2p transport-key transaction completed without a key'));
      else resolve(result);
    };
    transaction.onabort = transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not persist libp2p transport key'));
    };
  });
}

export async function loadOrCreateTransportPrivateKey(myceliumFingerprint: string) {
  if (typeof myceliumFingerprint !== 'string' || !/^(?:[0-9a-f]{2}:){7}[0-9a-f]{2}$/i.test(myceliumFingerprint)) {
    throw new Error('A valid Mycelium fingerprint is required for the transport identity');
  }
  const stored = await loadTransportKey();
  if (stored?.fingerprint === myceliumFingerprint) {
    return privateKeyFromProtobuf(new Uint8Array(stored.privateKeyProtobuf));
  }

  const generated = await generateKeyPair('Ed25519');
  return storeTransportKeyIfIdentityMatches(
    myceliumFingerprint,
    privateKeyToProtobuf(generated),
    generated
  );
}

async function createBrowserLibp2pNode(privateKey: Awaited<ReturnType<typeof generateKeyPair>>) {
  const [
    { circuitRelayTransport },
    { identify },
    { noise },
    { webRTC, webRTCDirect },
    { webSockets },
    { yamux },
    { createLibp2p }
  ] = await Promise.all([
    import('@libp2p/circuit-relay-v2'),
    import('@libp2p/identify'),
    import('@libp2p/noise'),
    import('@libp2p/webrtc'),
    import('@libp2p/websockets'),
    import('@libp2p/yamux'),
    import('libp2p')
  ]);
  const relayTransportFactory = circuitRelayTransport();
  let relayTransport: CircuitRelayTransportHandle | null = null;
  const node = await createLibp2p({
    privateKey,
    addresses: { listen: ['/p2p-circuit', '/webrtc'] },
    transports: [
      webSockets(),
      webRTC(),
      webRTCDirect(),
      (components) => {
        const transport = relayTransportFactory(components);
        relayTransport = transport as unknown as CircuitRelayTransportHandle;
        return transport;
      }
    ],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify() }
  });
  if (relayTransport) circuitRelayTransports.set(node, relayTransport);
  return node;
}

function getRoutableWebRtcAddress(node: BrowserLibp2pNode, peerId: string): string | undefined {
  return node.getMultiaddrs()
    .map((address) => address.toString())
    .find((address) => address.includes('/p2p-circuit/webrtc/')
      && address.endsWith(`/p2p/${peerId}`)
      && WebRTC.matches(multiaddr(address)));
}

async function waitForRoutableWebRtcAddress(
  node: BrowserLibp2pNode,
  peerId: string,
  timeoutMs = ADDRESS_WAIT_TIMEOUT_MS
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const address = getRoutableWebRtcAddress(node, peerId);
    if (address) return address;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Connected to relay, but libp2p advertised no routable WebRTC multiaddr');
}

function timestamp(secondsFromNow: number): string {
  return new Date(Math.floor(secondsFromNow / 1000) * 1000).toISOString().slice(0, 19) + 'Z';
}

export class BrowserLibp2pTransport {
  private node: BrowserLibp2pNode | null = null;
  private nodeActive = false;
  private peerId: string | null = null;
  private publishedBinding: SignedTransportBinding | null = null;
  private localBinding: SignedTransportBinding | null = null;
  private stopped = false;
  private nodeStopPromise: Promise<void> | null = null;
  private readonly relayMultiaddr: string | undefined;
  private readonly namespace: string;
  private readonly nodeFactory: NonNullable<BrowserLibp2pTransportOptions['createNode']>;
  private readonly publishBinding: NonNullable<BrowserLibp2pTransportOptions['publishBinding']>;
  private readonly addressWaitTimeoutMs: number;
  private readonly addressCheckIntervalMs: number;
  private readonly bindingRefreshBeforeExpiryMs: number;
  private readonly bindingRetryIntervalMs: number;
  private readonly addressChangeDebounceMs: number;
  private readonly ensureRelayReservation: NonNullable<BrowserLibp2pTransportOptions['ensureRelayReservation']>;
  private bindingRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private bindingRefreshContext: { socket?: WebSocket; fingerprint: string; peerId: string } | null = null;
  private addressChangeListener: EventListener | null = null;
  private refreshInFlight = false;
  private lastPublishedAddress: string | null = null;
  private lastPublishedExpiresAt = 0;
  private lastPublishedRevision = -1;
  private relayPeerId: ReturnType<typeof peerIdFromString> | null = null;

  constructor(
    private readonly identity: MyceliumTransportIdentity,
    options: BrowserLibp2pTransportOptions = {}
  ) {
    this.relayMultiaddr = options.relayMultiaddr?.trim() || undefined;
    this.namespace = options.namespace?.trim() || MYCELIUM_MAINNET_NAMESPACE;
    this.nodeFactory = options.createNode ?? createBrowserLibp2pNode;
    this.publishBinding = options.publishBinding ?? publishTransportBinding;
    this.addressWaitTimeoutMs = options.addressWaitTimeoutMs ?? ADDRESS_WAIT_TIMEOUT_MS;
    this.addressCheckIntervalMs = options.addressCheckIntervalMs ?? 5 * 60 * 1000;
    this.bindingRefreshBeforeExpiryMs = options.bindingRefreshBeforeExpiryMs ?? 12 * 60 * 60 * 1000;
    this.bindingRetryIntervalMs = options.bindingRetryIntervalMs ?? 60 * 1000;
    this.addressChangeDebounceMs = options.addressChangeDebounceMs ?? 250;
    this.ensureRelayReservation = options.ensureRelayReservation ?? ensureConfiguredRelayReservation;
  }

  async start(socket?: WebSocket): Promise<{ peerId: string; published: boolean }> {
    if (this.node || this.stopped) throw new Error('Browser libp2p transport cannot be started in its current state');
    const relay = this.relayMultiaddr ? parseSecureRelayAddress(this.relayMultiaddr) : undefined;
    const fingerprint = await transportBindingFingerprint(this.identity.publicKey);
    const privateKey = await loadOrCreateTransportPrivateKey(fingerprint);
    const node = await this.nodeFactory(privateKey);
    if (this.stopped) {
      await node.stop();
      return { peerId: peerIdFromPrivateKey(privateKey).toString(), published: false };
    }
    this.node = node;
    try {
      await node.start();
      this.nodeActive = !this.stopped;

      const peerId = peerIdFromPrivateKey(privateKey).toString();
      this.peerId = peerId;
      if (this.stopped) return { peerId, published: false };
      if (!relay) return { peerId, published: false };

      await node.dial(relay.address, { signal: AbortSignal.timeout(RELAY_DIAL_TIMEOUT_MS) });
      if (this.stopped) return { peerId, published: false };
      const address = await waitForRoutableWebRtcAddress(node, peerId, this.addressWaitTimeoutMs);
      if (this.stopped) return { peerId, published: false };
      this.bindingRefreshContext = { ...(socket?.readyState === 1 ? { socket } : {}), fingerprint, peerId };
      const relayPeerIdComponent = relay.address.getComponents().filter(({ name }) => name === 'p2p').pop();
      if (!relayPeerIdComponent?.value) throw new Error('Configured relay multiaddr has no Peer ID');
      this.relayPeerId = peerIdFromString(relayPeerIdComponent.value);
      if (socket?.readyState === 1) {
        await this.publishAddressBinding(socket, fingerprint, peerId, address);
        if (this.stopped) return { peerId, published: true };
        this.attachAddressChangeListeners(node);
        this.scheduleBindingRefresh(this.addressCheckIntervalMs);
        return { peerId, published: true };
      }
      await this.createOrRefreshLocalBinding(fingerprint, peerId, address);
      this.attachAddressChangeListeners(node);
      // Relay reservations are runtime state, not discovery state. Keep them
      // healthy even when this peer intentionally has no signalling socket.
      this.scheduleBindingRefresh(this.addressCheckIntervalMs);
      return { peerId, published: false };
    } catch (error) {
      try {
        await this.stop();
      } catch (stopError) {
        throw Object.assign(
          new Error('Browser libp2p transport startup failed and node cleanup failed'),
          { startupError: error, cleanupError: stopError }
        );
      }
      throw error;
    }
  }

  private async createOrRefreshLocalBinding(
    fingerprint: string,
    peerId: string,
    address: string
  ): Promise<SignedTransportBinding> {
    const existing = this.localBinding;
    const existingLease = existing?.binding.address_leases.find((lease) =>
      lease.type === 'multiaddr' && lease.address === address
    );
    const existingExpiry = existingLease ? Date.parse(existingLease.expires_at) : 0;
    if (existing
      && existing.binding.mycelium_fingerprint === fingerprint
      && existing.binding.peer_id === peerId
      && !existing.binding.revoked
      && Date.parse(existing.binding.expires_at) > Date.now() + this.bindingRefreshBeforeExpiryMs
      && existingExpiry > Date.now() + this.bindingRefreshBeforeExpiryMs) {
      return structuredClone(existing);
    }

    const storedRevision = await loadTransportBindingHighestRevision(this.namespace, fingerprint, peerId);
    const revision = Math.max(storedRevision, this.lastPublishedRevision) + 1;
    const issuedAt = Date.now();
    const expiresAt = issuedAt + MAX_TRANSPORT_BINDING_LIFETIME_SECONDS * 1000;
    const record = await signTransportBinding({
      domain: 'mycelium.transport-binding',
      schema_version: 1,
      network_namespace: this.namespace,
      mycelium_public_key: this.identity.publicKey,
      mycelium_fingerprint: fingerprint,
      peer_id: peerId,
      transport_key_type: 'libp2p-ed25519',
      revision,
      issued_at: timestamp(issuedAt),
      expires_at: timestamp(expiresAt),
      revoked: false,
      address_leases: [{
        type: 'multiaddr',
        address,
        expires_at: timestamp(expiresAt)
      }]
    }, this.identity.privateKey);

    await advanceTransportBindingRevisions([{
      namespace: this.namespace,
      fingerprint,
      peerId,
      revision,
      expectedRevision: storedRevision,
      record
    }]);
    await addTransportBindingSourceObservation(
      this.namespace,
      fingerprint,
      peerId,
      { source: 'local-self', observedAt: new Date().toISOString() }
    );
    this.localBinding = structuredClone(record);
    this.lastPublishedRevision = revision;
    return structuredClone(record);
  }

  private async publishAddressBinding(
    socket: WebSocket,
    fingerprint: string,
    peerId: string,
    address: string
  ): Promise<void> {
    if (socket.readyState !== 1) throw new Error('Discovery WebSocket is not open; transport binding publication is deferred');
    const record = await this.createOrRefreshLocalBinding(fingerprint, peerId, address);
    if (this.stopped) return;
    const publishedRevision = await this.publishBinding(socket, record);
    if (publishedRevision !== record.binding.revision) {
      throw new Error('Transport-binding publication returned an unexpected revision');
    }
    if (this.stopped) return;
    this.publishedBinding = structuredClone(record);
    this.lastPublishedAddress = address;
    this.lastPublishedExpiresAt = Date.parse(record.binding.expires_at);
    this.lastPublishedRevision = record.binding.revision;
  }

  private attachAddressChangeListeners(node: BrowserLibp2pNode) {
    const listener: EventListener = () => {
      this.scheduleBindingRefresh(this.addressChangeDebounceMs);
    };
    this.addressChangeListener = listener;
    node.addEventListener?.('self:peer:update', listener);
    node.addEventListener?.('transport:listening', listener);
    node.addEventListener?.('transport:close', listener);
    node.addEventListener?.('peer:connect', listener);
    node.addEventListener?.('peer:disconnect', listener);
  }

  private removeAddressChangeListeners(node: BrowserLibp2pNode) {
    if (!this.addressChangeListener) return;
    node.removeEventListener?.('self:peer:update', this.addressChangeListener);
    node.removeEventListener?.('transport:listening', this.addressChangeListener);
    node.removeEventListener?.('transport:close', this.addressChangeListener);
    node.removeEventListener?.('peer:connect', this.addressChangeListener);
    node.removeEventListener?.('peer:disconnect', this.addressChangeListener);
    this.addressChangeListener = null;
  }

  private scheduleBindingRefresh(delayMs: number) {
    if (this.stopped || !this.bindingRefreshContext) return;
    if (this.bindingRefreshTimer !== null) clearTimeout(this.bindingRefreshTimer);
    this.bindingRefreshTimer = setTimeout(() => {
      this.bindingRefreshTimer = null;
      void this.refreshBinding();
    }, Math.max(0, delayMs));
  }

  private async refreshBinding() {
    const context = this.bindingRefreshContext;
    const node = this.node;
    if (this.stopped || !context || !node || this.refreshInFlight) return;
    this.refreshInFlight = true;
    let retry = false;

    try {
      if (!this.relayMultiaddr || !this.relayPeerId) {
        throw new Error('Circuit relay configuration is unavailable during binding refresh');
      }

      const relay = parseSecureRelayAddress(this.relayMultiaddr);
      const relayConnections = node.getConnections(this.relayPeerId);
      if (!relayConnections.some((connection) => connection.status === 'open')) {
        await node.dial(relay.address, { signal: AbortSignal.timeout(RELAY_DIAL_TIMEOUT_MS) });
      }
      await this.ensureRelayReservation(node, this.relayPeerId);
      const address = await waitForRoutableWebRtcAddress(
        node,
        context.peerId,
        this.addressWaitTimeoutMs
      );
      if (this.stopped) return;

      const addressChanged = address !== this.lastPublishedAddress;
      const leaseNeedsRefresh = Date.now() >= this.lastPublishedExpiresAt - this.bindingRefreshBeforeExpiryMs;
      if (addressChanged || leaseNeedsRefresh) {
        if (context.socket?.readyState === 1) {
          await this.publishAddressBinding(context.socket, context.fingerprint, context.peerId, address);
        } else {
          await this.createOrRefreshLocalBinding(context.fingerprint, context.peerId, address);
        }
      }
    } catch (error) {
      retry = true;
      console.warn('[libp2p] Transport-binding refresh failed; will retry', error);
    } finally {
      this.refreshInFlight = false;
      if (!this.stopped) {
        this.scheduleBindingRefresh(retry ? this.bindingRetryIntervalMs : this.addressCheckIntervalMs);
      }
    }
  }

  async fetchBindingsForContacts(
    socket: WebSocket,
    fingerprints: string[],
    concurrency = 4
  ): Promise<Map<string, SignedTransportBinding[]>> {
    let next = 0;
    const failures: Error[] = [];
    const results = new Map<string, SignedTransportBinding[]>();
    const worker = async () => {
      while (next < fingerprints.length) {
        const fingerprint = fingerprints[next++];
        try {
          const records = await getTransportBindings(socket, this.namespace, fingerprint);
          results.set(fingerprint, records);
        } catch (error) {
          failures.push(new Error(`Could not fetch transport bindings for ${fingerprint}: ${error instanceof Error ? error.message : String(error)}`));
        }
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(Math.max(1, concurrency), fingerprints.length) },
      () => worker()
    ));
    if (failures.length > 0) {
      throw Object.assign(
        new Error(`One or more transport-binding lookups failed: ${failures.map(({ message }) => message).join('; ')}`),
        { partialResults: results }
      );
    }
    return results;
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.nodeActive = false;
    this.publishedBinding = null;
    this.localBinding = null;
    if (this.nodeStopPromise) return this.nodeStopPromise;
    const node = this.node;
    if (this.bindingRefreshTimer !== null) {
      clearTimeout(this.bindingRefreshTimer);
      this.bindingRefreshTimer = null;
    }
    this.bindingRefreshContext = null;
    if (node) this.removeAddressChangeListeners(node);
    this.node = null;
    this.peerId = null;
    if (!node) return Promise.resolve();
    this.nodeStopPromise = Promise.resolve()
      .then(() => node.stop())
      .catch((error: unknown) => {
        this.node = node;
        throw error;
      })
      .finally(() => {
        this.nodeStopPromise = null;
      });
    return this.nodeStopPromise;
  }

  get localPeerId(): string | null {
    return this.peerId;
  }

  getPublishedBinding(): SignedTransportBinding | null {
    const record = this.publishedBinding;
    const now = Date.now();
    const bindingExpiresAt = record ? Date.parse(record.binding.expires_at) : 0;
    if (this.stopped || !this.nodeActive || !this.node || !record
      || record.binding.revoked
      || !Number.isFinite(bindingExpiresAt)
      || bindingExpiresAt <= now
      || !record.binding.address_leases.some((lease) => lease.type === 'multiaddr'
        && Number.isFinite(Date.parse(lease.expires_at))
        && Date.parse(lease.expires_at) > now)) {
      return null;
    }
    return structuredClone(record);
  }

  getLocalBinding(): SignedTransportBinding | null {
    const record = this.localBinding;
    const now = Date.now();
    const bindingExpiresAt = record ? Date.parse(record.binding.expires_at) : 0;
    if (this.stopped || !this.nodeActive || !this.node || !record
      || record.binding.revoked
      || !Number.isFinite(bindingExpiresAt)
      || bindingExpiresAt <= now
      || !record.binding.address_leases.some((lease) => lease.type === 'multiaddr'
        && Number.isFinite(Date.parse(lease.expires_at))
        && Date.parse(lease.expires_at) > now)) {
      return null;
    }
    return structuredClone(record);
  }

  setSignallingSocket(socket: WebSocket): void {
    if (this.stopped || !this.relayMultiaddr) return;
    if (!this.bindingRefreshContext) {
      throw new Error('Browser libp2p transport has no active binding publication context');
    }
    this.bindingRefreshContext = { ...this.bindingRefreshContext, socket };
    if (this.bindingRefreshTimer !== null) {
      clearTimeout(this.bindingRefreshTimer);
      this.bindingRefreshTimer = null;
    }
  }

  async publishCurrentBinding(socket: WebSocket): Promise<boolean> {
    if (this.stopped || !this.relayMultiaddr || !this.relayPeerId || !this.node) return false;
    if (socket.readyState !== 1) throw new Error('Discovery WebSocket is not open; transport binding publication is deferred');
    const context = this.bindingRefreshContext;
    if (!context) throw new Error('Browser libp2p transport has no active binding publication context');
    this.bindingRefreshContext = { ...context, socket };
    if (this.bindingRefreshTimer !== null) {
      clearTimeout(this.bindingRefreshTimer);
      this.bindingRefreshTimer = null;
    }
    if (this.refreshInFlight) throw new Error('Transport-binding refresh is already in progress');
    this.refreshInFlight = true;
    try {
      const relay = parseSecureRelayAddress(this.relayMultiaddr);
      const relayConnections = this.node.getConnections(this.relayPeerId);
      if (!relayConnections.some((connection) => connection.status === 'open')) {
        await this.node.dial(relay.address, { signal: AbortSignal.timeout(RELAY_DIAL_TIMEOUT_MS) });
      }
      await this.ensureRelayReservation(this.node, this.relayPeerId);
      const address = await waitForRoutableWebRtcAddress(this.node, context.peerId, this.addressWaitTimeoutMs);
      if (this.stopped) return false;
      await this.publishAddressBinding(socket, context.fingerprint, context.peerId, address);
      return this.getPublishedBinding() !== null;
    } finally {
      this.refreshInFlight = false;
      if (!this.stopped) this.scheduleBindingRefresh(this.addressCheckIntervalMs);
    }
  }

  getNode(): BrowserLibp2pNode | null {
    return this.node;
  }

  getRelayMultiaddr(): string | null {
    return this.relayMultiaddr ?? null;
  }

  isRelayConnected(): boolean {
    if (!this.node || !this.relayPeerId) return false;
    return this.node.getConnections(this.relayPeerId).some((connection) => connection.status === 'open');
  }
}
