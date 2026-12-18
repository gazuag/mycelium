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
import {
  validateTransportAddress,
  type TransportAddressPolicy
} from '../crypto/transport-address-policy';

export const MYCELIUM_PEER_SESSION_PROTOCOL = '/mycelium/peer-session/1.0.0';

const DEFAULT_DIAL_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_SESSIONS = 20;

export interface BrowserLibp2pPeerSessionAdapterOptions {
  namespace?: string;
  protocol?: string;
  dialTimeoutMs?: number;
  maxSessions?: number;
  getLocalBinding?: () => SignedTransportBinding | null;
  onAuthenticatedBinding?: (record: SignedTransportBinding) => void | Promise<void>;
  addressPolicy?: TransportAddressPolicy;
}

export type IncomingLibp2pPeerSessionHandler = (
  transportPeerId: string,
  channel: Libp2pDataChannelAdapter,
  connection: Connection,
  remoteBinding: SignedTransportBinding
) => void | Promise<void>;

function assertDirectWebRtcConnection(connection: Connection, expectedPeerId?: string, relayMultiaddr?: string): string {
  const remotePeerId = connection.remotePeer.toString();
  const remoteAddress = connection.remoteAddr.toString();

  if (expectedPeerId && remotePeerId !== expectedPeerId) {
    throw new Error('Libp2p connection authenticated an unexpected transport Peer ID');
  }
  const isDirectWebRtc = connection.direct === true
    && connection.limits == null
    && (remoteAddress.includes('/webrtc/p2p/') || remoteAddress.includes('/webrtc-direct/'));
  const configuredRelayPrefix = relayMultiaddr
    ? parseSecureRelayAddress(relayMultiaddr).address.toString() + '/p2p-circuit'
    : undefined;
  const isConfiguredRelay = connection.direct === false
    && connection.limits != null
    && Boolean(configuredRelayPrefix && remoteAddress.startsWith(configuredRelayPrefix));
  if (!isDirectWebRtc && !isConfiguredRelay) {
    throw new Error('Mycelium peer sessions require direct WebRTC or the configured authenticated circuit relay');
  }

  return remotePeerId;
}

function isDialableWebRtcDirectAddress(
  value: string,
  expectedPeerId: string,
  addressPolicy: TransportAddressPolicy
): boolean {
  try {
    return validateTransportAddress(value, expectedPeerId, addressPolicy).type === 'webrtc-direct';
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
  relayMultiaddr?: string,
  addressPolicy: TransportAddressPolicy = 'public'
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
      && isDialableWebRtcDirectAddress(candidate.address, peerId, addressPolicy))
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

const PEER_SESSION_BINDING_HANDSHAKE = 'MYCELIUM_BINDING_HANDSHAKE';
const PEER_SESSION_HANDSHAKE_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function sendBindingHandshake(
  channel: Libp2pDataChannelAdapter,
  record: SignedTransportBinding
): Promise<void> {
  channel.send(JSON.stringify({ type: PEER_SESSION_BINDING_HANDSHAKE, binding: record }));
}

function waitForBindingHandshake(
  channel: Libp2pDataChannelAdapter,
  transportPeerId: string,
  namespace: string,
  relayMultiaddr: string | undefined,
  addressPolicy: TransportAddressPolicy,
  expectedFingerprint?: string
): Promise<SignedTransportBinding> {
  return new Promise((resolve, reject) => {
    const previousHandler = channel.onmessage;
    let settled = false;
    const finish = (error?: Error, record?: SignedTransportBinding) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeCloseListener();
      channel.onmessage = previousHandler;
      if (error) reject(error);
      else resolve(record!);
    };
    const timer = setTimeout(() => {
      finish(new Error('Timed out waiting for the signed Mycelium transport-binding handshake'));
    }, PEER_SESSION_HANDSHAKE_TIMEOUT_MS);
    const removeCloseListener = channel.addCloseListener(() => {
      finish(new Error('Peer session closed before its signed transport-binding handshake completed'));
    });
    channel.onmessage = ((event: MessageEvent) => {
      void (async () => {
        try {
          const message = JSON.parse(String(event.data)) as unknown;
          if (!isRecord(message)
            || Object.keys(message).sort().join(',') !== 'binding,type'
            || message.type !== PEER_SESSION_BINDING_HANDSHAKE) {
            throw new Error('Peer session did not begin with a signed transport-binding handshake');
          }
          const verified = await verifyTransportBinding(message.binding, {
            namespace,
            highestSeenRevision: -1
          });
          if (verified.binding.peer_id !== transportPeerId) {
            throw new Error('Signed transport binding does not match the authenticated libp2p Peer ID');
          }
          if (expectedFingerprint && verified.binding.mycelium_fingerprint !== expectedFingerprint) {
            throw new Error('Signed transport binding does not match the expected Mycelium identity');
          }
          selectBindingAddress(
            verified,
            verified.binding.mycelium_fingerprint,
            namespace,
            relayMultiaddr,
            addressPolicy
          );
          finish(undefined, verified);
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      })();
    }) as RTCDataChannel['onmessage'];
  });
}

export class BrowserLibp2pPeerSessionAdapter {
  private readonly namespace: string;
  private readonly protocol: string;
  private readonly dialTimeoutMs: number;
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, Libp2pDataChannelAdapter>();
  private readonly pendingPeers = new Set<string>();
  private readonly closingConnections = new Map<string, Promise<void>>();
  private pendingOutbound = 0;
  private started = false;
  private readonly localPeerId: string;

  constructor(
    private readonly node: Libp2p,
    private readonly relayMultiaddr?: string,
    private readonly options: BrowserLibp2pPeerSessionAdapterOptions = {}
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
          transportPeerId = assertDirectWebRtcConnection(connection, undefined, this.relayMultiaddr);
        } catch (error) {
          stream.abort(error instanceof Error ? error : new Error(String(error)));
          await connection.close().catch(() => {});
          return;
        }

        if (this.closingConnections.has(transportPeerId)
          || this.sessions.has(transportPeerId) || this.pendingPeers.has(transportPeerId)
          || this.sessions.size + this.pendingOutbound >= this.maxSessions) {
          stream.abort(new Error('Mycelium peer-session capacity reached or duplicate session received'));
          return;
        }

        const channel = new Libp2pDataChannelAdapter(stream);
        this.trackSession(transportPeerId, channel, connection);
        channel.activate();

        try {
          const remoteBinding = await waitForBindingHandshake(
            channel,
            transportPeerId,
            this.namespace,
            this.relayMultiaddr,
            this.options.addressPolicy ?? 'public'
          );
          const localBinding = this.options.getLocalBinding?.();
          if (!localBinding) throw new Error('Local signed transport binding is unavailable for the peer-session handshake');
          await sendBindingHandshake(channel, localBinding);
          await this.options.onAuthenticatedBinding?.(remoteBinding);
          await onIncoming(transportPeerId, channel, connection, remoteBinding);
        } catch (error) {
          channel.close();
          await connection.close().catch(() => {});
        }
      }, { maxInboundStreams: this.maxSessions, runOnLimitedConnection: true });
    } catch (error) {
      this.started = false;
      throw error;
    }
  }

  async connect(
    record: SignedTransportBinding,
    expectedMyceliumFingerprint: string,
    manager: PeerConnectionManager,
    forceInitiator = false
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
      this.relayMultiaddr,
      this.options.addressPolicy ?? 'public'
    );
    await this.waitForClosingConnection(peerId);
    if (this.sessions.has(peerId) || this.pendingPeers.has(peerId)) {
      throw new Error('A libp2p peer session already exists or is being opened for this transport Peer ID');
    }
    if (!forceInitiator && !address.toString().includes('/webrtc-direct/') && !this.shouldInitiate(peerId)) {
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
      const authenticatedPeerId = assertDirectWebRtcConnection(connection, peerId, this.relayMultiaddr);
      const stream: Stream = await connection.newStream(this.protocol, {
        signal: AbortSignal.timeout(this.dialTimeoutMs),
        runOnLimitedConnection: true
      });

      channel = new Libp2pDataChannelAdapter(stream);
      this.trackSession(authenticatedPeerId, channel, connection);
      channel.activate();
      const localBinding = this.options.getLocalBinding?.();
      if (!localBinding) throw new Error('Local signed transport binding is unavailable for the peer-session handshake');
      const remoteBindingPromise = waitForBindingHandshake(
        channel,
        authenticatedPeerId,
        this.namespace,
        this.relayMultiaddr,
        this.options.addressPolicy ?? 'public',
        expectedMyceliumFingerprint
      );
      await sendBindingHandshake(channel, localBinding);
      const remoteBinding = await remoteBindingPromise;
      await this.options.onAuthenticatedBinding?.(remoteBinding);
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
      await Promise.all([...this.closingConnections.values()]);
      this.pendingPeers.clear();
    }
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  hasSessionForTransportPeer(transportPeerId: string): boolean {
    return this.sessions.has(transportPeerId) || this.pendingPeers.has(transportPeerId);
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

  private async waitForClosingConnection(transportPeerId: string): Promise<void> {
    const closing = this.closingConnections.get(transportPeerId);
    if (closing) await closing;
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
        const closing = (async () => {
          try {
            await connection.close();
          } catch {
            connection.abort(new Error('Closed libp2p connection after its Mycelium session ended'));
          }
        })();
        this.closingConnections.set(transportPeerId, closing);
        void closing.finally(() => {
          if (this.closingConnections.get(transportPeerId) === closing) {
            this.closingConnections.delete(transportPeerId);
          }
        });
      }
    });
  }
}

export { assertDirectWebRtcConnection, selectBindingAddress };
