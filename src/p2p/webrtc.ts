import { shouldYieldToRemoteOffer, type PeerSignalMessage } from './signalling';
import type { ConnectionState, PeerMetadata } from '../types';
import { buildPacket, createPacketId, isMyceliumPacket, type MyceliumPacket, type PacketSigner } from './protocol';
import { MAX_FEED_PAGE_SIZE } from '../object-layer/feed-page';
import type { DistributedObject, FeedCursor, FeedPageMetadata, ObjectPacket } from '../object-layer/types';
import { FALLBACK_ICE_SERVERS } from '../services/metered-turn';

let ICE_SERVERS: RTCIceServer[] = FALLBACK_ICE_SERVERS;

export const POST_REQUEST_LIMIT_MAX = MAX_FEED_PAGE_SIZE;
const DEFAULT_POST_REQUEST_LIMIT = 100;

function normalizePostRequestLimit(value: unknown): number {
  const normalized = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(normalized) || normalized <= 0) return DEFAULT_POST_REQUEST_LIMIT;
  return Math.min(normalized, POST_REQUEST_LIMIT_MAX);
}

function parseFeedCursor(value: unknown): FeedCursor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const cursor = value as Partial<FeedCursor>;
  return typeof cursor.created_at === 'string'
    && !Number.isNaN(Date.parse(cursor.created_at))
    && typeof cursor.object_id === 'string'
    && cursor.object_id.length > 0
    ? { created_at: cursor.created_at, object_id: cursor.object_id }
    : null;
}

function parseFeedPageMetadata(value: unknown): FeedPageMetadata | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const page = value as Partial<FeedPageMetadata>;
  if ((page.request_id !== null && typeof page.request_id !== 'string')
    || typeof page.has_more !== 'boolean') {
    return undefined;
  }
  const nextCursor = page.next_cursor === null ? null : parseFeedCursor(page.next_cursor);
  if (page.next_cursor !== null && nextCursor === null) return undefined;
  return {
    request_id: page.request_id ?? null,
    next_cursor: nextCursor,
    has_more: page.has_more
  };
}

function parseRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

export function configureIceServers(iceServers: RTCIceServer[]) {
  ICE_SERVERS = [...iceServers];
}
const PING_INTERVAL_MS = 30000;
const OFFER_RECOVERY_TIMEOUT_MS = 10000;
let nextManagerId = 1;
let nextConnectionId = 1;

export interface PeerDataChannel {
  label: string;
  id: number | null;
  readyState: RTCDataChannelState;
  onopen: RTCDataChannel['onopen'];
  onclose: RTCDataChannel['onclose'];
  onmessage: RTCDataChannel['onmessage'];
  send(data: string): void;
  close(): void;
  activate?: () => void;
}

export interface PeerConnectionManagerOptions {
  externalTransport?: boolean;
  expectedRemotePublicKey?: string;
  onPeerIntroductionsPacket?: (peerId: string, packet: MyceliumPacket) => void;
}

function createInertPeerConnection(): RTCPeerConnection {
  return {
    connectionState: 'connected',
    iceConnectionState: 'connected',
    iceGatheringState: 'complete',
    signalingState: 'stable',
    sctp: null,
    close: () => {}
  } as unknown as RTCPeerConnection;
}

export class PeerConnectionManager {
  private peerConnection: RTCPeerConnection;
  private dataChannel: PeerDataChannel | null = null;
  private localId: string;
  private remoteId: string | null = null;
  private pendingIceCandidates: Array<{ negotiationId: string; candidate: RTCIceCandidateInit | null }> = [];
  private makingOffer = false;
  private polite = false;
  private onState: (peerId: string, state: ConnectionState) => void;
  private onObject: (peerId: string, object: DistributedObject) => void;
  private onMetadata: (peerId: string, metadata: PeerMetadata, packet?: MyceliumPacket) => void;
  private onRequestPosts: (peerId: string, since?: string | null, limit?: number, after?: FeedCursor | null, requestId?: string) => void;
  private onObjectsBatch: (peerId: string, objects: DistributedObject[], page?: FeedPageMetadata) => void;
  private onSignal: (message: PeerSignalMessage, socket?: WebSocket) => void | Promise<void>;
  private onOpen: (peerId: string) => void;
  private onClose: (peerId: string) => void;
  private onEvent: (peerId: string, event: string) => void;
  private onProfileRequest: (peerId: string) => void;
  private onIdentityProfileRequest: (peerId: string, requestId: string) => void;
  private onIdentityProfileResponse: (peerId: string, requestId: string, object: unknown) => void;
  private onObjectPacket?: (peerId: string, packet: ObjectPacket) => void;
  private packetSigner?: PacketSigner;
  private helloSent = false;
  private readonly remoteCapabilities = new Set<string>();
  private pingIntervalId: number | null = null;
  private capabilities: string[];
  private softwareVersion: string;
  private readonly managerId = `manager-${nextManagerId++}`;
  private localConnectionId = '';
  private activeNegotiationId: string | null = null;
  private connectionCreatedAt = 0;
  private connectionEstablishedAt = 0;
  private isOfferer = false;
  private signalProcessing: Promise<void> = Promise.resolve();
  private signallingSocket: WebSocket | null = null;
  private localDescriptionSignalPending = false;
  private pendingLocalIceSignals: PeerSignalMessage[] = [];
  private destroyed = false;
  private readonly externalTransport: boolean;
  private readonly expectedRemotePublicKey?: string;
  private readonly onPeerIntroductionsPacket?: PeerConnectionManagerOptions['onPeerIntroductionsPacket'];
  private awaitingIncomingChannel = false;
  private offerRecoveryTimerId: ReturnType<typeof globalThis.setTimeout> | null = null;
  private pendingIdentityProfileRequestId: string | null = null;
  private identityProfileRequestResolved = false;
  private identityProfileRequestTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  constructor(
    localId: string,
    onState: (peerId: string, state: ConnectionState) => void,
    onSignal: (message: PeerSignalMessage, socket?: WebSocket) => void | Promise<void>,
    onObject: (peerId: string, object: DistributedObject) => void,
    onMetadata: (peerId: string, metadata: PeerMetadata, packet?: MyceliumPacket) => void,
    onRequestPosts: (peerId: string, since?: string | null, limit?: number, after?: FeedCursor | null, requestId?: string) => void,
    onObjectsBatch: (peerId: string, objects: DistributedObject[], page?: FeedPageMetadata) => void,
    onOpen: (peerId: string) => void,
    onClose: (peerId: string) => void,
    onEvent: (peerId: string, event: string) => void,
    onProfileRequest: (peerId: string) => void,
    packetSigner?: PacketSigner,
    capabilities: string[] = ['profiles', 'posts', 'messages', 'relay-v1'],
    softwareVersion = 'mycelium-web/0.1',
    onObjectPacket?: (peerId: string, packet: ObjectPacket) => void,
    onIdentityProfileRequest: (peerId: string, requestId: string) => void = () => {},
    onIdentityProfileResponse: (peerId: string, requestId: string, object: unknown) => void = () => {},
    options: PeerConnectionManagerOptions = {}
  ) {
    this.localId = localId;
    this.onState = onState;
    this.onObject = onObject;
    this.onMetadata = onMetadata;
    this.onRequestPosts = onRequestPosts;
    this.onObjectsBatch = onObjectsBatch;
    this.onSignal = onSignal;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onEvent = onEvent;
    this.onProfileRequest = onProfileRequest;
    this.onIdentityProfileRequest = onIdentityProfileRequest;
    this.onIdentityProfileResponse = onIdentityProfileResponse;
    this.packetSigner = packetSigner;
    this.onObjectPacket = onObjectPacket;
    this.capabilities = capabilities;
    this.softwareVersion = softwareVersion;
    this.externalTransport = options.externalTransport === true;
    this.expectedRemotePublicKey = options.expectedRemotePublicKey;
    this.onPeerIntroductionsPacket = options.onPeerIntroductionsPacket;
    if (this.externalTransport) {
      this.localConnectionId = `libp2p-${nextConnectionId++}`;
      this.connectionCreatedAt = Date.now();
      this.peerConnection = createInertPeerConnection();
    } else {
      this.peerConnection = this.createConnection();
    }
  }

  public attachExternalDataChannel(remoteId: string, channel: PeerDataChannel) {
    if (!this.externalTransport) throw new Error('External data channels require external transport mode');
    if (this.destroyed) {
      channel.close();
      return;
    }
    if (!remoteId || remoteId === this.localId) throw new Error('Invalid remote peer ID');
    if (this.dataChannel && this.dataChannel !== channel) this.dataChannel.close();
    this.remoteId = remoteId;
    this.awaitingIncomingChannel = false;
    this.attachDataChannel(channel);
    channel.activate?.();
  }

  private createConnection() {
    this.localConnectionId = `connection-${nextConnectionId++}`;
    this.connectionCreatedAt = Date.now();
    this.connectionEstablishedAt = 0;
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.onEvent('<unknown>', `${this.connectionLabel()} RTCPeerConnection created iceServers=${ICE_SERVERS.map((server) => server.urls).join(',')}`);

    pc.onicecandidate = (event) => {
      const peerId = this.remoteId ?? '<unknown>';
      const negotiationId = this.activeNegotiationId ?? '<none>';
      if (event.candidate) {
        const candidateType = getCandidateType(event.candidate.candidate);
        this.onEvent(peerId, `${this.connectionLabel()} Local ICE candidate ready connectionId=${this.localConnectionId} negotiationId=${negotiationId} type=${candidateType} elapsed=${this.connectionElapsed()}`);
      } else {
        this.onEvent(peerId, `${this.connectionLabel()} Local ICE candidate gathering complete connectionId=${this.localConnectionId} negotiationId=${negotiationId} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${pc.connectionState} signaling=${pc.signalingState} elapsed=${this.connectionElapsed()}`);
      }
      if (event.candidate && this.remoteId) {
        this.onEvent(peerId, `${this.connectionLabel()} sending local ICE candidate via signalling connectionId=${this.localConnectionId} negotiationId=${negotiationId}`);
        this.queueLocalIceSignal({
          type: 'ice-candidate',
          from: this.localId,
          to: this.remoteId,
          payload: { negotiationId, candidate: event.candidate.toJSON() }
        });
      } else if (!event.candidate && this.remoteId) {
        this.onEvent(peerId, `${this.connectionLabel()} sending end-of-candidates marker via signalling connectionId=${this.localConnectionId} negotiationId=${negotiationId}`);
        this.queueLocalIceSignal({
          type: 'ice-candidate',
          from: this.localId,
          to: this.remoteId,
          payload: { negotiationId, candidate: null }
        });
      }
    };

    pc.onicecandidateerror = (event) => {
      const peerId = this.remoteId ?? '<unknown>';
      this.onEvent(peerId, `${this.connectionLabel()} ICE candidate error connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${pc.connectionState} signaling=${pc.signalingState} url=${event.url ?? '<unknown>'} code=${event.errorCode} text=${event.errorText || '<none>'} elapsed=${this.connectionElapsed()}`);
    };

    pc.oniceconnectionstatechange = () => {
      const peerId = this.remoteId ?? '<unknown>';
      this.onEvent(peerId, `${this.connectionLabel()} ICE connection state changed connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${pc.connectionState} signaling=${pc.signalingState} dataChannel=${this.dataChannel?.readyState ?? 'none'} ${describeSctp(pc)} elapsed=${this.connectionElapsed()}`);
      if (pc.iceConnectionState === 'checking' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed' || pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed') {
        void this.logCandidatePairs(pc, peerId, pc.iceConnectionState);
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      const peerId = this.remoteId ?? '<unknown>';
      this.onEvent(peerId, `${this.connectionLabel()} PeerConnection state changed connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${state} signaling=${pc.signalingState} dataChannel=${this.dataChannel?.readyState ?? 'none'} ${describeSctp(pc)} elapsed=${this.connectionElapsed()}`);
      if (state === 'connected') {
        if (!this.connectionEstablishedAt) this.connectionEstablishedAt = Date.now();
        void this.logCandidatePairs(pc, peerId, pc.iceConnectionState);
        this.onState(peerId, 'connected');
      } else if (state === 'connecting') {
        this.onState(peerId, 'connecting');
      } else if (state === 'disconnected' || state === 'failed' || state === 'closed') {
        this.onState(peerId, 'disconnected');
        if (state === 'failed' || state === 'closed') {
          // ICE rarely recovers from 'failed'; tear down so the next attempt builds a fresh RTCPeerConnection.
          this.stopPingLoop();
          this.helloSent = false;
          this.remoteCapabilities.clear();
          if (this.remoteId) {
            this.onClose(this.remoteId);
          }
        }
      }
    };

    pc.onsignalingstatechange = () => {
      const peerId = this.remoteId ?? '<unknown>';
      this.onEvent(peerId, `${this.connectionLabel()} Signaling state changed connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${pc.connectionState} signaling=${pc.signalingState} dataChannel=${this.dataChannel?.readyState ?? 'none'} ${describeSctp(pc)}`);
    };

    pc.onicegatheringstatechange = () => {
      const peerId = this.remoteId ?? '<unknown>';
      this.onEvent(peerId, `${this.connectionLabel()} ICE gathering state changed connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${pc.connectionState} signaling=${pc.signalingState} dataChannel=${this.dataChannel?.readyState ?? 'none'} ${describeSctp(pc)} elapsed=${this.connectionElapsed()}`);
    };

    pc.ondatachannel = (event) => {
      this.onEvent(this.remoteId ?? '<unknown>', `${this.connectionLabel()} ondatachannel connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} label=${event.channel.label} id=${event.channel.id ?? '<unknown>'} readyState=${event.channel.readyState} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${pc.connectionState} signaling=${pc.signalingState}`);
      if (this.isOfferer && this.dataChannel && this.dataChannel !== event.channel) {
        this.onEvent(this.remoteId ?? '<unknown>', `${this.connectionLabel()} ignoring duplicate data channel connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} label=${event.channel.label} id=${event.channel.id ?? '<unknown>'}`);
        event.channel.close();
        return;
      }
      if (this.dataChannel && this.dataChannel !== event.channel) {
        this.onEvent(this.remoteId ?? '<unknown>', `${this.connectionLabel()} replacing previous data channel with incoming channel connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} oldLabel=${this.dataChannel.label} oldId=${this.dataChannel.id ?? '<unknown>'} newLabel=${event.channel.label} newId=${event.channel.id ?? '<unknown>'}`);
        this.dataChannel.close();
      }
      this.awaitingIncomingChannel = false;
      this.attachDataChannel(event.channel);
    };

    return pc;
  }

  private async logCandidatePairs(pc: RTCPeerConnection, peerId: string, iceState: RTCIceConnectionState) {
    try {
      const stats = await pc.getStats();
      const pairs: CandidatePairStats[] = [];
      stats.forEach((report) => {
        if (report.type === 'candidate-pair') {
          pairs.push({ ...report, ...(report as CandidatePairStats) } as CandidatePairStats);
        }
      });
      if (pairs.length === 0) {
        this.onEvent(peerId, `${this.connectionLabel()} ICE stats snapshot state=${iceState} candidatePairs=0 connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${pc.connectionState} signaling=${pc.signalingState} dataChannel=${this.dataChannel?.readyState ?? 'none'} ${describeSctp(pc)} selectedPairUnavailable=true`);
        return;
      }
      this.onEvent(peerId, `${this.connectionLabel()} ICE stats snapshot state=${iceState} candidatePairs=${pairs.length} connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${pc.connectionState} signaling=${pc.signalingState} dataChannel=${this.dataChannel?.readyState ?? 'none'} ${describeSctp(pc)}`);
      for (const pair of pairs) {
        const selected = pair.selected === true || (pair.state === 'succeeded' && pair.nominated === true);
        const rtt = pair.currentRoundTripTime === undefined && pair.totalRoundTripTime === undefined
          ? ''
          : ` rtt=${pair.currentRoundTripTime === undefined ? '?' : `${pair.currentRoundTripTime}s`} totalRtt=${pair.totalRoundTripTime === undefined ? '?' : `${pair.totalRoundTripTime}s`}`;
        const requestCounts = ` requestsSent=${pair.requestsSent ?? '?'} requestsReceived=${pair.requestsReceived ?? '?'} responsesSent=${pair.responsesSent ?? '?'} responsesReceived=${pair.responsesReceived ?? '?'}`;
        const priority = ` priority=${pair.priority ?? '?'}`;
        this.onEvent(peerId, `${this.connectionLabel()} ICE stats state=${iceState} ${selected ? 'selected ' : ''}candidate pair id=${pair.id ?? '<unknown>'} state=${pair.state} nominated=${pair.nominated === true} selected=${selected}${priority}${rtt}${requestCounts}${formatPairError(pair)} connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} iceGathering=${pc.iceGatheringState} iceConnection=${pc.iceConnectionState} connection=${pc.connectionState} signaling=${pc.signalingState} dataChannel=${this.dataChannel?.readyState ?? 'none'} ${describeSctp(pc)}`);
      }
    } catch (error) {
      this.onEvent(peerId, `${this.connectionLabel()} ICE stats unavailable connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private attachDataChannel(channel: PeerDataChannel) {
    const peerId = this.remoteId ?? '<unknown>';
    this.onEvent(peerId, `${this.connectionLabel()} data channel attached label=${channel.label} id=${channel.id ?? '<unknown>'}`);
    this.clearIdentityProfileRequest(false);
    this.remoteCapabilities.clear();
    this.dataChannel = channel;
    let openHandled = false;
    const handleOpen = () => {
      if (openHandled) return;
      openHandled = true;
      if (this.dataChannel !== channel) {
        this.onEvent(peerId, `${this.connectionLabel()} ignoring stale data channel open label=${channel.label} id=${channel.id ?? '<unknown>'}`);
        channel.close();
        return;
      }
      this.onEvent(peerId, `${this.connectionLabel()} Data channel opened label=${channel.label} id=${channel.id ?? '<unknown>'}`);
      this.clearOfferRecoveryTimer();
      this.connectionEstablishedAt = Date.now();
      this.onState(peerId, 'connected');
      this.sendHello();
      void this.sendPacket('PROFILE_REQUEST', {});
      this.startPingLoop();
      this.onOpen(peerId);
    };
    this.dataChannel.onopen = handleOpen;
    // External transports may complete their authenticated preamble before
    // the application manager is attached. Treat an already-open channel as
    // opened so HELLO/PROFILE_REQUEST are not silently missed.
    if (channel.readyState === 'open') queueMicrotask(handleOpen);
    this.dataChannel.onclose = () => {
      if (this.dataChannel !== channel) {
        this.onEvent(peerId, `${this.connectionLabel()} ignoring stale data channel close label=${channel.label} id=${channel.id ?? '<unknown>'}`);
        return;
      }
      this.onEvent(peerId, `${this.connectionLabel()} Data channel closed label=${channel.label} id=${channel.id ?? '<unknown>'}`);
      this.stopPingLoop();
      this.remoteCapabilities.clear();
      this.clearIdentityProfileRequest(false);
      this.onState(peerId, 'disconnected');
      this.onClose(peerId);
    };
    this.dataChannel.onmessage = (event) => {
      if (this.dataChannel !== channel) return;
      const data = event.data;
      if (typeof data === 'string') {
        try {
          const parsed = JSON.parse(data);
          if (isMyceliumPacket(parsed)) {
            this.handleMyceliumPacket(parsed);
            return;
          }
          if (parsed?.type === 'chat' || parsed?.type === 'chat-ack') {
            return;
          }
          if (parsed?.type === 'metadata' && parsed.metadata) {
            this.onMetadata(peerId, parsed.metadata);
            return;
          }
        } catch {
          return;
        }
      }
    };
  }

  private handleMyceliumPacket(packet: any) {
    const peerId = this.remoteId ?? packet.sender ?? '<unknown>';
    switch (packet.type) {
      case 'OBJECT_STORE': {
        const object = packet.payload?.object;
        if (object && typeof object === 'object' && !Array.isArray(object)) {
          this.onObject(peerId, object as DistributedObject);
        }
        return;
      }
      case 'OBJECT_BATCH': {
        const objects = packet.payload?.objects;
        if (Array.isArray(objects)) {
          this.onObjectsBatch(peerId, objects as DistributedObject[], parseFeedPageMetadata(packet.payload?.page));
        }
        return;
      }
      case 'DM_DELIVERY_ACK': {
        this.onObjectPacket?.(peerId, packet as ObjectPacket);
        return;
      }
      case 'FIND':
      case 'FIND_RESPONSE': {
        this.onObjectPacket?.(peerId, packet as ObjectPacket);
        return;
      }
      case 'HELLO': {
        const nickname = typeof packet.payload?.nickname === 'string' ? packet.payload.nickname : peerId;
        const advertisedCapabilities = packet.payload?.capabilities;
        const capabilities = Array.isArray(advertisedCapabilities)
          ? advertisedCapabilities.filter((capability: unknown): capability is string => typeof capability === 'string')
          : [];
        this.remoteCapabilities.clear();
        capabilities.forEach((capability) => this.remoteCapabilities.add(capability));
        const supported = Array.isArray(advertisedCapabilities) ? capabilities.join(', ') : 'none';
        this.onEvent(peerId, `HELLO received from ${nickname} capabilities=[${supported}]`);
        return;
      }
      case 'PING': {
        void this.sendPacket('PONG', {
          pingId: packet.payload?.pingId ?? packet.id,
          sentAt: packet.payload?.sentAt ?? packet.timestamp
        });
        return;
      }
      case 'PONG': {
        this.onEvent(peerId, `${this.connectionLabel()} PONG received for ping ${String(packet.payload?.pingId ?? 'unknown')}`);
        return;
      }
      case 'MESSAGE': {
        return;
      }
      case 'PROFILE_REQUEST': {
        this.onProfileRequest(peerId);
        return;
      }
      case 'IDENTITY_PROFILE_REQUEST': {
        const requestId = parseRequestId(packet.payload?.requestId);
        if (requestId && requestId.length <= 128) this.onIdentityProfileRequest(peerId, requestId);
        return;
      }
      case 'IDENTITY_PROFILE_RESPONSE': {
        const requestId = parseRequestId(packet.payload?.requestId);
        if (!requestId || requestId !== this.pendingIdentityProfileRequestId) return;
        this.clearIdentityProfileRequest(true);
        this.onIdentityProfileResponse(peerId, requestId, packet.payload?.object ?? null);
        return;
      }
      case 'PROFILE_RESPONSE':
      case 'PROFILE_UPDATE': {
        const metadata = packet.payload?.profile ?? packet.payload?.metadata;
        if (metadata && typeof metadata === 'object') {
          this.onMetadata(peerId, metadata as PeerMetadata, packet as MyceliumPacket);
        }
        return;
      }
      case 'PEER_INTRODUCTIONS_REQUEST':
      case 'PEER_INTRODUCTIONS_RESPONSE': {
        this.onPeerIntroductionsPacket?.(peerId, packet as MyceliumPacket);
        return;
      }
      case 'POST_REQUEST': {
        this.onRequestPosts(
          peerId,
          typeof packet.payload?.since === 'string' ? packet.payload.since : null,
          normalizePostRequestLimit(packet.payload?.limit),
          parseFeedCursor(packet.payload?.after),
          parseRequestId(packet.payload?.requestId)
        );
        return;
      }
      case 'GOODBYE': {
        this.onEvent(peerId, 'GOODBYE received');
        return;
      }
      default: {
        this.onEvent(peerId, `Unknown packet type ${String(packet.type)}`);
      }
    }
  }

  private sendData(payload: unknown) {
    if (this.dataChannel?.readyState === 'open') {
      this.dataChannel.send(JSON.stringify(payload));
    }
  }

  public isDataChannelOpen() {
    return this.dataChannel?.readyState === 'open';
  }

  public supportsCapability(capability: string): boolean {
    return this.isDataChannelOpen() && this.remoteCapabilities.has(capability);
  }

  public getDataChannelState() {
    return this.dataChannel?.readyState ?? (this.externalTransport && !this.destroyed ? 'connecting' : 'missing');
  }

  public getConnectionId() {
    return this.localConnectionId;
  }

  public didInitiateConnection() {
    return this.isOfferer;
  }

  public getActiveNegotiationId() {
    return this.activeNegotiationId;
  }

  public isNegotiating() {
    if (this.externalTransport) {
      return !this.destroyed && (this.dataChannel === null || this.dataChannel.readyState === 'connecting');
    }
    return this.makingOffer
      || this.peerConnection.signalingState === 'have-local-offer'
      || this.peerConnection.signalingState === 'have-remote-offer'
      || this.peerConnection.connectionState === 'connecting'
      || this.peerConnection.iceConnectionState === 'checking'
      || this.awaitingIncomingChannel;
  }

  public needsReplacement() {
    if (this.externalTransport) {
      return this.destroyed || this.dataChannel?.readyState === 'closed';
    }
    return this.destroyed
      || this.peerConnection.connectionState === 'failed'
      || this.peerConnection.connectionState === 'closed'
      || this.peerConnection.iceConnectionState === 'failed'
      || this.peerConnection.iceConnectionState === 'closed';
  }

  public isUnused() {
    if (this.externalTransport) return false;
    return !this.destroyed
      && this.peerConnection.connectionState === 'new'
      && this.peerConnection.signalingState === 'stable'
      && this.dataChannel === null
      && this.activeNegotiationId === null;
  }

  private async sendPacket(
    type: Parameters<typeof buildPacket>[2],
    payload: Record<string, unknown>,
    requireOpenChannel = false,
    maxPacketBytes?: number,
    requireSignature = false
  ) {
    if (!this.remoteId) {
      if (requireOpenChannel) throw new Error('Peer is unavailable');
      return;
    }
    const packet = await buildPacket(this.localId, this.remoteId, type, payload, this.packetSigner);
    if (requireSignature && packet.signature === 'unsigned-v1') {
      throw new Error('Authentication profile packets must be signed');
    }
    if ((type === 'PEER_INTRODUCTIONS_REQUEST' || type === 'PEER_INTRODUCTIONS_RESPONSE')
      && packet.signature === 'unsigned-v1') {
      throw new Error('Peer-introduction packets must be signed');
    }
    const wire = JSON.stringify(packet);
    if (maxPacketBytes !== undefined && new TextEncoder().encode(wire).byteLength > maxPacketBytes) {
      throw new Error('Peer packet exceeds its transport size limit');
    }
    if (!requireOpenChannel) {
      this.sendData(packet);
      return;
    }
    const channel = this.dataChannel;
    if (!channel || channel.readyState !== 'open') throw new Error('Peer is unavailable');
    try {
      channel.send(wire);
    } catch {
      throw new Error('Peer packet send failed');
    }
  }

  public sendObjectPacket(packet: ObjectPacket) {
    const channel = this.dataChannel;
    if (!channel || channel.readyState !== 'open') {
      throw new Error('Object packet send failed');
    }
    try {
      channel.send(JSON.stringify(packet));
    } catch {
      throw new Error('Object packet send failed');
    }
  }

  private sendHello() {
    if (this.helloSent) return;
    this.helloSent = true;
    void this.sendPacket('HELLO', {
      nodeId: this.localId,
      nickname: this.localId.slice(0, 12),
      softwareVersion: this.softwareVersion,
      protocolVersion: 1,
      capabilities: this.capabilities
    });
  }

  private startPingLoop() {
    this.stopPingLoop();
    this.pingIntervalId = window.setInterval(() => {
      const pingId = createPacketId();
      this.onEvent(this.remoteId ?? '<unknown>', `${this.connectionLabel()} sending PING ${pingId}`);
      void this.sendPacket('PING', {
        pingId,
        sentAt: new Date().toISOString()
      });
    }, PING_INTERVAL_MS);
  }

  private stopPingLoop() {
    if (this.pingIntervalId !== null) {
      window.clearInterval(this.pingIntervalId);
      this.pingIntervalId = null;
    }
  }

  public sendObject(object: DistributedObject) {
    void this.sendPacket('OBJECT_STORE', { object });
  }

  public sendMetadata(metadata: PeerMetadata) {
    void this.sendPacket('PROFILE_UPDATE', { profile: metadata });
  }

  public async sendAuthenticationProfile(publicKey: string, sequence: number): Promise<void> {
    if (!this.externalTransport) {
      throw new Error('Authentication profiles require external transport mode');
    }
    if (typeof publicKey !== 'string' || !publicKey.trim()
      || !Number.isSafeInteger(sequence) || sequence < 1) {
      throw new Error('Invalid authentication profile');
    }
    if (!this.packetSigner) throw new Error('Authentication profiles require a packet signer');
    await this.sendPacket(
      'PROFILE_UPDATE',
      { profile: { publicKey, sequence } },
      true,
      undefined,
      true
    );
  }

  public getExpectedRemotePublicKey(): string | undefined {
    return this.expectedRemotePublicKey;
  }

  public sendPeerIntroductionsPacket(
    type: 'PEER_INTRODUCTIONS_REQUEST' | 'PEER_INTRODUCTIONS_RESPONSE',
    payload: Record<string, unknown>
  ): Promise<void> {
    if (!this.packetSigner) throw new Error('Peer-introduction packets require a packet signer');
    return this.sendPacket(type, payload, true, 32 * 1024);
  }

  public requestProfile() {
    if (!this.remoteId) return;
    void this.sendPacket('PROFILE_REQUEST', {});
  }

  public async requestIdentityProfile(requestId: string): Promise<boolean> {
    if (!requestId.trim() || requestId.length > 128) throw new Error('Invalid identity profile request ID');
    if (!this.isDataChannelOpen() || this.identityProfileRequestResolved || this.pendingIdentityProfileRequestId) return false;
    this.pendingIdentityProfileRequestId = requestId;
    this.identityProfileRequestTimer = globalThis.setTimeout(() => {
      if (this.pendingIdentityProfileRequestId !== requestId) return;
      this.clearIdentityProfileRequest(false);
      this.onEvent(this.remoteId ?? '<unknown>', 'Identity profile request timed out');
    }, 10_000);
    try {
      await this.sendPacket('IDENTITY_PROFILE_REQUEST', { requestId }, true);
      return true;
    } catch (error) {
      if (this.pendingIdentityProfileRequestId === requestId) this.clearIdentityProfileRequest(false);
      throw error;
    }
  }

  public async sendIdentityProfileResponse(requestId: string, object: unknown): Promise<void> {
    if (!requestId.trim() || requestId.length > 128) throw new Error('Invalid identity profile request ID');
    await this.sendPacket('IDENTITY_PROFILE_RESPONSE', { requestId, object }, true);
  }

  public allowIdentityProfileRequestRetry() {
    this.clearIdentityProfileRequest(false);
  }

  private clearIdentityProfileRequest(resolved: boolean) {
    if (this.identityProfileRequestTimer !== null) {
      globalThis.clearTimeout(this.identityProfileRequestTimer);
      this.identityProfileRequestTimer = null;
    }
    this.pendingIdentityProfileRequestId = null;
    this.identityProfileRequestResolved = resolved;
  }

  public sendRequestPosts(
    since: string | null = null,
    limit = 100,
    options: { after?: FeedCursor | null; requestId?: string } = {}
  ): Promise<void> {
    return this.sendPacket('POST_REQUEST', {
      since,
      limit,
      ...(options.after === undefined ? {} : { after: options.after }),
      ...(options.requestId === undefined ? {} : { requestId: options.requestId })
    }, options.requestId !== undefined);
  }

  public sendObjectsBatch(objects: DistributedObject[], page?: FeedPageMetadata) {
    void this.sendPacket('OBJECT_BATCH', { objects, ...(page ? { page } : {}) });
  }

  public async createOffer(remoteId: string, signallingSocket: WebSocket) {
    if (this.externalTransport) {
      this.remoteId = remoteId;
      this.onEvent(remoteId, 'libp2p peer session owns this connection; skipping WebRTC offer');
      return;
    }
    this.signallingSocket = signallingSocket;
    this.onEvent(remoteId, `${this.connectionLabel()} createOffer called state=${this.peerConnection.connectionState} signaling=${this.peerConnection.signalingState} channel=${this.dataChannel?.label ?? '<none>'}:${this.dataChannel?.id ?? '<none>'}`);
    this.onEvent(remoteId, `${this.connectionLabel()} offer/reconnect inspection replacing=${this.needsReplacement()} negotiating=${this.isNegotiating()} ice=${this.peerConnection.iceConnectionState}`);
    this.remoteId = remoteId;
    if (this.destroyed) {
      this.onEvent(remoteId, `${this.connectionLabel()} createOffer skipped: manager is destroyed`);
      return;
    }
    if (this.peerConnection.connectionState === 'connected') {
      this.onEvent(remoteId, `${this.connectionLabel()} createOffer skipped: connectionState=connected and renegotiation is not required`);
      return;
    }
    if (this.dataChannel?.readyState === 'open') {
      this.onEvent(remoteId, `${this.connectionLabel()} createOffer skipped: primary data channel already exists`);
      return;
    }
    if (this.dataChannel && this.peerConnection.signalingState === 'stable') {
      this.onEvent(remoteId, `${this.connectionLabel()} discarding stale data channel state=${this.dataChannel.readyState} before recovery`);
      this.dataChannel.close();
      this.dataChannel = null;
    }
    if (this.makingOffer) {
      this.onEvent(remoteId, `${this.connectionLabel()} createOffer skipped: makingOffer=true`);
      return;
    }
      if (this.awaitingIncomingChannel) {
        this.onEvent(remoteId, `${this.connectionLabel()} createOffer skipped: waiting for the answerer's incoming data channel`);
        return;
      } else if (this.peerConnection.signalingState === 'have-local-offer') {
      this.onEvent(remoteId, `${this.connectionLabel()} createOffer skipped: signalingState=have-local-offer; an answer is outstanding`);
      return;
    }
    if (this.peerConnection.connectionState === 'connecting') {
      this.onEvent(remoteId, `${this.connectionLabel()} createOffer skipped: connectionState=connecting`);
      return;
    }
    if (this.peerConnection.signalingState !== 'stable') {
      this.onEvent(remoteId, `${this.connectionLabel()} createOffer skipped: signalingState=${this.peerConnection.signalingState}`);
      return;
    }
    this.isOfferer = true;
    this.activeNegotiationId = createPacketId();
    this.polite = shouldYieldToRemoteOffer(this.localId, remoteId);
    this.makingOffer = true;
    try {
      this.onState(remoteId, 'signalling');
      this.onEvent(remoteId, `Creating offer for ${remoteId}`);
      this.onEvent(remoteId, `${this.connectionLabel()} createDataChannel label=chat`);
      const channel = this.peerConnection.createDataChannel('chat');
      this.attachDataChannel(channel);

      const offer = await this.peerConnection.createOffer();
      this.localDescriptionSignalPending = true;
      try {
        await this.peerConnection.setLocalDescription(offer);
        this.startOfferRecoveryTimer(remoteId);
        this.onEvent(remoteId, `Sending offer to ${remoteId}`);
        await this.sendSignal(signallingSocket, {
          type: 'offer',
          from: this.localId,
          to: remoteId,
          payload: { ...offer, negotiationId: this.activeNegotiationId }
        });
        await this.flushPendingLocalIceSignals(signallingSocket);
      } finally {
        this.localDescriptionSignalPending = false;
        this.pendingLocalIceSignals = [];
      }
    } finally {
      this.makingOffer = false;
    }
  }

  private async addIceCandidate(candidate: RTCIceCandidateInit | null, negotiationId: string) {
    const peerId = this.remoteId ?? '<unknown>';
    this.onEvent(peerId, `${this.connectionLabel()} Remote ICE candidate received connectionId=${this.localConnectionId} negotiationId=${negotiationId} activeNegotiationId=${this.activeNegotiationId ?? '<none>'} remoteDescriptionPresent=${Boolean(this.peerConnection.remoteDescription)} iceGathering=${this.peerConnection.iceGatheringState} iceConnection=${this.peerConnection.iceConnectionState} connection=${this.peerConnection.connectionState} signaling=${this.peerConnection.signalingState}`);
    if (this.peerConnection.remoteDescription) {
      try {
        await this.peerConnection.addIceCandidate(candidate);
        this.onEvent(peerId, `${this.connectionLabel()} ICE addIceCandidate succeeded connectionId=${this.localConnectionId} negotiationId=${negotiationId} activeNegotiationId=${this.activeNegotiationId ?? '<none>'} queued=false`);
      } catch (error) {
        this.onEvent(peerId, `${this.connectionLabel()} ICE addIceCandidate failed connectionId=${this.localConnectionId} negotiationId=${negotiationId} activeNegotiationId=${this.activeNegotiationId ?? '<none>'} queued=false error=${formatError(error)}`);
        throw error;
      }
    } else {
      this.pendingIceCandidates.push({ negotiationId, candidate });
      this.onEvent(peerId, `${this.connectionLabel()} ICE addIceCandidate queued connectionId=${this.localConnectionId} negotiationId=${negotiationId} activeNegotiationId=${this.activeNegotiationId ?? '<none>'} queued=true reason=remote-description-pending pendingCount=${this.pendingIceCandidates.length}`);
    }
  }

  private async flushPendingIceCandidates() {
    const pending = this.pendingIceCandidates.filter((entry) => entry.negotiationId === this.activeNegotiationId);
    this.onEvent(this.remoteId ?? '<unknown>', `${this.connectionLabel()} flushing pending ICE candidates connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} matched=${pending.length} totalQueued=${this.pendingIceCandidates.length} remoteDescriptionPresent=${Boolean(this.peerConnection.remoteDescription)} signaling=${this.peerConnection.signalingState}`);
    this.pendingIceCandidates = [];
    for (const entry of pending) {
      const candidate = entry.candidate;
      const peerId = this.remoteId ?? '<unknown>';
      try {
        await this.peerConnection.addIceCandidate(candidate);
        this.onEvent(peerId, `${this.connectionLabel()} ICE addIceCandidate succeeded connectionId=${this.localConnectionId} negotiationId=${entry.negotiationId} activeNegotiationId=${this.activeNegotiationId ?? '<none>'} queued=true`);
      } catch (error) {
        this.onEvent(peerId, `${this.connectionLabel()} ICE addIceCandidate failed connectionId=${this.localConnectionId} negotiationId=${entry.negotiationId} activeNegotiationId=${this.activeNegotiationId ?? '<none>'} queued=true error=${formatError(error)}`);
        throw error;
      }
    }
  }

  public handleSignal(message: PeerSignalMessage, signallingSocket: WebSocket) {
    if (this.externalTransport) return Promise.resolve();
    this.signallingSocket = signallingSocket;
    const queued = this.signalProcessing.then(() => this.processSignal(message, signallingSocket));
    this.signalProcessing = queued.catch(() => undefined);
    return queued;
  }

  private async processSignal(message: PeerSignalMessage, signallingSocket: WebSocket) {
    if (message.to !== this.localId) return;
    if (this.destroyed) {
      this.onEvent(message.from, `${this.connectionLabel()} ignored signal: manager is destroyed`);
      return;
    }

    this.remoteId = message.from;
    this.polite = shouldYieldToRemoteOffer(this.localId, message.from);
    const receivedNegotiationId = typeof message.payload?.negotiationId === 'string' ? message.payload.negotiationId : null;
    this.onEvent(message.from, `${this.connectionLabel()} signalling received type=${message.type} localConnectionId=${this.localConnectionId} negotiationId=${receivedNegotiationId ?? '<missing>'} activeNegotiationId=${this.activeNegotiationId ?? '<none>'} signaling=${this.peerConnection.signalingState} ice=${this.peerConnection.iceConnectionState} connection=${this.peerConnection.connectionState}`);
    if (!receivedNegotiationId) {
      this.onEvent(message.from, `${this.connectionLabel()} signalling ignored: missing negotiationId type=${message.type}`);
      return;
    }
    // Only transition to 'signalling' when not already connected; ICE candidates arrive continuously
    if (this.peerConnection.connectionState !== 'connected') {
      this.onState(message.from, 'signalling');
    }

    if (message.type === 'offer') {
      if (this.isDataChannelOpen() || this.peerConnection.connectionState === 'connected') {
        this.onEvent(message.from, `${this.connectionLabel()} ignored offer for an already connected peer negotiationId=${receivedNegotiationId} active=${this.activeNegotiationId ?? '<none>'}`);
        return;
      }
      const offerCollision = this.makingOffer || this.peerConnection.signalingState !== 'stable';
      if (!offerCollision
        && this.activeNegotiationId !== null
        && (!this.isOfferer || this.dataChannel !== null)) {
        this.onEvent(message.from, `${this.connectionLabel()} ignored competing offer while negotiation is active negotiationId=${receivedNegotiationId} active=${this.activeNegotiationId}`);
        return;
      }
      if (offerCollision) {
        if (!this.polite) {
          this.onEvent(message.from, `${this.connectionLabel()} glare collision: impolite peer ignored offer negotiationId=${receivedNegotiationId} active=${this.activeNegotiationId ?? '<none>'}`);
          return;
        }
        // Polite peer yields: roll back our own in-flight offer so we can accept theirs instead.
        this.onEvent(message.from, `${this.connectionLabel()} glare collision: polite peer rolling back local negotiationId=${this.activeNegotiationId ?? '<none>'} to accept remote negotiationId=${receivedNegotiationId}`);
        await this.peerConnection.setLocalDescription({ type: 'rollback' });
        if (this.dataChannel) {
          this.onEvent(message.from, `${this.connectionLabel()} closing locally-created channel after yielding offer collision`);
          const abandonedChannel = this.dataChannel;
          this.dataChannel = null;
          abandonedChannel.close();
        }
      }

      this.onEvent(message.from, `Received offer from ${message.from} connectionId=${this.localConnectionId} negotiationId=${receivedNegotiationId}`);
      this.activeNegotiationId = receivedNegotiationId;
      this.isOfferer = false;
      this.awaitingIncomingChannel = true;
      await this.peerConnection.setRemoteDescription(stripNegotiationId(message.payload) as unknown as RTCSessionDescriptionInit);
      await this.flushPendingIceCandidates();

      const answer = await this.peerConnection.createAnswer();
      this.localDescriptionSignalPending = true;
      try {
        await this.peerConnection.setLocalDescription(answer);
        this.onEvent(message.from, `Sending answer to ${message.from} connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'}`);
        await this.sendSignal(signallingSocket, {
          type: 'answer',
          from: this.localId,
          to: message.from,
          payload: { ...answer, negotiationId: this.activeNegotiationId }
        });
        await this.flushPendingLocalIceSignals(signallingSocket);
      } finally {
        this.localDescriptionSignalPending = false;
        this.pendingLocalIceSignals = [];
      }
    } else if (message.type === 'answer') {
      if (receivedNegotiationId !== this.activeNegotiationId) {
        this.onEvent(message.from, `${this.connectionLabel()} signalling ignored stale answer negotiationId=${receivedNegotiationId} active=${this.activeNegotiationId ?? '<none>'}`);
        return;
      }
      if (this.peerConnection.signalingState !== 'have-local-offer') {
        this.onEvent(message.from, `${this.connectionLabel()} ignoring stale answer in signalingState=${this.peerConnection.signalingState}`);
        return;
      }
      this.onEvent(message.from, `Received answer from ${message.from} connectionId=${this.localConnectionId} negotiationId=${receivedNegotiationId}`);
      try {
        await this.peerConnection.setRemoteDescription(stripNegotiationId(message.payload) as unknown as RTCSessionDescriptionInit);
        await this.flushPendingIceCandidates();
        this.clearOfferRecoveryTimer();
      } catch (error) {
        this.onEvent(message.from, `${this.connectionLabel()} failed to apply answer: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (message.type === 'ice-candidate') {
      if (receivedNegotiationId !== this.activeNegotiationId) {
        this.onEvent(message.from, `${this.connectionLabel()} signalling ignored stale ICE negotiationId=${receivedNegotiationId} active=${this.activeNegotiationId ?? '<none>'}`);
        return;
      }
      const candidate = message.payload?.candidate === null ? null : message.payload?.candidate as RTCIceCandidateInit;
      this.onEvent(message.from, `${this.connectionLabel()} Received ICE candidate from ${message.from} connectionId=${this.localConnectionId} negotiationId=${receivedNegotiationId} activeNegotiationId=${this.activeNegotiationId ?? '<none>'} remoteDescriptionPresent=${Boolean(this.peerConnection.remoteDescription)} signaling=${this.peerConnection.signalingState}`);
      await this.addIceCandidate(candidate, receivedNegotiationId);
    }
  }

  private sendSignal(socket: WebSocket, message: PeerSignalMessage): Promise<void> {
    return Promise.resolve().then(() => this.onSignal(message, socket));
  }

  private queueLocalIceSignal(message: PeerSignalMessage) {
    if (this.destroyed) return;
    if (this.localDescriptionSignalPending) {
      this.pendingLocalIceSignals.push(message);
      return;
    }
    const socket = this.signallingSocket;
    if (!socket) {
      this.handleLocalIceSignalFailure(new Error('Signalling socket is unavailable'));
      return;
    }
    void this.sendSignal(socket, message).catch((error: unknown) => this.handleLocalIceSignalFailure(error));
  }

  private async flushPendingLocalIceSignals(socket: WebSocket) {
    const pending = this.pendingLocalIceSignals.splice(0);
    for (const message of pending) await this.sendSignal(socket, message);
  }

  private handleLocalIceSignalFailure(error: unknown) {
    const peerId = this.remoteId;
    if (!peerId) return;
    this.onEvent(peerId, `${this.connectionLabel()} failed to send ICE signalling message: ${formatError(error)}`);
    this.onClose(peerId);
  }

  public closeConnection() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearIdentityProfileRequest(false);
    this.onEvent(this.remoteId ?? '<unknown>', `${this.connectionLabel()} closeConnection called connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} iceGathering=${this.peerConnection.iceGatheringState} iceConnection=${this.peerConnection.iceConnectionState} connection=${this.peerConnection.connectionState} signaling=${this.peerConnection.signalingState} dataChannel=${this.dataChannel?.readyState ?? 'none'} ${describeSctp(this.peerConnection)}`);
    const channel = this.dataChannel;
    this.dataChannel = null;
    if (channel && channel.readyState !== 'closed') {
      this.onEvent(this.remoteId ?? '<unknown>', `${this.connectionLabel()} closing data channel in closeConnection connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} label=${channel.label} id=${channel.id ?? '<unknown>'}`);
      channel.close();
    }
    if (this.peerConnection && this.peerConnection.connectionState !== 'closed') {
      this.onEvent(this.remoteId ?? '<unknown>', `${this.connectionLabel()} closing peer connection in closeConnection connectionId=${this.localConnectionId} negotiationId=${this.activeNegotiationId ?? '<none>'} state=${this.peerConnection.connectionState}`);
      this.peerConnection.close();
    }
    this.stopPingLoop();
    this.clearOfferRecoveryTimer();
    this.pendingIceCandidates = [];
    this.pendingLocalIceSignals = [];
    this.localDescriptionSignalPending = false;
    this.activeNegotiationId = null;
    this.remoteCapabilities.clear();
  }

  private startOfferRecoveryTimer(peerId: string) {
    this.clearOfferRecoveryTimer();
    this.offerRecoveryTimerId = globalThis.setTimeout(() => {
      this.offerRecoveryTimerId = null;
      if (this.destroyed || this.dataChannel?.readyState === 'open' || this.peerConnection.signalingState !== 'have-local-offer') return;
      this.onEvent(peerId, `${this.connectionLabel()} abandoning stale local offer and connecting data channel after ${OFFER_RECOVERY_TIMEOUT_MS}ms`);
      void this.peerConnection.setLocalDescription({ type: 'rollback' }).then(() => {
        if (this.dataChannel) {
          this.dataChannel.close();
          this.dataChannel = null;
        }
      }).catch((error) => {
        this.onEvent(peerId, `${this.connectionLabel()} failed to roll back stale local offer: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, OFFER_RECOVERY_TIMEOUT_MS);
  }

  private clearOfferRecoveryTimer() {
    if (this.offerRecoveryTimerId !== null) {
      globalThis.clearTimeout(this.offerRecoveryTimerId);
      this.offerRecoveryTimerId = null;
    }
  }

  private connectionLabel() {
    return `${this.managerId}/${this.localConnectionId}`;
  }

  private connectionElapsed() {
    const start = this.connectionEstablishedAt || this.connectionCreatedAt;
    return `${Date.now() - start}ms`;
  }
}

type CandidatePairStats = {
  id?: string;
  localCandidateId: string;
  remoteCandidateId: string;
  state: string;
  priority?: number;
  protocol?: string;
  nominated?: boolean;
  selected?: boolean;
  currentRoundTripTime?: number;
  totalRoundTripTime?: number;
  requestsSent?: number;
  requestsReceived?: number;
  responsesSent?: number;
  responsesReceived?: number;
  bytesSent?: number;
  bytesReceived?: number;
  lastPacketSentTimestamp?: number;
  lastPacketReceivedTimestamp?: number;
  error?: string;
  errorCode?: number;
};

function getCandidateType(candidate: string) {
  return parseCandidate(candidate).type;
}

function parseCandidate(candidate: string) {
  const parts = candidate.trim().split(/\s+/);
  const typeIndex = parts.indexOf('typ');
  return {
    type: typeIndex >= 0 ? parts[typeIndex + 1] ?? 'unknown' : 'unknown'
  };
}

function describeSctp(pc: RTCPeerConnection) {
  const sctp = (pc as RTCPeerConnection & { sctp?: { state?: string; transport?: unknown } }).sctp;
  if (!sctp) return 'sctp=absent';
  return `sctp=state=${sctp.state ?? 'unknown'} transport=${sctp.transport ? 'present' : 'absent'}`;
}

function formatPairError(pair: CandidatePairStats) {
  if (pair.error === undefined && pair.errorCode === undefined) return '';
  return ` error=${pair.error ?? 'unknown'}${pair.errorCode === undefined ? '' : `(${pair.errorCode})`}`;
}

function formatError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function stripNegotiationId(payload: Record<string, unknown>): Record<string, unknown> {
  const { negotiationId: _negotiationId, ...description } = payload;
  return description;
}
