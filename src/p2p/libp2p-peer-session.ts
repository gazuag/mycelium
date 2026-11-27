import type { Connection, Stream } from '@libp2p/interface';
import type { Libp2p } from 'libp2p';
import { multiaddr } from '@multiformats/multiaddr';

import {
  MYCELIUM_MAINNET_NAMESPACE
} from './browser-libp2p-transport';
import { Libp2pDataChannelAdapter } from './libp2p-data-channel';
import { parseSecureRelayAddress } from './libp2p-relay-address';
import type { PeerConnectionManager } from './webrtc';
import {
  verifyTransportBinding,
  type SignedTransportBinding
} from '../crypto/transport-binding';

export const MYCELIUM_PEER_SESSION_PROTOCOL = '/mycelium/peer-session/1.0.0';

const DEFAULT_DIAL_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_SESSIONS = 20;

export interface BrowserLibp2pPeerSessionAdapterOptions {
  namespace?: string;
  protocol?: string;
  dialTimeoutMs?: number;
  maxSessions?: number;
}

export type IncomingLibp2pPeerSessionHandler = (
  transportPeerId: string,
  channel: Libp2pDataChannelAdapter,
  connection: Connection
) => void | Promise<void>;

function assertDirectWebRtcConnection(connection: Connection, expectedPeerId?: string): string {
  const remotePeerId = connection.remotePeer.toString();
  const remoteAddress = connection.remoteAddr.toString();

  if (expectedPeerId && remotePeerId !== expectedPeerId) {
    throw new Error('Libp2p connection authenticated an unexpected transport Peer ID');
  }
  if (connection.direct !== true || connection.limits != null) {
    throw new Error('Mycelium peer sessions require an unlimited direct connection');
  }
  // libp2p may retain the circuit-relay signaling prefix after a direct WebRTC upgrade.
  // `direct` and the absence of relay limits classify the actual connection path.
  if (!remoteAddress.includes('/webrtc/p2p/') && !remoteAddress.includes('/webrtc-direct/')) {
    throw new Error('Mycelium peer sessions require a WebRTC or WebRTC Direct transport connection');
  }

  return remotePeerId;
}

function isPublicWebRtcDirectAddress(value: string): boolean {
  try {
    const components = multiaddr(value).getComponents();
    const ip = components.find(({ name }) => name === 'ip4')?.value;
    if (!ip) return false;
    const octets = ip.split('.').map(Number);
    if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return false;
    }
    const [a, b, c] = octets;
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 192 && b === 168)
      || (a === 192 && b === 88 && c === 99)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113)
    );
  } catch {
    return false;
  }
}

export function hasActiveTransportBindingAddress(record: SignedTransportBinding, now = Date.now()): boolean {
  const bindingExpiry = Date.parse(record.binding.expires_at);
  return record.binding.revoked !== true
    && Number.isFinite(bindingExpiry)
    && bindingExpiry > now
    && record.binding.address_leases.some((lease) => {
      const expiry = Date.parse(lease.expires_at);
      return lease.type === 'multiaddr'
        && typeof lease.address === 'string'
        && Number.isFinite(expiry)
        && expiry > now;
    });
}

function selectBindingAddress(
  record: SignedTransportBinding,
  expectedFingerprint: string,
  namespace: string,
  relayMultiaddr?: string
): { peerId: string; address: ReturnType<typeof multiaddr> } {
  if (record.binding.network_namespace !== namespace) {
    throw new Error('Transport binding belongs to a different network namespace');
  }
  if (record.binding.mycelium_fingerprint !== expectedFingerprint) {
    throw new Error('Transport binding does not belong to the expected Mycelium identity');
  }
  if (record.binding.revoked) {
    throw new Error('Transport binding has been revoked');
  }
  const now = Date.now();
  if (!hasActiveTransportBindingAddress(record, now)) {
    throw new Error('Transport binding has no active, unexpired address lease');
  }
  if (record.binding.transport_key_type !== 'libp2p-ed25519') {
    throw new Error('Transport binding uses an unsupported transport key type');
  }

  const peerId = record.binding.peer_id;
  const relayPrefix = relayMultiaddr
    ? parseSecureRelayAddress(relayMultiaddr).address.toString() + '/p2p-circuit/webrtc/'
    : null;
  const activeLeases = record.binding.address_leases
    .filter((candidate) => candidate.type === 'multiaddr'
      && typeof candidate.address === 'string'
      && Number.isFinite(Date.parse(candidate.expires_at))
      && Date.parse(candidate.expires_at) > now);
  const lease = activeLeases
    .filter((candidate) => candidate.address.includes('/webrtc-direct/')
      && isPublicWebRtcDirectAddress(candidate.address))
    .sort((a, b) => Date.parse(b.expires_at) - Date.parse(a.expires_at))[0]
    ?? (relayPrefix
      ? activeLeases
        .filter((candidate) => candidate.address.startsWith(relayPrefix))
        .sort((a, b) => Date.parse(b.expires_at) - Date.parse(a.expires_at))[0]
      : undefined);

  if (!lease) {
    throw new Error('Transport binding has no active WebRTC Direct or configured-relay address');
  }

  const address = multiaddr(lease.address);
  const peerComponents = address.getComponents().filter(({ name }) => name === 'p2p');
  if (peerComponents[peerComponents.length - 1]?.value !== peerId) {
    throw new Error('Transport binding address does not identify its signed Peer ID');
  }

  return { peerId, address };
}

export class BrowserLibp2pPeerSessionAdapter {
  private readonly namespace: string;
  private readonly protocol: string;
  private readonly dialTimeoutMs: number;
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, Libp2pDataChannelAdapter>();
  private readonly pendingPeers = new Set<string>();
  private pendingOutbound = 0;
  private started = false;
  private readonly localPeerId: string;

  constructor(
    private readonly node: Libp2p,
    private readonly relayMultiaddr?: string,
    options: BrowserLibp2pPeerSessionAdapterOptions = {}
  ) {
    if (relayMultiaddr?.trim()) parseSecureRelayAddress(relayMultiaddr);
    this.localPeerId = node.peerId.toString();
    this.namespace = options.namespace ?? MYCELIUM_MAINNET_NAMESPACE;
    this.protocol = options.protocol ?? MYCELIUM_PEER_SESSION_PROTOCOL;
    this.dialTimeoutMs = options.dialTimeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;

    if (!Number.isInteger(this.maxSessions) || this.maxSessions < 1 || this.maxSessions > 20) {
      throw new Error('Mycelium libp2p peer-session limit must be between 1 and 20');
    }
  }

  async start(onIncoming: IncomingLibp2pPeerSessionHandler): Promise<void> {
    if (this.started) throw new Error('Libp2p peer-session adapter is already started');
    this.started = true;

    try {
      await this.node.handle(this.protocol, async (stream, connection) => {
        if (!this.started) {
          stream.abort(new Error('Peer-session adapter is stopping'));
          return;
        }

        let transportPeerId: string;
        try {
          transportPeerId = assertDirectWebRtcConnection(connection);
        } catch (error) {
          stream.abort(error instanceof Error ? error : new Error(String(error)));
          await connection.close().catch(() => {});
          return;
        }

        if (this.sessions.has(transportPeerId) || this.pendingPeers.has(transportPeerId)
          || this.sessions.size + this.pendingOutbound >= this.maxSessions) {
          stream.abort(new Error('Mycelium peer-session capacity reached or duplicate session received'));
          return;
        }

        const channel = new Libp2pDataChannelAdapter(stream);
        this.trackSession(transportPeerId, channel, connection);

        try {
          await onIncoming(transportPeerId, channel, connection);
          channel.activate();
        } catch (error) {
          channel.close();
          await connection.close().catch(() => {});
        }
      }, { maxInboundStreams: this.maxSessions });
    } catch (error) {
      this.started = false;
      throw error;
    }
  }

  async connect(
    record: SignedTransportBinding,
    expectedMyceliumFingerprint: string,
    manager: PeerConnectionManager
  ): Promise<Libp2pDataChannelAdapter> {
    if (!this.started) throw new Error('Libp2p peer-session adapter has not been started');
    if (this.sessions.size + this.pendingOutbound >= this.maxSessions) {
      throw new Error('Mycelium peer-session capacity reached');
    }

    const verifiedRecord = await verifyTransportBinding(record, {
      namespace: this.namespace,
      highestSeenRevision: -1
    });

    const { peerId, address } = selectBindingAddress(
      verifiedRecord,
      expectedMyceliumFingerprint,
      this.namespace,
      this.relayMultiaddr
    );
    if (this.sessions.has(peerId) || this.pendingPeers.has(peerId)) {
      throw new Error('A libp2p peer session already exists or is being opened for this transport Peer ID');
    }
    if (!address.toString().includes('/webrtc-direct/') && !this.shouldInitiate(peerId)) {
      throw new Error('The remote transport Peer ID is the designated dialer for this peer pair');
    }

    this.pendingPeers.add(peerId);
    this.pendingOutbound += 1;
    let connection: Connection | undefined;
    let channel: Libp2pDataChannelAdapter | undefined;

    try {
      connection = await this.node.dial(address, {
        signal: AbortSignal.timeout(this.dialTimeoutMs)
      });
      const authenticatedPeerId = assertDirectWebRtcConnection(connection, peerId);
      const stream: Stream = await connection.newStream(this.protocol, {
        signal: AbortSignal.timeout(this.dialTimeoutMs),
        runOnLimitedConnection: false
      });

      channel = new Libp2pDataChannelAdapter(stream);
      this.trackSession(authenticatedPeerId, channel, connection);
      manager.attachExternalDataChannel(expectedMyceliumFingerprint, channel);
      return channel;
    } catch (error) {
      channel?.close();
      if (connection) await connection.close().catch(() => {});
      throw error;
    } finally {
      this.pendingOutbound = Math.max(0, this.pendingOutbound - 1);
      this.pendingPeers.delete(peerId);
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    try {
      await this.node.unhandle(this.protocol);
    } finally {
      for (const channel of this.sessions.values()) channel.close();
      this.sessions.clear();
      this.pendingPeers.clear();
    }
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  get localTransportPeerId(): string {
    return this.localPeerId;
  }

  shouldInitiate(remoteTransportPeerId: string, remoteHasDirectListener = false): boolean {
    // A WebRTC Direct listener is dial-only from the browser's perspective.
    // If the remote peer advertises one, the browser must initiate regardless
    // of Peer ID ordering; transport-ID election is for symmetric relay paths.
    return remoteHasDirectListener || this.localPeerId < remoteTransportPeerId;
  }

  private trackSession(
    transportPeerId: string,
    channel: Libp2pDataChannelAdapter,
    connection: Connection
  ) {
    this.sessions.set(transportPeerId, channel);
    channel.addCloseListener(() => {
      if (this.sessions.get(transportPeerId) === channel) {
        this.sessions.delete(transportPeerId);
      }
      // A Mycelium application session owns its libp2p connection. Retaining a
      // connection after its only application stream closes can leave a stale
      // muxer in the connection manager, especially when the remote browser reloads.
      if (connection.status === 'open') {
        void connection.close().catch(() => {
          connection.abort(new Error('Closed libp2p connection after its Mycelium session ended'));
        });
      }
    });
  }
}

export { assertDirectWebRtcConnection, selectBindingAddress };
