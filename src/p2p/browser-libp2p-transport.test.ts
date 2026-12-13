import { webcrypto } from 'node:crypto';
import 'fake-indexeddb/auto';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportPrivateKey, exportPublicKey, generateIdentityKeyPair } from '../crypto/identity';
import { verifyTransportBinding, type SignedTransportBinding } from '../crypto/transport-binding';
import {
  BrowserLibp2pTransport,
  loadOrCreateTransportPrivateKey,
  MYCELIUM_MAINNET_NAMESPACE
} from './browser-libp2p-transport';

vi.mock('@libp2p/webrtc', () => ({ webRTC: vi.fn() }));

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

const databaseNames = [
  'mycelium_browser_libp2p_transport',
  'mycelium_transport_binding_revisions'
];
async function clearDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error(`Database deletion blocked: ${name}`));
  });
}

async function clearStorage(): Promise<void> {
  await Promise.all(databaseNames.map(clearDatabase));
}

function fakeNode(getMultiaddrs: () => ReturnType<typeof multiaddr>[]) {
  const events = new EventTarget();
  return {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    dial: vi.fn(async () => ({})),
    getConnections: vi.fn(() => [{ status: 'open' }]),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    getMultiaddrs
  };
}

async function makeIdentity() {
  const keys = await generateIdentityKeyPair();
  return {
    publicKey: await exportPublicKey(keys.publicKey),
    privateKey: await exportPrivateKey(keys.privateKey)
  };
}

afterEach(async () => {
  await clearStorage();
  vi.restoreAllMocks();
});

describe('BrowserLibp2pTransport', () => {
  it('persists and restores the Ed25519 transport key in its dedicated IndexedDB', async () => {
    const first = await loadOrCreateTransportPrivateKey('01:02:03:04:05:06:07:08');
    const second = await loadOrCreateTransportPrivateKey('01:02:03:04:05:06:07:08');

    expect(peerIdFromPrivateKey(second).toString()).toBe(peerIdFromPrivateKey(first).toString());
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('mycelium_browser_libp2p_transport', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    expect(database.objectStoreNames.contains('transport_identity')).toBe(true);
    database.close();
  });

  it('rotates the transport identity when the Mycelium identity changes or its key store is reset', async () => {
    const first = await loadOrCreateTransportPrivateKey('01:02:03:04:05:06:07:08');
    const rotatedForNewIdentity = await loadOrCreateTransportPrivateKey('11:12:13:14:15:16:17:18');
    expect(peerIdFromPrivateKey(rotatedForNewIdentity).toString()).not.toBe(peerIdFromPrivateKey(first).toString());
    await clearDatabase('mycelium_browser_libp2p_transport');
    const rotated = await loadOrCreateTransportPrivateKey('11:12:13:14:15:16:17:18');

    expect(peerIdFromPrivateKey(rotated).toString()).not.toBe(peerIdFromPrivateKey(first).toString());
  });

  it('starts without a relay and never publishes a binding', async () => {
    const node = fakeNode(() => []);
    const publishBinding = vi.fn<(socket: WebSocket, record: SignedTransportBinding) => Promise<number>>(
      async (_socket, _record) => 0
    );
    const transport = new BrowserLibp2pTransport(await makeIdentity(), {
      createNode: async () => node as never,
      publishBinding
    });

    const result = await transport.start({ readyState: 1 } as WebSocket);
    expect(result.published).toBe(false);
    expect(node.start).toHaveBeenCalledOnce();
    expect(node.dial).not.toHaveBeenCalled();
    expect(publishBinding).not.toHaveBeenCalled();
    expect(transport.getPublishedBinding()).toBeNull();
    expect(() => transport.setSignallingSocket({ readyState: 1 } as WebSocket)).not.toThrow();
    await transport.stop();
  });

  it('starts and listens without discovery, then publishes its binding when signalling returns', async () => {
    const identity = await makeIdentity();
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      return peerId
        ? [multiaddr('/dns4/relay.example.net/tcp/443/tls/ws/p2p/' + relayPeerId + '/p2p-circuit/webrtc/p2p/' + peerId)]
        : [];
    });
    const publishBinding = vi.fn(async (_socket: WebSocket, record: SignedTransportBinding) => record.binding.revision);
    const transport = new BrowserLibp2pTransport(identity, {
      relayMultiaddr: '/dns4/relay.example.net/tcp/443/tls/ws/p2p/' + relayPeerId,
      createNode: async () => node as never,
      publishBinding
    });

    const started = await transport.start();
    expect(started.published).toBe(false);
    expect(node.start).toHaveBeenCalledOnce();
    expect(node.dial).toHaveBeenCalledOnce();
    expect(publishBinding).not.toHaveBeenCalled();
    expect(transport.getPublishedBinding()).toBeNull();
    expect(transport.getLocalBinding()?.binding.peer_id).toBe(started.peerId);

    const socket = { readyState: 1, send: vi.fn() } as unknown as WebSocket;
    transport.setSignallingSocket(socket);
    await expect(transport.publishCurrentBinding(socket)).resolves.toBe(true);
    await vi.waitFor(() => expect(publishBinding).toHaveBeenCalledOnce());
    expect(transport.getPublishedBinding()?.binding.peer_id).toBe(started.peerId);
    expect(transport.getLocalBinding()?.binding.peer_id).toBe(started.peerId);
    await transport.stop();
  });

  it('uses an explicitly configured isolated network namespace for signed bindings', async () => {
    const identity = await makeIdentity();
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      return peerId
        ? [multiaddr('/dns4/relay.example.net/tcp/443/tls/ws/p2p/' + relayPeerId + '/p2p-circuit/webrtc/p2p/' + peerId)]
        : [];
    });
    const publishBinding = vi.fn(async (_socket: WebSocket, record: SignedTransportBinding) => record.binding.revision);
    const namespace = 'mycelium:isolated-network-test';
    const transport = new BrowserLibp2pTransport(identity, {
      namespace,
      relayMultiaddr: '/dns4/relay.example.net/tcp/443/tls/ws/p2p/' + relayPeerId,
      createNode: async () => node as never,
      publishBinding
    });

    const result = await transport.start({ readyState: 1 } as WebSocket);

    expect(result.published).toBe(true);
    const record = publishBinding.mock.calls[0]?.[1];
    expect(transport.getPublishedBinding()).toEqual(record);
    expect(transport.getPublishedBinding()).not.toBe(record);
    const exported = transport.getPublishedBinding();
    exported!.binding.address_leases[0].address = '/mutated';
    expect(transport.getPublishedBinding()?.binding.address_leases[0].address)
      .toBe(record?.binding.address_leases[0].address);
    expect(record?.binding.network_namespace).toBe(namespace);
    await expect(verifyTransportBinding(record!, {
      namespace,
      highestSeenRevision: -1
    })).resolves.toEqual(record);
    await transport.stop();
    expect(transport.getPublishedBinding()).toBeNull();
  });

  it('publishes a signed binding only for the actual advertised WebRTC circuit address', async () => {
    const identity = await makeIdentity();
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      if (!peerId) return [];
      return [multiaddr(
        `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}/p2p-circuit/webrtc/p2p/${peerId}`
      )];
    });
    const publishBinding = vi.fn<(socket: WebSocket, record: SignedTransportBinding) => Promise<number>>(
      async (_socket, _record) => 0
    );
    const transport = new BrowserLibp2pTransport(identity, {
      relayMultiaddr: `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`,
      createNode: async () => node as never,
      publishBinding
    });
    const socket = { readyState: 1 } as WebSocket;

    const result = await transport.start(socket);

    expect(result.published).toBe(true);
    expect(node.dial).toHaveBeenCalledOnce();
    expect(publishBinding).toHaveBeenCalledOnce();
    const [publishedSocket, record] = publishBinding.mock.calls[0]!;
    expect(publishedSocket).toBe(socket);
    expect(record.binding.network_namespace).toBe(MYCELIUM_MAINNET_NAMESPACE);
    expect(record.binding.peer_id).toBe(result.peerId);
    expect(record.binding.revision).toBe(0);
    expect(record.binding.address_leases[0].address).toBe(
      `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}/p2p-circuit/webrtc/p2p/${result.peerId}`
    );
    await expect(verifyTransportBinding(record, {
      namespace: MYCELIUM_MAINNET_NAMESPACE,
      highestSeenRevision: -1
    })).resolves.toEqual(record);
    await transport.stop();
  });

  it('publishes a new revision when the configured relay address changes across restart', async () => {
    const identity = await makeIdentity();
    const relayPeerIdA = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const relayPeerIdB = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const relayMultiaddrA = `/dns4/relay-a.example.net/tcp/443/tls/ws/p2p/${relayPeerIdA}`;
    const relayMultiaddrB = `/dns4/relay-b.example.net/tcp/443/tls/ws/p2p/${relayPeerIdB}`;
    let transportA!: BrowserLibp2pTransport;
    let transportB!: BrowserLibp2pTransport;
    const nodeA = fakeNode(() => {
      const peerId = transportA.localPeerId;
      return peerId ? [multiaddr(`${relayMultiaddrA}/p2p-circuit/webrtc/p2p/${peerId}`)] : [];
    });
    const nodeB = fakeNode(() => {
      const peerId = transportB.localPeerId;
      return peerId ? [multiaddr(`${relayMultiaddrB}/p2p-circuit/webrtc/p2p/${peerId}`)] : [];
    });
    const publishBinding = vi.fn(async (_socket: WebSocket, record: SignedTransportBinding) => record.binding.revision);

    transportA = new BrowserLibp2pTransport(identity, {
      relayMultiaddr: relayMultiaddrA,
      createNode: async () => nodeA as never,
      publishBinding
    });
    const first = await transportA.start({ readyState: 1 } as WebSocket);
    expect(first.published).toBe(true);
    await transportA.stop();

    transportB = new BrowserLibp2pTransport(identity, {
      relayMultiaddr: relayMultiaddrB,
      createNode: async () => nodeB as never,
      publishBinding
    });
    const second = await transportB.start({ readyState: 1 } as WebSocket);

    expect(second.peerId).toBe(first.peerId);
    expect(publishBinding).toHaveBeenCalledTimes(2);
    const records = publishBinding.mock.calls.map((call) => call[1]);
    expect(records[0].binding.revision).toBe(0);
    expect(records[1].binding.revision).toBe(1);
    expect(records[1].binding.address_leases[0].address).toContain('relay-b.example.net');
    await transportB.stop();
  });

  it('recreates a configured relay reservation after the relay connection reconnects', async () => {
    const identity = await makeIdentity();
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const relayMultiaddr = `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`;
    let relayConnected = true;
    let reservationActive = true;
    let transport!: BrowserLibp2pTransport;
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      return peerId && reservationActive
        ? [multiaddr(`${relayMultiaddr}/p2p-circuit/webrtc/p2p/${peerId}`)]
        : [];
    });
    node.getConnections.mockImplementation(() => relayConnected ? [{ status: 'open' }] : []);
    node.dial.mockImplementation(async () => {
      relayConnected = true;
      return {};
    });
    const ensureRelayReservation = vi.fn(async () => {
      reservationActive = true;
    });
    const publishBinding = vi.fn(async (_socket: WebSocket, record: SignedTransportBinding) => record.binding.revision);
    transport = new BrowserLibp2pTransport(identity, {
      relayMultiaddr,
      addressChangeDebounceMs: 1,
      createNode: async () => node as never,
      ensureRelayReservation,
      publishBinding
    });

    await transport.start({ readyState: 1 } as WebSocket);
    expect(ensureRelayReservation).not.toHaveBeenCalled();
    expect(publishBinding).toHaveBeenCalledOnce();

    relayConnected = false;
    reservationActive = false;
    node.dispatchEvent(new Event('peer:disconnect'));
    await vi.waitFor(() => expect(ensureRelayReservation).toHaveBeenCalledOnce());

    expect(node.dial).toHaveBeenCalledTimes(2);
    expect(reservationActive).toBe(true);

    // A reconnected socket can look open while its previous relay reservation
    // is still gone. Refresh the reservation even when no new dial is needed.
    reservationActive = false;
    node.dispatchEvent(new Event('peer:connect'));
    await vi.waitFor(() => expect(ensureRelayReservation).toHaveBeenCalledTimes(2));
    expect(node.dial).toHaveBeenCalledTimes(2);
    expect(reservationActive).toBe(true);
    expect(publishBinding).toHaveBeenCalledOnce();
    await transport.stop();
  });

  it('restores relay reservations after disconnect while running without discovery', async () => {
    const identity = await makeIdentity();
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const relayMultiaddr = `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`;
    let relayConnected = true;
    let reservationActive = true;
    let transport!: BrowserLibp2pTransport;
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      return peerId && reservationActive
        ? [multiaddr(`${relayMultiaddr}/p2p-circuit/webrtc/p2p/${peerId}`)]
        : [];
    });
    node.getConnections.mockImplementation(() => relayConnected ? [{ status: 'open' }] : []);
    node.dial.mockImplementation(async () => {
      relayConnected = true;
      return {};
    });
    const ensureRelayReservation = vi.fn(async () => {
      reservationActive = true;
    });
    const publishBinding = vi.fn(async (_socket: WebSocket, record: SignedTransportBinding) => record.binding.revision);
    transport = new BrowserLibp2pTransport(identity, {
      relayMultiaddr,
      addressChangeDebounceMs: 1,
      addressCheckIntervalMs: 100,
      createNode: async () => node as never,
      ensureRelayReservation,
      publishBinding
    });

    const started = await transport.start();
    expect(started.published).toBe(false);
    expect(transport.getLocalBinding()?.binding.peer_id).toBe(started.peerId);
    expect(publishBinding).not.toHaveBeenCalled();

    // Peer-only mode must still run periodic relay maintenance without a socket.
    await vi.waitFor(() => expect(ensureRelayReservation).toHaveBeenCalledOnce());
    expect(publishBinding).not.toHaveBeenCalled();

    // Simulate the relay process dropping its connection and reservation.
    relayConnected = false;
    reservationActive = false;
    node.dispatchEvent(new Event('peer:disconnect'));

    await vi.waitFor(() => expect(ensureRelayReservation).toHaveBeenCalledTimes(2));
    expect(node.dial).toHaveBeenCalledTimes(2);
    expect(reservationActive).toBe(true);
    expect(publishBinding).not.toHaveBeenCalled();

    // An open relay connection does not imply its previous reservation exists.
    reservationActive = false;
    node.dispatchEvent(new Event('peer:connect'));
    await vi.waitFor(() => expect(ensureRelayReservation).toHaveBeenCalledTimes(3));
    expect(node.dial).toHaveBeenCalledTimes(2);
    expect(reservationActive).toBe(true);
    expect(publishBinding).not.toHaveBeenCalled();
    await transport.stop();
  });

  it('updates the binding publication socket without restarting the peer node', async () => {
    const identity = await makeIdentity();
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const relayMultiaddr = `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`;
    let advertisedPort = 443;
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      return peerId
        ? [multiaddr(`/dns4/relay.example.net/tcp/${advertisedPort}/tls/ws/p2p/${relayPeerId}/p2p-circuit/webrtc/p2p/${peerId}`)]
        : [];
    });
    const publishBinding = vi.fn(async (_socket: WebSocket, record: SignedTransportBinding) => record.binding.revision);
    const transport = new BrowserLibp2pTransport(identity, {
      relayMultiaddr,
      addressChangeDebounceMs: 1,
      createNode: async () => node as never,
      publishBinding
    });
    const firstSocket = { readyState: 1 } as WebSocket;
    const replacementSocket = { readyState: 1 } as WebSocket;

    await transport.start(firstSocket);
    expect(publishBinding).toHaveBeenCalledOnce();
    advertisedPort = 444;
    transport.setSignallingSocket(replacementSocket);
    await expect(transport.publishCurrentBinding(replacementSocket)).resolves.toBe(true);
    await vi.waitFor(() => expect(publishBinding).toHaveBeenCalledTimes(2));

    expect(publishBinding.mock.calls[0]?.[0]).toBe(firstSocket);
    expect(publishBinding.mock.calls[1]?.[0]).toBe(replacementSocket);
    expect(publishBinding.mock.calls[1]?.[1].binding.revision).toBe(1);
    expect(publishBinding.mock.calls[1]?.[1].binding.address_leases[0].address).toContain('/tcp/444/');
    expect(transport.getPublishedBinding()).toEqual(publishBinding.mock.calls[1]?.[1]);
    expect(node.start).toHaveBeenCalledOnce();
    expect(node.stop).not.toHaveBeenCalled();
    await transport.stop();
  });

  it('does not retain a binding when publication returns a different revision', async () => {
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    let transport!: BrowserLibp2pTransport;
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      return peerId
        ? [multiaddr(`/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}/p2p-circuit/webrtc/p2p/${peerId}`)]
        : [];
    });
    const publishBinding = vi.fn(async () => 1);
    transport = new BrowserLibp2pTransport(await makeIdentity(), {
      relayMultiaddr: `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`,
      createNode: async () => node as never,
      publishBinding
    });

    await expect(transport.start({ readyState: 1 } as WebSocket))
      .rejects.toThrow('unexpected revision');
    expect(transport.getPublishedBinding()).toBeNull();
    await transport.stop();
  });

  it('returns null after the retained binding expires', async () => {
    const identity = await makeIdentity();
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    let transport!: BrowserLibp2pTransport;
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      return peerId
        ? [multiaddr(`/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}/p2p-circuit/webrtc/p2p/${peerId}`)]
        : [];
    });
    transport = new BrowserLibp2pTransport(identity, {
      relayMultiaddr: `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`,
      createNode: async () => node as never,
      publishBinding: async (_socket, record) => record.binding.revision
    });
    await transport.start({ readyState: 1 } as WebSocket);
    const currentTime = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(currentTime + 25 * 60 * 60 * 1000);

    expect(transport.getPublishedBinding()).toBeNull();
    await transport.stop();
  });

  it('renews a binding lease with a higher revision before it expires', async () => {
    const identity = await makeIdentity();
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const relayMultiaddr = `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`;
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      if (!peerId) return [];
      return [multiaddr(`${relayMultiaddr}/p2p-circuit/webrtc/p2p/${peerId}`)];
    });
    const publishBinding = vi.fn(async (_socket: WebSocket, record: SignedTransportBinding) => record.binding.revision);
    const transport = new BrowserLibp2pTransport(identity, {
      relayMultiaddr,
      addressChangeDebounceMs: 1,
      addressCheckIntervalMs: 60_000,
      bindingRefreshBeforeExpiryMs: 12 * 60 * 60 * 1000,
      createNode: async () => node as never,
      publishBinding
    });
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    await transport.start({ readyState: 1 } as WebSocket);
    now += 12 * 60 * 60 * 1000 + 1;
    node.dispatchEvent(new Event('self:peer:update'));
    await vi.waitFor(() => expect(publishBinding).toHaveBeenCalledTimes(2));

    const records = publishBinding.mock.calls.map((call) => call[1]);
    expect(records[1].binding.revision).toBe(1);
    expect(records[1].binding.address_leases[0].expires_at).not.toBe(
      records[0].binding.address_leases[0].expires_at
    );
    await transport.stop();
  });

  it('does not publish when the relay has no actual routable WebRTC advertisement', async () => {
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const node = fakeNode(() => []);
    const publishBinding = vi.fn<(socket: WebSocket, record: SignedTransportBinding) => Promise<number>>(
      async (_socket, _record) => 0
    );
    const transport = new BrowserLibp2pTransport(await makeIdentity(), {
      relayMultiaddr: `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`,
      addressWaitTimeoutMs: 1,
      createNode: async () => node as never,
      publishBinding
    });

    await expect(transport.start({ readyState: 1 } as WebSocket))
      .rejects.toThrow('advertised no routable WebRTC multiaddr');
    expect(publishBinding).not.toHaveBeenCalled();
    expect(node.stop).toHaveBeenCalledOnce();
    await transport.stop();
  });

  it('stops a partially started node when relay dialing fails', async () => {
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const node = fakeNode(() => []);
    node.dial.mockRejectedValue(new Error('relay unavailable'));
    const transport = new BrowserLibp2pTransport(await makeIdentity(), {
      relayMultiaddr: `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`,
      createNode: async () => node as never
    });

    await expect(transport.start({ readyState: 1 } as WebSocket)).rejects.toThrow('relay unavailable');
    expect(node.stop).toHaveBeenCalledOnce();
    await transport.stop();
  });

  it('stops a partially started node when binding publication fails', async () => {
    const relayPeerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const node = fakeNode(() => {
      const peerId = transport.localPeerId;
      if (!peerId) return [];
      return [multiaddr(
        `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}/p2p-circuit/webrtc/p2p/${peerId}`
      )];
    });
    const publishBinding = vi.fn<(socket: WebSocket, record: SignedTransportBinding) => Promise<number>>(
      async () => { throw new Error('binding publication failed'); }
    );
    const transport = new BrowserLibp2pTransport(await makeIdentity(), {
      relayMultiaddr: `/dns4/relay.example.net/tcp/443/tls/ws/p2p/${relayPeerId}`,
      createNode: async () => node as never,
      publishBinding
    });

    await expect(transport.start({ readyState: 1 } as WebSocket)).rejects.toThrow('binding publication failed');
    expect(node.stop).toHaveBeenCalledOnce();
    await transport.stop();
  });
});
