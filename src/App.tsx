import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { deriveFingerprint, publicKeysMatchByteForByte, sha256, signString } from './crypto/identity';
import { decryptJsonPayload, encryptJsonPayload, type VaultBlob } from './crypto/key-vault';
import {
  createPeerSignalEnvelope,
  openPeerSignalEnvelope,
  PeerSignalReplayGuard,
  type PeerSignalIdentity
} from './crypto/peer-signalling';
import {
  connectToSignalling,
  isEncryptedPeerSignalMessage,
  OrderedSignalQueue,
  requestOnlinePeerList,
  resolveOnlinePeerList,
  resolveSignalServerUrl,
  SignalMessage,
  type EncryptedPeerSignalMessage,
  type PeerSignalMessage
} from './p2p/signalling';
import { configureIceServers, PeerConnectionManager } from './p2p/webrtc';
import { closeAndRemovePeerManager } from './p2p/peer-manager-registry';
import {
  getAuthenticatedConnectedAuthors as collectAuthenticatedConnectedAuthors,
  recordAuthenticatedPeerAuthor,
  removeAuthenticatedPeerAuthor,
  type AuthenticatedPeerAuthorMap
} from './p2p/authenticated-peer-authors';
import {
  DEFAULT_PREFERRED_CONNECTION_TARGET,
  PeerConnectionCapacity,
  PeerRecoveryCoordinator
} from './p2p/peer-recovery';
import {
  getBrowserLibp2pStartupRetryDelay,
  shouldRetryBrowserLibp2pStartup
} from './p2p/libp2p-startup-retry';
import { BootstrapCoordinator } from './p2p/bootstrap-coordinator';
import {
  createPeerIntroductionsRequestPayload,
  isInitialContactIntroductionPeer,
  PEER_INTRODUCTIONS_MESSAGE_TTL_MS,
  PEER_INTRODUCTIONS_SCHEMA_VERSION,
  PeerIntroductionsGuard,
  selectShareableBootstrapIntroductions,
  selectShareablePeerIntroductions,
  type PeerIntroductionsAuth
} from './p2p/peer-introductions';
import { PeerConnectionObjectTransport } from './p2p/object-transport';
import {
  canExchangePeerProfileData as canExchangePeerProfileDataForSession,
  canExchangePublicIdentityProfile as canExchangePublicIdentityProfileForSession,
  getPeerProfileSendMode,
  isUnlistedExternalPeerSession
} from './p2p/peer-profile-privacy';
import {
  connectionObservationId,
  exportLocalObservations,
  newConnectionAttemptObservationId,
  recordConnectionClosed,
  recordConnectionFailure,
  recordConnectionOpened,
  recordFindForwarding,
  recordValidatedObjectSupply,
  loadObjectSupplyObservations,
  type ObjectSupplyObservation,
  type PeerIdentityEvidence
} from './p2p/local-observations';
import { wrapFindTransport } from './object-layer/find-transport-adapter';
import { selectP2PDiscoverySample } from './object-layer/recommendations';
import { collectFindResults } from './object-layer/find-client';
import { createDmEvents } from './object-layer/dm-events';
import { buildDmDeliveryAckPacket, verifyDmDeliveryAck } from './object-layer/dm-delivery-ack';
import { createInboxService } from './object-layer/inbox-service';
import { createDmService } from './object-layer/dm-service';
import { createOutboxService } from './object-layer/outbox-service';
import { createFeedRequestAdapter, type ProcessedFeedBatchHandler } from './object-layer/feed-request-adapter';
import { contactWithIdentityProfile, dedupeContactsByFingerprint } from './contact-utils';
import { DmUnreadProvider } from './hooks/useDmUnread';
import { useReplyUnreadController } from './hooks/useReplyUnread';
import { listConversations, loadConversation, previewConversation, type ConversationSummary } from './object-layer/conversations';
import { addEncryptionKeyBinding, createEncryptionKeyBinding, getContactEncryptionKey, verifyEncryptionKeyBinding } from './crypto/dm-crypto';
import { appendBoundedLog, redactNetworkAddresses } from './diagnostics';
import { filterTombstonedObjects, getFindQueryCriteria, prepareFindQueryPage } from './object-layer/transport';
import { acceptPeerMetadata, ensureIdentityEncryptionKeyPair, loadCurrentIdentityBackupFields, loadIdentity, nextLocalMetadataSequence, parseIdentityMetadataSequence, saveIdentity, deleteIdentity, loadContacts, saveContact, deleteContact, clearContactWebPushCapabilityIfMatches, saveDiscoveryInteraction, loadDiscoveryInteractions, clearAllLocalData, loadProfile, loadInboxCursor, saveInboxCursor, loadInboxBackfillState, saveInboxBackfillState, loadFeedCursor, saveFeedCursor } from './storage/idb';
import { fetchDiscovery, handleDiscoveryResult, publishObject, validateDiscoveryObjects } from './services/discovery';
import { fetchBootstrapSources } from './services/bootstrap-sources';
import { loadCachedTransportBindings } from './services/transport-binding-discovery';
import { PINNED_BOOTSTRAP_ROOT_PUBLIC_KEY_BASE64_SPKI } from './services/bootstrap-release-trust';
import { MAX_MANUAL_BINDING_BYTES } from './services/manual-bootstrap-binding-constants';
import { AppHeader } from './components/AppHeader';
import { WelcomeWizard } from './components/WelcomeWizard';
import { HelpCenter } from './components/HelpCenter';
import { GuidedTour } from './components/GuidedTour';
import { PopularPostsOnboarding } from './components/PopularPostsOnboarding';
import { FirstPostOnboarding } from './components/FirstPostOnboarding';
import { TabBar } from './components/TabBar';
import { HomePage } from './pages/HomePage';
import { ConversationPage } from './pages/ConversationPage';
import { DiscoverPage } from './pages/DiscoverPage';
import { MessagesPage } from './pages/MessagesPage';
import { ProfilePage } from './pages/ProfilePage';
import { RelationshipsPage } from './pages/RelationshipsPage';
import type { RelationshipTab } from './pages/RelationshipsPage';
import { DmChatPage } from './pages/DmChatPage';
import { SettingsPage } from './pages/SettingsPage';
import { LandingPage } from './pages/LandingPage';
import { BlockedPeerList } from './components/BlockedPeerList';
import { ProfilePictureEditor } from './components/ProfilePictureEditor';
import { HiddenPostList } from './components/HiddenPostList';
import { CollapsibleSection } from './components/CollapsibleSection';
import { ExternalImageLimitContext } from './components/MarkdownContent';
import { canonicalize, createPacketId, isPeerFingerprint, type MyceliumPacket, type PacketSigner } from './p2p/protocol';
import { dispatchAuthenticatedProfileMetadata } from './p2p/profile-auth';
import {
  isDiscoveryDisabledByQuery,
  resolveInitialServerUseMode,
  saveServerUseMode,
  type ServerUseMode
} from './p2p/server-use-mode';
import {
  createSequencedPeerMetadata,
  describePeerMetadataPreparationFailure,
  mergeAcceptedPeerMetadataContact,
  recordAcceptedPeerMetadataSequence
} from './p2p/peer-metadata';
import { webPushManager } from './services/web-push';
import { dispatchWebPushObject } from './services/web-push-dispatch';
import { completePostDirectSharingAndDispatchFollowers } from './services/post-web-push';
import { dispatchLocalReplyToParent } from './services/post-reply-web-push';
import {
  classifyNewlyAcceptedObjectNotification,
  createPushWakeOutboxFlusher,
  DEFAULT_WEB_PUSH_NOTIFICATION_PREFERENCES,
  DISABLED_WEB_PUSH_NOTIFICATION_PREFERENCES,
  parseWebPushNotificationPreferences,
  showWebPushNotificationOnce,
  updateWebPushNotificationPreference,
  WEB_PUSH_NOTIFICATION_PREFERENCES_STORAGE_KEY,
  type WebPushNotificationCategory
} from './services/web-push-notifications';
import {
  envelopeObjectId,
  parseIncomingWebPushEnvelope,
  WEB_PUSH_STAGED_MESSAGE_TYPE,
  WEB_PUSH_STAGING_MAX_ENTRIES
} from './services/web-push-inbox';
import { acceptDeleteRequest, applyFindQueryLimit, buildFindPacket, buildFindResponseObjectsPacket, buildFindResponsePacket, buildForwardedFindPacket, buildLocalQueryCriteria, buildObjectBatchPacket, buildObjectStorePacket, buildTimeRangeFindPacket, createDeleteRequest, createLocalPostView, createObjectIdentity, createPostObjectPayload, createReplyObjectPayload, createSignedIdentityObject, createSignedObject, createSignedRecommendationObject, DELETE_REQUEST_OBJECT_TYPE, ensurePostChainCached, expandObjectsWithPostChains, filterDeletedPostViews, findLatestIdentityObjectsByConnectionQuery, findObjectsByFindQueryPage, findObject, findObjects, FindAggregation, forwardFindRequestToChild, getFindObjectIds, getLatestIdentityObject, getLatestIdentityObjects, hydratePostViews, IDENTITY_OBJECT_TYPE, IndexedDbLocalPostMetadataStore, IndexedDbObjectStore, IndexedDbOutboxStore, IndexedDbRecommendationSequenceStore, isDeleteRequest, isDeletionAwareObjectStore, loadPostAncestry, localPostMetadata, mergeLocalPostViews, postReplyTo, queryFeedPage, RecommendationIndex, receiveAndReplicate, receiveBatchAndReplicate, receiveObjectPacket, replicateObject, respondToFindPacket, selectFindPeers, selectFollowedPosts, selectRecommendationCandidates, sendFindPacketToConnectedPeer, sendObjectBatches, sendObjectToPeers, sendReplyToAuthor, shouldRetainFindRequestRoute, storeDiscoveredIdentityProfiles, storeRequestedIdentityProfile, syncFeedFromPeer, upsertLocalPostView, validateFindResponseObjects, validateIdentityObject, validateObject, type DeletionAwareObjectStore, type DeletionTombstone, type DistributedObject, type FeedCursor, type FeedPageMetadata, type FindResponsePacket, type IdentityObject, type LocalPostMetadataStore, type LocalPostView, type ObjectPacket, type ObjectStore, type ObjectTransport, type PostAncestryResult, type PostChainResult, type PostMention, type PostObject, type PostParentResolver, type RecommendationSummary } from './object-layer';
import { fingerprintToHumanName } from './utils/fingerprintNames';
import { isIdentityProfilePicture, profilePictureDataUrl, type IdentityProfilePicture } from './utils/profile-picture';
import { completeWelcomeOnboarding, prepareWelcomeOnboarding } from './utils/welcome-onboarding';
import { createLocalIdentityRecord, loadOrCreateLocalIdentity } from './identity-lifecycle';
import { parsePeerId } from './utils/peerId';
import { parseAddPeerInvitePath } from './utils/addPeerInvite';
import { buildLocalDirectReplyCounts } from './utils/localReplyCounts';
import { composeHomeFeed, countRecentFollowedPosts, diversifyHomeFeedPosts, selectHomeFeedBaselinePosts } from './utils/homeFeed';
import { combinePeerPopularityScores, estimateLocalPeerPopularity } from './p2p/peer-popularity';
import { mentionsPresentInText } from './utils/postMentions';
import { MAX_POST_CONTENT_LENGTH } from './object-layer/post-state';
import { isObjectExpired } from './object-layer/envelope';
import {
  checkExternalImageSizes,
  DEFAULT_EXTERNAL_IMAGE_LIMIT_MB,
  EXTERNAL_IMAGE_LIMIT_STORAGE_KEY,
  MAX_EXTERNAL_IMAGE_LIMIT_MB,
  parseExternalImageLimitMb
} from './markdown/external-content';
import {
  BYTES_PER_MB,
  DEFAULT_OBJECT_STORAGE_BYTES,
  MIN_OBJECT_STORAGE_BYTES,
  OBJECT_STORAGE_LIMIT_STORAGE_KEY,
  parseObjectStorageLimitMb
} from './object-layer/storage-gc';
import {
  DEFAULT_HOME_FEED_TARGET_PER_HOUR,
  HomeFeedInjectionScheduler,
  homeFeedInjectionStorageKey,
  parseHomeFeedInjectionState
} from './utils/homeFeedInjection';
import { fetchPeerPool, fetchPopularPeers, handlePeerDiscoveryResult, type PopularPeer, type PopularPeerWithIdentityProfile } from './services/peer-discovery';
import { FALLBACK_ICE_SERVERS, fetchMeteredIceServers } from './services/metered-turn';
import type { ConnectionState, Contact, PeerMetadata } from './types';
import type { InvalidateWebPushCapability } from './services/web-push-capability-invalidation';

interface IdentityRecord {
  key: string;
  publicKey: string;
  privateKey: string;
  id: string;
  encryptionPublicKey: string;
  encryptionPrivateKey: string;
}

interface ConversationAncestryState {
  postId: string;
  loading: boolean;
  result?: PostAncestryResult;
  error?: true;
}

export type LogCategory = 'pingPong' | 'discovery' | 'postRequests' | 'objectStorage' | 'ice' | 'general';
export interface LogEntry {
  text: string;
  category: LogCategory;
}

function classifyLogEntry(entry: string): LogCategory {
  if (/\b(PING|PONG|ping loop|keep.?alive)\b/i.test(entry)) return 'pingPong';
  if (/\bDISCOVERY\b|discovery/i.test(entry)) return 'discovery';
  if (/\bICE\b|candidate pair|candidate-pair/i.test(entry)) return 'ice';
  if (/\b(OBJECT|FIND|generic object)\b|PHASE ?[67]/i.test(entry)) return 'objectStorage';
  if (/\b(post|posts|feed|recommendation|home updates)\b/i.test(entry)) return 'postRequests';
  return 'general';
}

function loadObjectStorageLimitMb(): number {
  try {
    return parseObjectStorageLimitMb(localStorage.getItem(OBJECT_STORAGE_LIMIT_STORAGE_KEY));
  } catch {
    return DEFAULT_OBJECT_STORAGE_BYTES / BYTES_PER_MB;
  }
}

function loadExternalImageLimitMb(): number {
  try {
    return parseExternalImageLimitMb(localStorage.getItem(EXTERNAL_IMAGE_LIMIT_STORAGE_KEY));
  } catch {
    return DEFAULT_EXTERNAL_IMAGE_LIMIT_MB;
  }
}

type PageKey = 'home' | 'messages' | 'relationships' | 'discover' | 'profile' | 'myProfile' | 'chat' | 'settings';

interface AppNavigationState {
  page: PageKey;
  conversationPostId: string | null;
  focusedReplyId: string | null;
  profileContactId: string | null;
  relationshipOwnerId: string | null;
  relationshipTab: RelationshipTab;
  chatContactId: string | null;
  scrollTop: number;
  conversationReturnScrollTop: number | null;
}

const APP_NAVIGATION_STATE_KEY = 'myceliumNavigation';
const PUBLISH_TO_DISCOVERY_STORAGE_KEY = 'myceliumPublishToDiscovery';
const PUSH_OUTBOX_FLUSH_COOLDOWN_MS = 30_000;
const MAX_DEFERRED_DM_NOTIFICATION_IDS = 128;
const PAGE_KEYS: PageKey[] = ['home', 'messages', 'relationships', 'discover', 'profile', 'myProfile', 'chat', 'settings'];

function readAppNavigationState(state: unknown): AppNavigationState {
  const historyState = state && typeof state === 'object' ? state as Record<string, unknown> : {};
  const navigation = historyState[APP_NAVIGATION_STATE_KEY];
  const appState = navigation && typeof navigation === 'object' ? navigation as Record<string, unknown> : {};
  const page = appState.page === 'people'
    ? 'messages'
    : PAGE_KEYS.includes(appState.page as PageKey) ? appState.page as PageKey : 'home';
  const legacyConversationId = historyState.myceliumConversationPostId;
  const conversationPostId = typeof appState.conversationPostId === 'string'
    ? appState.conversationPostId
    : typeof legacyConversationId === 'string' ? legacyConversationId : null;
  const legacyFocusedReplyId = historyState.myceliumFocusedReplyId;
  return {
    page,
    conversationPostId,
    focusedReplyId: typeof appState.focusedReplyId === 'string'
      ? appState.focusedReplyId
      : typeof legacyFocusedReplyId === 'string' ? legacyFocusedReplyId : null,
    profileContactId: typeof appState.profileContactId === 'string' ? appState.profileContactId : null,
    relationshipOwnerId: typeof appState.relationshipOwnerId === 'string' ? appState.relationshipOwnerId : null,
    relationshipTab: appState.relationshipTab === 'followers' ? 'followers' : 'following',
    chatContactId: typeof appState.chatContactId === 'string' ? appState.chatContactId : null,
    scrollTop: typeof appState.scrollTop === 'number' && Number.isFinite(appState.scrollTop) ? appState.scrollTop : 0,
    conversationReturnScrollTop: typeof appState.conversationReturnScrollTop === 'number'
      && Number.isFinite(appState.conversationReturnScrollTop)
      ? appState.conversationReturnScrollTop
      : null
  };
}

function withAppNavigationState(historyState: unknown, navigation: AppNavigationState): Record<string, unknown> {
  const state = historyState && typeof historyState === 'object' ? historyState as Record<string, unknown> : {};
  return { ...state, [APP_NAVIGATION_STATE_KEY]: navigation };
}

interface FeedMixSettings {
  followedAuthors: number;
  followedLikes: number;
  discoveryRandom: number;
}

interface MyProfileSettings {
  displayName: string;
  bio: string;
  feedMix: FeedMixSettings;
  blockedPeers: string[];
  hiddenPeers: string[];
  profilePicture?: IdentityProfilePicture | null;
}

interface EditableProfileSnapshot {
  displayName: string;
  bio: string;
  profilePicture: IdentityProfilePicture | null;
}

function editableProfileSnapshot(profile: MyProfileSettings): EditableProfileSnapshot {
  return {
    displayName: profile.displayName.trim(),
    bio: profile.bio.trim(),
    profilePicture: profile.profilePicture ?? null
  };
}

function profilesMatch(left: EditableProfileSnapshot, right: EditableProfileSnapshot): boolean {
  return left.displayName === right.displayName
    && left.bio === right.bio
    && JSON.stringify(left.profilePicture) === JSON.stringify(right.profilePicture);
}

const DEFAULT_FEED_MIX: FeedMixSettings = {
  followedAuthors: 60,
  followedLikes: 40,
  discoveryRandom: 0
};

function createDefaultProfileSettings(): MyProfileSettings {
  return {
    displayName: '',
    bio: '',
    feedMix: { ...DEFAULT_FEED_MIX },
    blockedPeers: [],
    hiddenPeers: [],
    profilePicture: undefined
  };
}

function isValidPeerFingerprint(value: string) {
  return isPeerFingerprint(value.trim());
}

function parseBootstrapEnvironmentList(value?: string): string[] {
  return value?.split(',').map((entry) => entry.trim()).filter(Boolean) ?? [];
}

function observeValidatedObjectSupply(
  peerId: string,
  object: DistributedObject,
  reportError: (message: string) => void,
  resolveSupplierIdentity: (peerId: string) => Promise<PeerIdentityEvidence>
) {
  const contentObject = object.object_type === 'mycelium.post'
    || object.object_type === 'mycelium.recommendation';
  const payload = object.payload && typeof object.payload === 'object' && !Array.isArray(object.payload)
    ? object.payload as Record<string, unknown>
    : {};
  const replyToAuthor = typeof payload.reply_to_author === 'string' ? payload.reply_to_author : undefined;
  const resolveAuthorPeerId = async (value: string | undefined): Promise<string | undefined> => {
    if (!value) return undefined;
    if (isPeerFingerprint(value)) return value.toLowerCase();
    try {
      return await deriveFingerprint(value);
    } catch {
      return undefined;
    }
  };
  void Promise.all([
    resolveSupplierIdentity(peerId).catch((error: unknown) => {
      reportError(`Failed to verify supplier identity for ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
      return { kind: 'session' as const, peerId };
    }),
    contentObject ? resolveAuthorPeerId(object.author) : Promise.resolve(undefined),
    contentObject ? resolveAuthorPeerId(replyToAuthor) : Promise.resolve(undefined)
  ]).then(([supplierIdentity, objectAuthorPeerId, replyToAuthorPeerId]) => recordValidatedObjectSupply(
    peerId,
    object.object_id,
    object.author,
    Date.now(),
    {
      objectType: object.object_type,
      supplierIdentity,
      ...(objectAuthorPeerId ? { objectAuthorPeerId } : {}),
      ...(replyToAuthorPeerId ? { replyToAuthorPeerId } : {})
    }
  )).then(() => {
    if (contentObject && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('mycelium:peer-popularity-updated'));
    }
  }).catch((error: unknown) => reportError(`Failed to record validated object supply from ${peerId}: ${error instanceof Error ? error.message : String(error)}`));
}

function App() {
  const peerManagersRef = useRef<Record<string, PeerConnectionManager>>({});
  const browserLibp2pTransportRef = useRef<import('./p2p/browser-libp2p-transport').BrowserLibp2pTransport | null>(null);
  const bootstrapCoordinatorRef = useRef<BootstrapCoordinator | null>(null);
  const bootstrapCandidateIdsRef = useRef<string[]>([]);
  const peerOnlyBootstrapRetryTimersRef = useRef(new Map<string, number>());
  const peerOnlyBootstrapRetryAttemptsRef = useRef(new Map<string, number>());
  const discoveryPostIdsRef = useRef<string[]>([]);
  const externalPeerManagersRef = useRef(new WeakSet<PeerConnectionManager>());
  const libp2pPreferredPeerIdsRef = useRef(new Set<string>());
  const libp2pFallbackPeerIdsRef = useRef(new Set<string>());
  const pendingLibp2pPeerIdsRef = useRef(new Set<string>());
  const libp2pBindingRefreshReadyRef = useRef(false);
  const libp2pPeerConnectRef = useRef<((peerId: string) => Promise<boolean>) | null>(null);
  const libp2pRefreshContactsRef = useRef<(() => Promise<void>) | null>(null);
  const libp2pRefreshBootstrapRef = useRef<((fingerprint: string) => boolean) | null>(null);
  const libp2pRuntimeEnsureRef = useRef<((socket?: WebSocket) => void) | null>(null);
  const authenticatedPeerManagersRef = useRef(new WeakSet<PeerConnectionManager>());
  const authenticatedPeerPublicKeysRef = useRef(new WeakMap<PeerConnectionManager, string>());
  const peerIntroductionsPacketHandlerRef = useRef<((peerId: string, manager: PeerConnectionManager, packet: MyceliumPacket) => void) | null>(null);
  const queuedPeerIntroductionPacketsRef = useRef<Array<{
    peerId: string;
    manager: PeerConnectionManager;
    packet: MyceliumPacket;
  }>>([]);
  const requestPeerIntroductionsRef = useRef<((peerId: string, manager: PeerConnectionManager) => void) | null>(null);
  const authenticatedPeerAuthorsRef = useRef<AuthenticatedPeerAuthorMap<PeerConnectionManager>>(new Map());
  const verifiedObservationIdentityCacheRef = useRef(new Map<string, {
    manager: PeerConnectionManager;
    promise: Promise<Extract<PeerIdentityEvidence, { kind: 'verified' }> | null>;
  }>());
  const onlinePeerDiscoveryStartedRef = useRef(new WeakSet<PeerConnectionManager>());
  const onlinePeerDiscoveryRef = useRef<(() => Promise<void>) | null>(null);
  const peerRecoveryRef = useRef<PeerRecoveryCoordinator | null>(null);
  const peerCapacityRef = useRef<PeerConnectionCapacity | null>(null);
  const activePeerAttemptsRef = useRef(new Set<string>());
  const peerRecoveryAttemptResolversRef = useRef(new Map<string, (connected: boolean) => void>());
  const peerDisconnectedTimeoutsRef = useRef(new Map<string, number>());
  const signallingSocketRef = useRef<WebSocket | null>(null);
  const outgoingPeerSignalQueueRef = useRef(new OrderedSignalQueue());
  const incomingPeerSignalQueueRef = useRef(new OrderedSignalQueue());
  const peerSignalReplayGuardRef = useRef(new PeerSignalReplayGuard());
  const peerSignalReplayIdentityRef = useRef<Pick<IdentityRecord, 'id' | 'publicKey' | 'privateKey' | 'encryptionPrivateKey'> | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const suppressReconnectRef = useRef(false);
  const contactsRef = useRef<Contact[]>([]);
  const acceptedPeerMetadataSequencesRef = useRef(new Map<string, number>());
  const postViewsRef = useRef<LocalPostView[]>([]);
  const deletedPostIdsRef = useRef(new Set<string>());
  const homeFeedInjectionSchedulerRef = useRef<HomeFeedInjectionScheduler | null>(null);
  const homeFeedInjectionCandidatesRef = useRef<{ recommendations: LocalPostView[]; discovery: LocalPostView[] }>({
    recommendations: [],
    discovery: []
  });
  const followedPostsInLastHourRef = useRef(0);
  const followedPostIdsRef = useRef<Set<string>>(new Set());
  const discoveryDisabledByUrl = useRef(isDiscoveryDisabledByQuery(window.location.search)).current;
  const [serverUseMode, setServerUseMode] = useState<ServerUseMode>(() =>
    resolveInitialServerUseMode(window.location.search)
  );
  const serverUseModeRef = useRef(serverUseMode);
  serverUseModeRef.current = serverUseMode;
  const [connectionStatus, setConnectionStatus] = useState<ConnectionState>('idle');
  const [signallingStatus, setSignallingStatus] = useState(
    serverUseMode === 'peer-only' ? 'disabled' : 'idle'
  );
  const signallingStatusRef = useRef(signallingStatus);
  signallingStatusRef.current = signallingStatus;
  const [connectedPeerIds, setConnectedPeerIds] = useState<string[]>([]);
  const [relayConnected, setRelayConnected] = useState(false);
  const [signallingReconnectTick, setSignallingReconnectTick] = useState(0);
  const [remoteId, setRemoteId] = useState('');
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const logsRef = useRef(logs);
  logsRef.current = logs;
  const [dataChannelOpen, setDataChannelOpen] = useState(false);
  const [activePeerId, setActivePeerId] = useState<string | null>(null);
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [identity, setIdentity] = useState<IdentityRecord | null>(null);
  const [identityBootstrapStatus, setIdentityBootstrapStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [identityBootstrapError, setIdentityBootstrapError] = useState('');
  const [identityBootstrapAttempt, setIdentityBootstrapAttempt] = useState(0);
  const [welcomeWizardOpen, setWelcomeWizardOpen] = useState(false);
  const [helpCenterOpen, setHelpCenterOpen] = useState(false);
  const [guidedTourOpen, setGuidedTourOpen] = useState(false);
  const [discoveryOnboardingOpen, setDiscoveryOnboardingOpen] = useState(false);
  const [firstPostOnboardingOpen, setFirstPostOnboardingOpen] = useState(false);
  const [guidedTourCompletesOnboarding, setGuidedTourCompletesOnboarding] = useState(false);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const invalidateWebPushCapabilityLocally = useCallback<InvalidateWebPushCapability>(
    async (publicKey, fingerprint, capability) => {
      const clearedContact = await clearContactWebPushCapabilityIfMatches(
        publicKey,
        fingerprint,
        capability
      );
      if (!clearedContact) return;

      setContacts((previous) => {
        const next = previous.map((contact) => (
          contact.publicKey === publicKey
            && contact.fingerprint === fingerprint
            && contact.webPush?.endpoint === capability.endpoint
            && contact.webPush.p256dh === capability.p256dh
            && contact.webPush.auth === capability.auth
            ? { ...contact, webPush: undefined }
            : contact
        ));
        contactsRef.current = next;
        return next;
      });
    },
    []
  );
  const [postViews, setPostViews] = useState<LocalPostView[]>([]);
  const [deletionTombstones, setDeletionTombstones] = useState<DeletionTombstone[]>([]);
  const initialNavigation = readAppNavigationState(window.history.state);
  const [page, setPage] = useState<PageKey>(initialNavigation.page);
  const [conversationPostId, setConversationPostId] = useState<string | null>(initialNavigation.conversationPostId);
  const activePageRef = useRef<PageKey | null>(initialNavigation.conversationPostId ? null : initialNavigation.page);
  const [conversationFocusPostId, setConversationFocusPostId] = useState<string | null>(initialNavigation.focusedReplyId);
  const [conversationAncestry, setConversationAncestry] = useState<ConversationAncestryState | null>(null);
  const conversationReturnScrollTopRef = useRef(initialNavigation.conversationReturnScrollTop ?? 0);
  const pendingScrollRestoreRef = useRef<number | null>(initialNavigation.scrollTop);
  const [navigationRevision, setNavigationRevision] = useState(0);
  const [profileContactId, setProfileContactId] = useState<string | null>(initialNavigation.profileContactId);
  const [relationshipOwnerId, setRelationshipOwnerId] = useState<string | null>(initialNavigation.relationshipOwnerId);
  const [relationshipTab, setRelationshipTab] = useState<RelationshipTab>(initialNavigation.relationshipTab);
  const [chatContactId, setChatContactId] = useState<string | null>(initialNavigation.chatContactId);
  const [collapsedHeader, setCollapsedHeader] = useState(true);
  const openHelpCenter = useCallback(() => setHelpCenterOpen(true), []);
  const closeHelpCenter = useCallback(() => setHelpCenterOpen(false), []);
  const startGuidedTour = useCallback(() => {
    setHelpCenterOpen(false);
    setGuidedTourCompletesOnboarding(false);
    setGuidedTourOpen(true);
  }, []);
  const closeGuidedTour = useCallback(() => {
    setGuidedTourOpen(false);
    setGuidedTourCompletesOnboarding(false);
  }, []);
  const finishGuidedTour = useCallback(() => {
    setGuidedTourOpen(false);
    if (guidedTourCompletesOnboarding) {
      try {
        completeWelcomeOnboarding(localStorage);
      } catch (error) {
        addLog(`Welcome onboarding completion could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    setGuidedTourCompletesOnboarding(false);
  }, [guidedTourCompletesOnboarding]);
  const exitGuidedTour = useCallback(() => {
    if (guidedTourCompletesOnboarding) finishGuidedTour();
    else closeGuidedTour();
  }, [closeGuidedTour, finishGuidedTour, guidedTourCompletesOnboarding]);
  const finishDiscoveryOnboarding = useCallback(() => {
    setDiscoveryOnboardingOpen(false);
    setFirstPostOnboardingOpen(true);
  }, []);
  const finishFirstPostOnboarding = useCallback(() => {
    setFirstPostOnboardingOpen(false);
    setGuidedTourCompletesOnboarding(true);
    setGuidedTourOpen(true);
  }, []);
  const [hiddenPostIds, setHiddenPostIds] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem('hiddenPosts') || '[]')));
  const [hiddenDiscoveryIds, setHiddenDiscoveryIds] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem('hiddenDiscovery') || '[]')));
  const hiddenPostIdsRef = useRef(hiddenPostIds);
  const hiddenDiscoveryIdsRef = useRef(hiddenDiscoveryIds);
  const [blockedPeersOpen, setBlockedPeersOpen] = useState(false);
  const [hiddenPostsOpen, setHiddenPostsOpen] = useState(false);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const addPeerInviteHandledRef = useRef(false);
  const blockedPeersRef = useRef<Set<string>>(new Set());
  const [myProfile, setMyProfile] = useState<MyProfileSettings>(createDefaultProfileSettings);
  const [savedProfileSnapshot, setSavedProfileSnapshot] = useState(() => editableProfileSnapshot(createDefaultProfileSettings()));
  const [profileSaveStatus, setProfileSaveStatus] = useState('');
  const profileEditRevisionRef = useRef(0);
  const profileHasUnsavedChanges = !profilesMatch(editableProfileSnapshot(myProfile), savedProfileSnapshot);
  const [pageScrollPositions, setPageScrollPositions] = useState<Record<PageKey, number>>({
    home: 0,
    messages: 0,
    discover: 0,
    profile: 0,
    relationships: 0,
    myProfile: 0,
    chat: 0,
    settings: 0
  });
  const [discoveryPosts, setDiscoveryPosts] = useState<LocalPostView[]>([]);
  const [discoveryOnboardingPosts, setDiscoveryOnboardingPosts] = useState<LocalPostView[]>([]);
  discoveryPostIdsRef.current = [...new Set(
    [...discoveryPosts, ...discoveryOnboardingPosts].map((post) => post.object.object_id)
  )];
  const [discoveryOnboardingStatus, setDiscoveryOnboardingStatus] = useState<'loading' | 'ready' | 'unavailable'>('unavailable');
  const discoveryOnboardingRequestRef = useRef(0);
  const [discoveryReplyPosts, setDiscoveryReplyPosts] = useState<LocalPostView[]>([]);
  const [possiblePeerIds, setPossiblePeerIds] = useState<string[]>([]);
  const [popularPeers, setPopularPeers] = useState<PopularPeerWithIdentityProfile[]>([]);
  const [peerPopularityObservations, setPeerPopularityObservations] = useState<ObjectSupplyObservation[]>([]);
  const [peerPopularityRevision, setPeerPopularityRevision] = useState(0);
  const [conversationSummaries, setConversationSummaries] = useState<ConversationSummary[]>([]);
  const [conversationPreviews, setConversationPreviews] = useState<Record<string, string>>({});
  const [conversationListLoading, setConversationListLoading] = useState(false);
  const [conversationListError, setConversationListError] = useState<string | null>(null);
  const [conversationPreviewError, setConversationPreviewError] = useState<string | null>(null);
  const [contactsLoaded, setContactsLoaded] = useState(false);
  const [objectStorageLimitMb, setObjectStorageLimitMb] = useState(loadObjectStorageLimitMb);
  const objectStorageLimitBytesRef = useRef(objectStorageLimitMb * BYTES_PER_MB);
  const [objectStorageUsedBytes, setObjectStorageUsedBytes] = useState<number | null>(null);
  const [externalImageLimitMb, setExternalImageLimitMb] = useState(loadExternalImageLimitMb);
  const [publishToDiscovery, setPublishToDiscovery] = useState(() => {
    try {
      return localStorage.getItem(PUBLISH_TO_DISCOVERY_STORAGE_KEY) !== 'false';
    } catch {
      return true;
    }
  });
  const [webPushNotificationPreferences, setWebPushNotificationPreferences] = useState(() => {
    try {
      return parseWebPushNotificationPreferences(localStorage.getItem(WEB_PUSH_NOTIFICATION_PREFERENCES_STORAGE_KEY));
    } catch {
      return DISABLED_WEB_PUSH_NOTIFICATION_PREFERENCES;
    }
  });
  const [recommendationRevision, setRecommendationRevision] = useState(0);
  const [homeFeedInjectionRevision, setHomeFeedInjectionRevision] = useState(0);
  const [homeFeedTargetPerHour, setHomeFeedTargetPerHour] = useState(DEFAULT_HOME_FEED_TARGET_PER_HOUR);
  const [homeFeedClock, setHomeFeedClock] = useState(() => Date.now());
  const [newPostContent, setNewPostContent] = useState('');
  const [newPostTags, setNewPostTags] = useState('');
  const [objectTestPeerId, setObjectTestPeerId] = useState('');
  const [objectTestStoragePeerId, setObjectTestStoragePeerId] = useState('');
  const [objectTestStatus, setObjectTestStatus] = useState('');
  const [objectTestIds, setObjectTestIds] = useState('');
  const [suppressPhase6FindResponses, setSuppressPhase6FindResponses] = useState(false);
  const [objectTestLastId, setObjectTestLastId] = useState<string | null>(null);
  const [phase7Author, setPhase7Author] = useState('');
  const [phase7StartTime, setPhase7StartTime] = useState('10:03');
  const [phase7EndTime, setPhase7EndTime] = useState('10:09');
  const [phase7QueryStatus, setPhase7QueryStatus] = useState('');
  const [phase7SelectedObjectId, setPhase7SelectedObjectId] = useState('');
  const [phase7Results, setPhase7Results] = useState<Array<{ object_id: string; created_at: string; author: string }>>([]);
  const [phase7RequestId, setPhase7RequestId] = useState('');
  const [objectStoreObjects, setObjectStoreObjects] = useState<Array<{ object_id: string; object_type: string; author: string; created_at: string; payload: unknown }>>([]);
  const lastObjectTestRef = useRef<Awaited<ReturnType<typeof createSignedObject>> | null>(null);
  const peerPoolRequestedRef = useRef(false);
  const popularPeersRequestedRef = useRef(false);
  const turnIceInitializationRef = useRef<Promise<void> | null>(null);
  const turnIceConfiguredRef = useRef(false);
  const selectedContactIdRef = useRef<string | null>(null);
  const myProfileRef = useRef<MyProfileSettings>(createDefaultProfileSettings());
  const identityRef = useRef<IdentityRecord | null>(null);
  const objectStoreRef = useRef<ObjectStore | null>(null);
  const outboxServiceRef = useRef<ReturnType<typeof createOutboxService> | null>(null);
  const outboxStoreRef = useRef<IndexedDbOutboxStore | null>(null);
  const localPostMetadataStoreRef = useRef<LocalPostMetadataStore | null>(null);
  const recommendationSequenceStoreRef = useRef<IndexedDbRecommendationSequenceStore | null>(null);
  const recommendationIndexRef = useRef(new RecommendationIndex());
  const objectTransportRef = useRef<PeerConnectionObjectTransport | null>(null);
  const feedBatchSubscribersRef = useRef(new Set<ProcessedFeedBatchHandler>());
  const feedBatchProcessingQueuesRef = useRef(new Map<string, Promise<void>>());
  const feedDisconnectSubscribersRef = useRef(new Set<(peerId: string) => void>());
  const feedSyncPeerRef = useRef<((peerId: string) => Promise<void>) | null>(null);
  const profileContactIdRef = useRef<string | null>(null);
  const dmEventsRef = useRef(createDmEvents());
  const inboxServiceRef = useRef<ReturnType<typeof createInboxService> | null>(null);
  const dmServiceRef = useRef<ReturnType<typeof createDmService> | null>(null);
  const [, setDmServiceRevision] = useState(0);
  const dmOutboxIntervalRef = useRef<number | null>(null);
  const findRequestCacheRef = useRef<Map<string, number>>(new Map());
  const findRequestRouteRef = useRef<Map<string, {
    upstreamPeer: string;
    expiresAt: number;
    childPeer?: string;
    failureTimeout?: number;
  }>>(new Map());
  const findAggregationRef = useRef<Map<string, { aggregation: FindAggregation; requestedObjectIds: Set<string>; upstreamPeer: string; origin: string; expiresAt: string }>>(new Map());
  const waitingPeerIntervalsRef = useRef<Map<string, number>>(new Map());
  const peerElectionFallbackTimersRef = useRef<Map<string, number>>(new Map());
  const peerAttemptTimeoutsRef = useRef<Map<string, number>>(new Map());
  const peerAttemptObservationIdsRef = useRef(new Map<string, string>());
  const peerPostReceptionTimesRef = useRef<Map<string, number>>(new Map());
  const postParentLookupRef = useRef<Map<string, { attemptedAt: number; promise: Promise<DistributedObject | null> }>>(new Map());
  const suppressPhase6FindResponsesRef = useRef(false);
  const webPushProcessingIdsRef = useRef(new Set<string>());
  const deferredDmNotificationIdsRef = useRef(new Set<string>());
  const processingDeferredDmNotificationIdsRef = useRef(new Set<string>());
  const webPushNotificationPreferencesRef = useRef(webPushNotificationPreferences);
  const requestPushOutboxFlush = useMemo(() => createPushWakeOutboxFlusher(async () => {
    await outboxServiceRef.current?.flush();
  }, Date.now, PUSH_OUTBOX_FLUSH_COOLDOWN_MS), []);

  if (!objectStoreRef.current) {
    objectStoreRef.current = new IndexedDbObjectStore({
      getMaxStorageBytes: () => objectStorageLimitBytesRef.current,
      onStorageUsageChange: setObjectStorageUsedBytes,
      getLocalAuthor: () => identityRef.current?.publicKey,
      getFollowedAuthors: () => new Set(contactsRef.current
        .filter((contact) => contact.followed)
        .flatMap((contact) => [contact.publicKey, contact.fingerprint]))
    });
  }
  if (!outboxStoreRef.current) {
    outboxStoreRef.current = new IndexedDbOutboxStore();
  }
  if (!localPostMetadataStoreRef.current) {
    localPostMetadataStoreRef.current = new IndexedDbLocalPostMetadataStore();
  }
  if (!recommendationSequenceStoreRef.current) {
    recommendationSequenceStoreRef.current = new IndexedDbRecommendationSequenceStore();
  }
  if (!objectTransportRef.current) {
    objectTransportRef.current = new PeerConnectionObjectTransport(() => peerManagersRef.current);
  }

  const refreshTurnIceServers = async () => {
    if (import.meta.env.DEV && import.meta.env.VITE_E2E_TEST_API === 'true') {
      configureIceServers([]);
      turnIceConfiguredRef.current = true;
      addLog('Using host-only ICE candidates for local browser integration tests');
      return;
    }
    try {
      const iceServers = await fetchMeteredIceServers();
      configureIceServers(iceServers);
      turnIceConfiguredRef.current = true;
      addLog(`Loaded ${iceServers.length} Metered ICE server entries`);
    } catch (error) {
      if (!turnIceConfiguredRef.current) {
        configureIceServers(FALLBACK_ICE_SERVERS);
      }
      addLog(`Metered TURN credentials unavailable; ${turnIceConfiguredRef.current ? 'retaining last configured servers' : 'using STUN-only fallback'}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const ensureTurnIceServers = () => {
    if (!turnIceInitializationRef.current) {
      turnIceInitializationRef.current = refreshTurnIceServers();
    }
    return turnIceInitializationRef.current;
  };

  const processDecryptedPeerSignal = async (
    message: PeerSignalMessage,
    socket: WebSocket
  ) => {
    const localIdentity = identityRef.current;
    if (!localIdentity || message.to !== localIdentity.id) return;
    const peerId = message.from;
    if (peerId === localIdentity.id) {
      addLog(`Ignoring encrypted signalling message from self: ${message.type}`);
      return;
    }
    if (!isValidPeerFingerprint(peerId) || blockedPeersRef.current.has(peerId)) {
      addLog(`Ignoring encrypted signalling message from invalid or blocked peer: ${peerId}`);
      return;
    }
    if (import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED === 'true'
      && libp2pPreferredPeerIdsRef.current.has(peerId)
      && !libp2pFallbackPeerIdsRef.current.has(peerId)) {
      addLog(`Ignoring legacy WebRTC signalling from ${peerId}: a verified libp2p binding is preferred`);
      return;
    }
    if (message.type === 'offer') {
      if (!startPeerAttemptTimeout(peerId, 30_000, 'inbound')) {
        addLog(`Ignoring inbound offer from ${peerId}: connection capacity is full`);
        return;
      }
    } else if (
      !objectTransportRef.current?.connectedPeers().includes(peerId)
      && !activePeerAttemptsRef.current.has(peerId)
    ) {
      addLog(`Ignoring ${message.type} from ${peerId} without an admitted connection attempt`);
      return;
    }
    const manager = ensurePeerManager(peerId);
    if (!manager) return;
    try {
      await manager.handleSignal(message, socket);
    } catch (error) {
      if (peerManagersRef.current[peerId] !== manager) return;
      recordPeerAttemptFailure(peerId);
      settlePeerRecoveryAttempt(peerId, false);
      addLog(`Peer ${peerId} encrypted signalling negotiation failed: ${error instanceof Error ? error.message : String(error)}`);
      closeAndRemoveAuthenticatedPeerManager(peerId, manager);
      peerRecoveryRef.current?.notifyConnectivityChanged();
    }
  };

  useEffect(() => {
    const navigation = readAppNavigationState(window.history.state);
    window.history.replaceState(
      withAppNavigationState(window.history.state, navigation),
      '',
      window.location.href
    );

    const handlePopState = (event: PopStateEvent) => {
      const next = readAppNavigationState(event.state);
      setPage(next.page);
      setConversationPostId(next.conversationPostId);
      setConversationFocusPostId(next.focusedReplyId);
      setProfileContactId(next.profileContactId);
      profileContactIdRef.current = next.profileContactId;
      setRelationshipOwnerId(next.relationshipOwnerId);
      setRelationshipTab(next.relationshipTab);
      setChatContactId(next.chatContactId);
      if (next.chatContactId) setSelectedContactId(next.chatContactId);
      conversationReturnScrollTopRef.current = next.conversationReturnScrollTop ?? 0;
      pendingScrollRestoreRef.current = next.scrollTop;
      setNavigationRevision((revision) => revision + 1);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    selectedContactIdRef.current = selectedContactId;
  }, [selectedContactId]);

  useEffect(() => {
    contactsRef.current = contacts;
  }, [contacts]);

  useEffect(() => {
    hiddenPostIdsRef.current = hiddenPostIds;
    hiddenDiscoveryIdsRef.current = hiddenDiscoveryIds;
  }, [hiddenPostIds, hiddenDiscoveryIds]);

  useEffect(() => {
    postViewsRef.current = postViews;
  }, [postViews]);

  useEffect(() => {
    const objectStore = objectStoreRef.current;
    const metadataStore = localPostMetadataStoreRef.current;
    if (!objectStore || !metadataStore) return;
    void hydratePostViews(objectStore, metadataStore, (error) => {
      addLog(`Post hydration failed: ${error instanceof Error ? error.message : String(error)}`);
    }, resolvePostAuthorFingerprint).then((hydratedViews) => {
      const hydratedWithMetadata = hydratedViews.filter((view) => view.notInterested !== undefined || view.hidden !== undefined).length;
      addLog(`Hydrated ${hydratedViews.length} posts from storage (${hydratedWithMetadata} with metadata)`);
      setPostViews((prev) => filterDeletedPostViews(mergeLocalPostViews(prev, hydratedViews), deletedPostIdsRef.current));
    });
    if (isDeletionAwareObjectStore(objectStore)) {
      void objectStore.queryDeletionTombstones().then((tombstones) => {
        tombstones.forEach((tombstone) => deletedPostIdsRef.current.add(tombstone.target_object_id));
        setDeletionTombstones(tombstones);
        postViewsRef.current = filterDeletedPostViews(postViewsRef.current, deletedPostIdsRef.current);
        setPostViews((previous) => filterDeletedPostViews(previous, deletedPostIdsRef.current));
        setDiscoveryPosts((previous) => filterDeletedPostViews(previous, deletedPostIdsRef.current));
        setDiscoveryReplyPosts((previous) => filterDeletedPostViews(previous, deletedPostIdsRef.current));
        setDiscoveryOnboardingPosts((previous) => filterDeletedPostViews(previous, deletedPostIdsRef.current));
      }).catch((error) => {
        addLog(`Deletion tombstone hydration failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }, []);

  useEffect(() => {
    const store = objectStoreRef.current;
    if (!store) return;
    void store.query({ object_type: 'mycelium.recommendation' }).then((objects) => {
      recommendationIndexRef.current.rebuild(objects);
      setRecommendationRevision((revision) => revision + 1);
    });
  }, []);

  useEffect(() => {
    const refreshPopularity = () => setPeerPopularityRevision((revision) => revision + 1);
    window.addEventListener('mycelium:peer-popularity-updated', refreshPopularity);
    return () => window.removeEventListener('mycelium:peer-popularity-updated', refreshPopularity);
  }, []);

  useEffect(() => {
    let active = true;
    if (!identity?.id) {
      setPeerPopularityObservations([]);
      return () => { active = false; };
    }
    void loadObjectSupplyObservations().then((observations) => {
      if (active) setPeerPopularityObservations(observations);
    }).catch((error: unknown) => {
      if (active) console.warn('Local peer popularity could not be loaded:', error);
    });
    return () => { active = false; };
  }, [identity?.id, peerPopularityRevision]);

  const getRecommendationSummary = (postId: string): RecommendationSummary => {
    const followedAuthors = contactsRef.current.filter((contact) => contact.followed).map((contact) => contact.publicKey);
    return recommendationIndexRef.current.getSummary(postId, followedAuthors, identityRef.current?.publicKey);
  };

  useEffect(() => {
    myProfileRef.current = myProfile;
  }, [myProfile]);

  useEffect(() => {
    blockedPeersRef.current = new Set(myProfile.blockedPeers);
  }, [myProfile.blockedPeers]);

  useEffect(() => {
    identityRef.current = identity;
  }, [identity]);

  useEffect(() => {
    const previous = peerSignalReplayIdentityRef.current;
    if (!identity
      || !previous
      || previous.id !== identity.id
      || previous.publicKey !== identity.publicKey
      || previous.privateKey !== identity.privateKey
      || previous.encryptionPrivateKey !== identity.encryptionPrivateKey) {
      peerSignalReplayGuardRef.current = new PeerSignalReplayGuard();
    }
    peerSignalReplayIdentityRef.current = identity
      ? {
          id: identity.id,
          publicKey: identity.publicKey,
          privateKey: identity.privateKey,
          encryptionPrivateKey: identity.encryptionPrivateKey
        }
      : null;
  }, [identity?.id, identity?.publicKey, identity?.privateKey, identity?.encryptionPrivateKey]);

  useEffect(() => {
    if (!identity) {
      feedSyncPeerRef.current = null;
      return;
    }

    const adapter = createFeedRequestAdapter({
      sendPacket: async (peerId, payload) => {
        const manager = peerManagersRef.current[peerId];
        if (!manager?.isDataChannelOpen()) throw new Error('Feed peer is unavailable');
        await manager.sendRequestPosts(null, payload.limit, {
          after: payload.after,
          requestId: payload.requestId
        });
      },
      subscribeBatches: (handler) => {
        feedBatchSubscribersRef.current.add(handler);
        return () => feedBatchSubscribersRef.current.delete(handler);
      },
      subscribeDisconnects: (handler) => {
        feedDisconnectSubscribersRef.current.add(handler);
        return () => feedDisconnectSubscribersRef.current.delete(handler);
      }
    });

    feedSyncPeerRef.current = async (peerId) => {
      const result = await syncFeedFromPeer({
        peerId,
        loadCursor: (requestedPeerId) => loadFeedCursor(identity.publicKey, requestedPeerId),
        saveCursor: (requestedPeerId, cursor) => saveFeedCursor(identity.publicKey, requestedPeerId, cursor),
        requestPage: adapter.requestPage,
        // The matching batch is acknowledged only after the App batch handler has stored and processed it.
        storeObjects: async () => {}
      });
      if (result.error) addLog(`Feed sync failed for ${peerId.slice(0, 12)}`);
    };

    return () => {
      adapter.dispose();
      feedSyncPeerRef.current = null;
    };
  }, [identity]);

  useEffect(() => {
    if (!identity) return;
    const store = objectStoreRef.current;
    const objectTransport = objectTransportRef.current;
    if (!store || !objectTransport) return;

    const signPacket: PacketSigner = (packet) => signString(identity.privateKey, canonicalize(packet));
    const service = createInboxService({
      myPublicKey: identity.publicKey,
      store,
      transport: wrapFindTransport({ objectTransport, signPacket }),
      loadCursor: loadInboxCursor,
      saveCursor: saveInboxCursor,
      loadBackfillState: loadInboxBackfillState,
      saveBackfillState: saveInboxBackfillState,
      events: dmEventsRef.current,
      onStoredObject: (peerId, object) => observeValidatedObjectSupply(peerId, object, addLog, peerObservationIdentity)
    });
    const outboxStore = outboxStoreRef.current;
    if (!outboxStore) return;
    const outboxService = createOutboxService({
      outbox: outboxStore,
      objectStore: store,
      sendDirect: async (peerId, object) => {
        const packet = await buildObjectStorePacket(identity.id, peerId, object, signPacket);
        await objectTransport.send(peerId, packet);
        return true;
      },
      replicate: async (object, alreadyAttemptedTo) => {
        const result = await replicateObject(
          identity.id,
          object,
          objectTransport,
          signPacket,
          alreadyAttemptedTo
        );
        return [...result.attempted];
      },
      resolveRecipientPeerId: (recipientPublicKey) => (
        contactsRef.current.find((contact) => contact.publicKey === recipientPublicKey)?.fingerprint ?? null
      ),
      connectedPeers: () => objectTransport.connectedPeers()
    });
    outboxServiceRef.current = outboxService;
    void store.query({ object_type: DELETE_REQUEST_OBJECT_TYPE }).then(async (requests) => {
      for (const request of requests) await outboxService.enqueue(request);
      await outboxService.flush();
    }).catch((error: unknown) => {
      addLog(`Delete Request outbox recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    const dmService = createDmService({
      getIdentity: () => ({
        id: identity.id,
        publicKey: identity.publicKey,
        privateKey: identity.privateKey,
        encryptionPublicKey: identity.encryptionPublicKey,
        encryptionPrivateKey: identity.encryptionPrivateKey
      }),
      getContact: (publicKey) => contactsRef.current.find((contact) => contact.publicKey === publicKey) ?? null,
      store,
      outbox: outboxService,
      connectedPeers: () => objectTransport.connectedPeers(),
      getBlockedPeers: () => blockedPeersRef.current,
      invalidateWebPushCapability: invalidateWebPushCapabilityLocally,
      dispatchWebPush: dispatchWebPushObject
    });
    inboxServiceRef.current = service;
    dmServiceRef.current = dmService;
    setDmServiceRevision((revision) => revision + 1);
    service.start();
    const outboxInterval = window.setInterval(() => {
      void dmService.flushOutbox();
    }, 30_000);
    dmOutboxIntervalRef.current = outboxInterval;

    return () => {
      service.stop();
      if (inboxServiceRef.current === service) inboxServiceRef.current = null;
      if (outboxServiceRef.current === outboxService) outboxServiceRef.current = null;
      window.clearInterval(outboxInterval);
      if (dmOutboxIntervalRef.current === outboxInterval) dmOutboxIntervalRef.current = null;
      if (dmServiceRef.current === dmService) dmServiceRef.current = null;
    };
  }, [identity, invalidateWebPushCapabilityLocally]);

  useEffect(() => {
    suppressPhase6FindResponsesRef.current = suppressPhase6FindResponses;
  }, [suppressPhase6FindResponses]);

  useEffect(() => {
    const refreshConnectedPeers = () => {
      const next = (objectTransportRef.current?.connectedPeers() ?? []).sort();
      setConnectedPeerIds((previous) => (
        previous.length === next.length && previous.every((peerId, index) => peerId === next[index])
          ? previous
          : next
      ));
      setRelayConnected(browserLibp2pTransportRef.current?.isRelayConnected() ?? false);
    };
    refreshConnectedPeers();
    const timer = window.setInterval(refreshConnectedPeers, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const selectedContact = selectedContactId ? contacts.find((c) => c.fingerprint === selectedContactId) : undefined;

  const addLog = useCallback((entry: string) => {
    const timestampedEntry = `${new Date().toLocaleTimeString()}: ${entry}`;
    setLogs((prev) => appendBoundedLog(prev, { text: timestampedEntry, category: classifyLogEntry(entry) }));
  }, []);

  useEffect(() => {
    const store = objectStoreRef.current;
    if (!(store instanceof IndexedDbObjectStore) || !contactsLoaded) return;
    void store.collectGarbage().then((result) => {
      if (result.triggered) {
        addLog(`Object storage GC removed ${result.removedObjectIds.length} objects and ${result.removedTombstoneIds.length} deletion records`);
        if (!result.targetReached) {
          addLog('Object storage GC could not reach its low-water target; remaining storage is protected or ineligible for eviction');
        }
      }
    }).catch((error: unknown) => {
      addLog(`Object storage GC failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, [addLog, contactsLoaded, identity?.publicKey]);

  useEffect(() => {
    if (!identity) {
      homeFeedInjectionSchedulerRef.current = null;
      setHomeFeedTargetPerHour(DEFAULT_HOME_FEED_TARGET_PER_HOUR);
      return;
    }

    try {
      const storageKey = homeFeedInjectionStorageKey(identity.id);
      const initialState = parseHomeFeedInjectionState(localStorage.getItem(storageKey));
      homeFeedInjectionSchedulerRef.current = new HomeFeedInjectionScheduler(initialState, (state) => {
        try {
          localStorage.setItem(storageKey, JSON.stringify(state));
        } catch (error) {
          addLog(`Home feed injection schedule persistence failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
      setHomeFeedTargetPerHour(initialState.targetPerHour);
      setHomeFeedInjectionRevision((revision) => revision + 1);
    } catch (error) {
      homeFeedInjectionSchedulerRef.current = null;
      addLog(`Home feed injection schedule could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [identity?.id, addLog]);

  const handleSaveHomeFeedTarget = useCallback((targetPerHour: number) => {
    const scheduler = homeFeedInjectionSchedulerRef.current;
    if (!scheduler) {
      addLog('Home feed settings are unavailable until the schedule is loaded.');
      return;
    }
    try {
      if (!scheduler.setTargetPerHour(targetPerHour)) return;
      setHomeFeedTargetPerHour(targetPerHour);
      setHomeFeedInjectionRevision((revision) => revision + 1);
    } catch (error) {
      addLog(`Home feed target could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [addLog]);

  const handleSavePublishToDiscovery = useCallback((enabled: boolean): boolean => {
    try {
      localStorage.setItem(PUBLISH_TO_DISCOVERY_STORAGE_KEY, String(enabled));
    } catch (error) {
      addLog(`Publish to discovery setting could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    setPublishToDiscovery(enabled);
    return true;
  }, [addLog]);

  const handleSaveWebPushNotificationPreference = useCallback((
    category: WebPushNotificationCategory,
    enabled: boolean
  ): boolean => {
    const next = updateWebPushNotificationPreference(webPushNotificationPreferencesRef.current, category, enabled);
    try {
      localStorage.setItem(WEB_PUSH_NOTIFICATION_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
    } catch (error) {
      addLog(`Notification preference could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    webPushNotificationPreferencesRef.current = next;
    setWebPushNotificationPreferences(next);
    return true;
  }, [addLog]);

  const handleSaveObjectStorageLimit = useCallback((limitMb: number): boolean => {
    const limitBytes = limitMb * BYTES_PER_MB;
    if (!Number.isSafeInteger(limitMb) || limitBytes < MIN_OBJECT_STORAGE_BYTES
      || !Number.isSafeInteger(limitBytes)) {
      addLog('Object storage limit must be a whole number of megabytes and at least 100 MB.');
      return false;
    }
    try {
      localStorage.setItem(OBJECT_STORAGE_LIMIT_STORAGE_KEY, String(limitMb));
    } catch (error) {
      addLog(`Object storage limit could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    objectStorageLimitBytesRef.current = limitBytes;
    setObjectStorageLimitMb(limitMb);
    const store = objectStoreRef.current;
    if (store instanceof IndexedDbObjectStore) {
      void store.collectGarbage().then((result) => {
        if (result.triggered) {
          addLog(`Object storage GC removed ${result.removedObjectIds.length} objects and ${result.removedTombstoneIds.length} deletion records`);
          if (!result.targetReached) {
            addLog('Object storage GC could not reach its low-water target; remaining storage is protected or ineligible for eviction');
          }
        }
      }).catch((error: unknown) => {
        addLog(`Object storage GC failed after changing the storage limit: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return true;
  }, [addLog]);

  const handleSaveExternalImageLimit = useCallback((limitMb: number): boolean => {
    if (!Number.isFinite(limitMb) || limitMb < 0 || limitMb > MAX_EXTERNAL_IMAGE_LIMIT_MB) {
      addLog(`External image display limit must be between 0 and ${MAX_EXTERNAL_IMAGE_LIMIT_MB} MB.`);
      return false;
    }
    try {
      localStorage.setItem(EXTERNAL_IMAGE_LIMIT_STORAGE_KEY, String(limitMb));
    } catch (error) {
      addLog(`External image display limit could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    setExternalImageLimitMb(limitMb);
    return true;
  }, [addLog]);

  const recordNewEligibleHomePosts = useCallback((incomingViews: LocalPostView[]) => {
    const activeIncomingViews = filterDeletedPostViews(incomingViews, deletedPostIdsRef.current);
    const activePostViews = filterDeletedPostViews(postViewsRef.current, deletedPostIdsRef.current);
    postViewsRef.current = activeIncomingViews.reduce(upsertLocalPostView, activePostViews);
  }, []);

  const reconcileHomeFeedInjections = useCallback(() => {
    const scheduler = homeFeedInjectionSchedulerRef.current;
    if (!scheduler) return;
    try {
      if (scheduler.reconcile(
        followedPostsInLastHourRef.current,
        followedPostIdsRef.current,
        {
          recommendations: homeFeedInjectionCandidatesRef.current.recommendations.map((post) => post.object.object_id),
          discovery: homeFeedInjectionCandidatesRef.current.discovery.map((post) => post.object.object_id)
        }
      )) {
        setHomeFeedInjectionRevision((revision) => revision + 1);
      }
    } catch (error) {
      addLog(`Home feed reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [addLog]);

  async function syncFeedPeer(peerId: string): Promise<void> {
    const sync = feedSyncPeerRef.current;
    if (!sync) return;
    try {
      await sync(peerId);
    } catch {
      addLog(`Feed sync failed for ${peerId.slice(0, 12)}`);
    }
  }

  const statusLabel = useMemo(() => {
    switch (connectionStatus) {
      case 'signalling':
        return 'Signalling';
      case 'connecting':
        return 'Connecting';
      case 'connected':
        return 'Connected';
      case 'disconnected':
        return 'Disconnected';
      default:
        return 'Idle';
    }
  }, [connectionStatus]);

  const signalEndpoint = useMemo(() => resolveSignalServerUrl(), []);
  const discoveryEndpoint = signalEndpoint;

  const pageContact = profileContactId ? contacts.find((c) => c.fingerprint === profileContactId) : undefined;

  const setContactState = async (peerId: string, updates: Partial<Contact>, persist = false) => {
    setContacts((prev) => prev.map((contact) => (contact.fingerprint === peerId ? { ...contact, ...updates } : contact)));
    if (persist) {
      const contact = contacts.find((c) => c.fingerprint === peerId);
      if (contact) {
        await saveContact({ ...contact, ...updates });
      }
    }
  };

  const updateContactState = (peerId: string, updates: Partial<Contact>) => {
    setContacts((prev) => prev.map((contact) => (contact.fingerprint === peerId ? { ...contact, ...updates } : contact)));
  };

  const updateContactStateAndPersist = (peerId: string, updates: Partial<Contact>) => {
    const contact = contactsRef.current.find((candidate) => candidate.fingerprint === peerId);
    if (contact) {
      void saveContact({ ...contact, ...updates }).catch((error: unknown) => {
        addLog(`Failed to persist contact state for ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    setContacts((prev) => prev.map((candidate) => (
      candidate.fingerprint === peerId ? { ...candidate, ...updates } : candidate
    )));
  };

  const resolvePostParentFromPeers: PostParentResolver = async (objectId) => {
    const store = objectStoreRef.current;
    if (!store) throw new Error('Object store is unavailable');
    if (isDeletionAwareObjectStore(store) && await store.getDeletionTombstone(objectId)) return null;
    const cached = await store.get(objectId);
    if (cached && cached.object_type === 'mycelium.post' && await validateObject(cached)) return cached;

    const previousLookup = postParentLookupRef.current.get(objectId);
    if (previousLookup && Date.now() - previousLookup.attemptedAt < 10_000) {
      return previousLookup.promise;
    }
    const transport = objectTransportRef.current;
    const localIdentity = identityRef.current;
    if (!transport || !localIdentity) return null;
    const lookup = (async () => {
      const peers = transport.connectedPeers()
        .filter((peerId) => !blockedPeersRef.current.has(peerId))
        .slice(0, 4);
      let lastError: unknown;
      for (const peerId of peers) {
        try {
          const object = await findObject(
            localIdentity.id,
            peerId,
            objectId,
            transport,
            store,
            2,
            (request) => handleAcceptedDeleteRequest(request, false),
            (supplierPeerId, object) => observeValidatedObjectSupply(supplierPeerId, object, addLog, peerObservationIdentity)
          );
          if (object) return object;
        } catch (error) {
          lastError = error;
          addLog(`Ancestor FIND via ${peerId} failed for ${objectId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (lastError) {
        throw new Error(`Ancestor retrieval failed for ${objectId}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
      }
      return null;
    })();
    postParentLookupRef.current.set(objectId, { attemptedAt: Date.now(), promise: lookup });
    while (postParentLookupRef.current.size > 256) {
      const oldestObjectId = postParentLookupRef.current.keys().next().value;
      if (oldestObjectId === undefined) break;
      postParentLookupRef.current.delete(oldestObjectId);
    }
    return lookup;
  };

  const handleAcceptedDeleteRequest = async (request: DistributedObject, propagateNow = true) => {
    const store = objectStoreRef.current;
    if (!store || !isDeletionAwareObjectStore(store)) {
      throw new Error('Deletion-aware object storage is unavailable');
    }
    const payload = request.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || typeof payload.target_object_id !== 'string') {
      throw new Error('Accepted Delete Request has no target object ID');
    }
    const targetObjectId = payload.target_object_id;
    deletedPostIdsRef.current.add(targetObjectId);
    postViewsRef.current = filterDeletedPostViews(postViewsRef.current, deletedPostIdsRef.current);
    setPostViews((previous) => filterDeletedPostViews(previous, deletedPostIdsRef.current));
    setDiscoveryPosts((previous) => filterDeletedPostViews(previous, deletedPostIdsRef.current));
    setDiscoveryReplyPosts((previous) => filterDeletedPostViews(previous, deletedPostIdsRef.current));
    setDiscoveryOnboardingPosts((previous) => filterDeletedPostViews(previous, deletedPostIdsRef.current));
    setDeletionTombstones(await store.queryDeletionTombstones());
    homeFeedInjectionCandidatesRef.current = {
      recommendations: homeFeedInjectionCandidatesRef.current.recommendations
        .filter((view) => view.object.object_id !== targetObjectId),
      discovery: homeFeedInjectionCandidatesRef.current.discovery
        .filter((view) => view.object.object_id !== targetObjectId)
    };
    await localPostMetadataStoreRef.current?.delete(targetObjectId);
    const outboxService = outboxServiceRef.current;
    if (outboxService) {
      await outboxService.enqueue(request);
      if (propagateNow) await outboxService.flush();
    }
    await refreshObjectStore();
  };

  const notifyNewlyAcceptedObject = async (object: DistributedObject) => {
    const deferDmNotification = () => {
      if (deferredDmNotificationIdsRef.current.has(object.object_id)) return;
      if (deferredDmNotificationIdsRef.current.size >= MAX_DEFERRED_DM_NOTIFICATION_IDS) {
        const oldestId = deferredDmNotificationIdsRef.current.values().next().value;
        if (oldestId) deferredDmNotificationIdsRef.current.delete(oldestId);
      }
      deferredDmNotificationIdsRef.current.add(object.object_id);
    };
    const isDirectMessage = object.object_type === 'mycelium.dm';
    if (isDirectMessage && !webPushNotificationPreferencesRef.current.directMessages) {
      deferredDmNotificationIdsRef.current.delete(object.object_id);
      return;
    }

    const localIdentity = identityRef.current;
    const store = objectStoreRef.current;
    if (!localIdentity || !store) {
      if (isDirectMessage) deferDmNotification();
      return;
    }

    try {
      const authorContact = contactsRef.current.find((contact) =>
        contact.publicKey === object.author || contact.fingerprint === object.author
      );
      const authorFingerprint = authorContact?.fingerprint
        ?? (isValidPeerFingerprint(object.author) ? object.author : await deriveFingerprint(object.author));
      if (blockedPeersRef.current.has(object.author)
        || blockedPeersRef.current.has(authorFingerprint)) return;
      const followedAuthorKeys = new Set(contactsRef.current
        .filter((contact) => contact.followed)
        .flatMap((contact) => [contact.publicKey, contact.fingerprint]));
      const classification = await classifyNewlyAcceptedObjectNotification(object, {
        identity: localIdentity,
        followedAuthorKeys,
        store,
        resolveSenderEncryptionKey: (author) => {
          const contact = contactsRef.current.find((candidate) => candidate.publicKey === author);
          return contact ? getContactEncryptionKey(contact) : null;
        },
        isTombstoned: async (objectId) => (
          isDeletionAwareObjectStore(store) && Boolean(await store.getDeletionTombstone(objectId))
        )
      });
      if (!classification) {
        deferredDmNotificationIdsRef.current.delete(object.object_id);
        return;
      }
      if (!('category' in classification)) {
        deferDmNotification();
        return;
      }
      deferredDmNotificationIdsRef.current.delete(object.object_id);
      if (!webPushNotificationPreferencesRef.current[classification.category]
        || typeof Notification === 'undefined' || Notification.permission !== 'granted'
        || !('serviceWorker' in navigator)) return;

      const registration = await navigator.serviceWorker.ready;
      await showWebPushNotificationOnce(registration, classification.category, classification.dedupeId, localStorage);
    } catch {
      addLog('A verified-object notification could not be displayed');
    }
  };
  const notifyNewlyAcceptedObjectRef = useRef(notifyNewlyAcceptedObject);
  notifyNewlyAcceptedObjectRef.current = notifyNewlyAcceptedObject;

  useEffect(() => {
    const store = objectStoreRef.current;
    if (!identity || !store || deferredDmNotificationIdsRef.current.size === 0) return;
    const retryDeferredNotifications = async () => {
      for (const objectId of [...deferredDmNotificationIdsRef.current]) {
        if (processingDeferredDmNotificationIdsRef.current.has(objectId)) continue;
        processingDeferredDmNotificationIdsRef.current.add(objectId);
        try {
          const object = await store.get(objectId);
          if (!object || object.object_type !== 'mycelium.dm') {
            deferredDmNotificationIdsRef.current.delete(objectId);
          } else {
            await notifyNewlyAcceptedObjectRef.current(object);
          }
        } catch (error) {
          addLog(`Deferred direct-message notification retry failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          processingDeferredDmNotificationIdsRef.current.delete(objectId);
        }
      }
    };
    void retryDeferredNotifications();
  }, [identity, contacts, webPushNotificationPreferences]);

  const setFindRequestRoute = (
    requestId: string,
    upstreamPeer: string,
    expiresAt: number,
    childPeer?: string
  ) => {
    deleteFindRequestRoute(requestId);
    const route: {
      upstreamPeer: string;
      expiresAt: number;
      childPeer?: string;
      failureTimeout?: number;
    } = { upstreamPeer, expiresAt, ...(childPeer ? { childPeer } : {}) };
    findRequestRouteRef.current.set(requestId, route);
    if (childPeer) {
      route.failureTimeout = window.setTimeout(() => {
        if (findRequestRouteRef.current.get(requestId) !== route) return;
        findRequestRouteRef.current.delete(requestId);
        route.failureTimeout = undefined;
        void recordFindForwarding(requestId, upstreamPeer, childPeer, 'failed')
          .catch((error: unknown) => addLog(`Failed to record FIND forwarding timeout: ${error instanceof Error ? error.message : String(error)}`));
      }, Math.max(0, expiresAt - Date.now()));
    }
  };

  const clearFindRequestRouteFailureTimeout = (requestId: string, childPeer: string) => {
    const route = findRequestRouteRef.current.get(requestId);
    if (route?.childPeer !== childPeer || route.failureTimeout === undefined) return;
    window.clearTimeout(route.failureTimeout);
    route.failureTimeout = undefined;
  };

  const deleteFindRequestRoute = (requestId: string) => {
    const route = findRequestRouteRef.current.get(requestId);
    if (route?.failureTimeout !== undefined) window.clearTimeout(route.failureTimeout);
    findRequestRouteRef.current.delete(requestId);
  };

  const sendDmDeliveryAcknowledgement = async (
    peerId: string,
    object: DistributedObject,
    sourceManager?: object
  ) => {
    const localIdentity = identityRef.current;
    const store = objectStoreRef.current;
    const transport = objectTransportRef.current;
    const manager = sourceManager as PeerConnectionManager | undefined;
    if (!localIdentity || !store || !transport
      || object.object_type !== 'mycelium.dm'
      || object.recipient !== localIdentity.publicKey
      || !await validateObject(object)
      || !await store.get(object.object_id)
      || !manager
      || peerManagersRef.current[peerId] !== manager
      || !authenticatedPeerManagersRef.current.has(manager)
      || !manager.isDataChannelOpen()
      || !transport.connectedPeers().includes(peerId)) return;

    const authenticatedPublicKey = authenticatedPeerPublicKeysRef.current.get(manager);
    if (!authenticatedPublicKey
      || !publicKeysMatchByteForByte(authenticatedPublicKey, object.author)
      || await deriveFingerprint(authenticatedPublicKey) !== peerId) return;

    try {
      const receipt = await buildDmDeliveryAckPacket(
        localIdentity.id,
        peerId,
        object,
        (unsigned) => signString(localIdentity.privateKey, canonicalize(unsigned))
      );
      await transport.send(peerId, receipt);
      addLog('DM delivery acknowledgement sent');
    } catch (error) {
      addLog('DM delivery acknowledgement failed: ' + (error instanceof Error ? error.message : String(error)));
    }
  };

  const handleObjectPacket = async (peerId: string, packet: ObjectPacket, sourceManager?: object) => {
    const store = objectStoreRef.current;
    if (!store) return;
    const now = Date.now();
    for (const [requestId, route] of findRequestRouteRef.current.entries()) {
      if (route.expiresAt <= now) {
        addLog(`PHASE6 ROUTE CLEANUP requestId=${requestId} upstream=${route.upstreamPeer} expiresAt=${route.expiresAt} now=${now}`);
        if (route.childPeer) {
          void recordFindForwarding(requestId, route.upstreamPeer, route.childPeer, 'failed')
            .catch((error: unknown) => addLog(`Failed to record FIND forwarding timeout: ${error instanceof Error ? error.message : String(error)}`));
        }
        deleteFindRequestRoute(requestId);
      }
    }
    for (const [seenRequestId, expiresAt] of findRequestCacheRef.current.entries()) {
      if (expiresAt <= now) {
        addLog(`PHASE6 CACHE CLEANUP requestId=${seenRequestId} expiresAt=${expiresAt} now=${now}`);
        findRequestCacheRef.current.delete(seenRequestId);
      }
    }
    if (packet.type === 'DM_DELIVERY_ACK') {
      const localIdentity = identityRef.current;
      const manager = sourceManager as PeerConnectionManager | undefined;
      const remotePublicKey = manager ? authenticatedPeerPublicKeysRef.current.get(manager) : undefined;
      if (!localIdentity || !manager || !remotePublicKey
        || peerManagersRef.current[peerId] !== manager
        || !authenticatedPeerManagersRef.current.has(manager)
        || !manager.isDataChannelOpen()) return;
      const objectId = packet.payload?.object_id;
      if (typeof objectId !== 'string' || !/^[0-9a-f]{64}$/.test(objectId)) return;
      const original = await store.get(objectId);
      if (!original
        || original.object_type !== 'mycelium.dm'
        || original.author !== localIdentity.publicKey
        || original.recipient !== remotePublicKey) return;
      const valid = await verifyDmDeliveryAck(packet, {
        peerId,
        localPeerId: localIdentity.id,
        remotePublicKey,
        object: original
      });
      if (!valid) {
        addLog('Rejected invalid DM delivery acknowledgement from ' + peerId);
        return;
      }
      const acknowledged = await outboxServiceRef.current?.acknowledge(objectId, peerId, new Date(packet.timestamp));
      if (acknowledged) {
        addLog('DM delivered acknowledgement received');
        void refreshObjectStore();
      }
      return;
    }
    if (packet.type === 'FIND') {
      if (packet.payload.author_connected !== undefined
        && typeof packet.payload.author_connected !== 'boolean') {
        addLog(`Rejected FIND with invalid author connection filter: requestId=${packet.payload.requestId}`);
        return;
      }
      const hasRecipientField = Object.prototype.hasOwnProperty.call(packet.payload, 'recipient');
      if (hasRecipientField && (typeof packet.payload.recipient !== 'string' || packet.payload.recipient.trim().length === 0)) {
        addLog(`Rejected FIND with invalid recipient: requestId=${packet.payload.requestId}`);
        return;
      }
      const parsedQueryFields = getFindQueryCriteria(packet);
      const queryFields = parsedQueryFields ?? {};
      const isPhase7Query = parsedQueryFields !== null;
      if (isPhase7Query) {
        addLog(`PHASE7 QUERY RECEIVED requestId=${packet.payload.requestId} peer=${peerId} author=${queryFields.author ?? 'unknown'} lower=${queryFields.created_after ?? 'none'} upper=${queryFields.created_before ?? 'none'}`);
      }
      addLog(`FIND ${String(packet.payload.requestId).slice(0, 12)} received`);
      const requestedObjectIds = getFindObjectIds(packet);
      if (requestedObjectIds && (requestedObjectIds.length > 1 || isPhase7Query)) {
        if (suppressPhase6FindResponsesRef.current) {
          addLog(`PHASE 6 FIND response suppressed for deterministic partial test: requestId=${packet.payload.requestId}`);
          return;
        }
        const requestId = packet.payload.requestId;
        const expiresAt = packet.payload.expiresAt;
        const expiresAtMs = Date.parse(expiresAt);
        if (!requestId || Number.isNaN(expiresAtMs) || now >= expiresAtMs || findRequestCacheRef.current.has(requestId)) return;
        findRequestCacheRef.current.set(requestId, expiresAtMs);
        const localQuery = buildLocalQueryCriteria(queryFields);
        const localPage = !isPhase7Query
          ? { objects: (await Promise.all(requestedObjectIds.map(async (objectId) => {
            const object = await store.get(objectId);
            return object && await validateObject(object) ? object : null;
          }))).filter((object): object is NonNullable<typeof object> => object !== null), hasMore: false }
          : queryFields.author_connected !== undefined && queryFields.object_type === IDENTITY_OBJECT_TYPE
            ? await findLatestIdentityObjectsByConnectionQuery(
              store,
              localQuery,
              getAuthenticatedConnectedPeerIds
            )
            : await findObjectsByFindQueryPage(
              store,
              localQuery,
              queryFields.author_connected === undefined
                ? undefined
                : getAuthenticatedConnectedAuthors()
            );
        const localObjects = localPage.objects;
        const connectedPeers = objectTransportRef.current?.connectedPeers() ?? [];
        const nextPeers = selectFindPeers(connectedPeers, peerId, identityRef.current?.id ?? '', 2);
        const aggregationStartedAt = Date.now();
        addLog(`requested: ${requestedObjectIds.length} objects`);
        addLog(`local results: ${localObjects.length}`);
        addLog(`children selected: ${nextPeers.join(', ') || 'none'}`);
        addLog(`upstream recorded: ${peerId}`);
        const forwardedChildren = new Set<string>();
        let aggregation: FindAggregation;
        aggregation = new FindAggregation(requestedObjectIds, expiresAtMs, async (objects, reason, aggregatedHasMore) => {
          try {
            for (const childPeerId of forwardedChildren) {
              void recordFindForwarding(requestId, peerId, childPeerId, 'failed')
                .catch((error: unknown) => addLog(`Failed to record FIND forwarding timeout: ${error instanceof Error ? error.message : String(error)}`));
            }
            const transport = objectTransportRef.current;
            if (!transport || !transport.connectedPeers().includes(peerId)) return;
            const responsePage = await prepareFindQueryPage(objects, queryFields);
            const responseObjects = responsePage.objects;
            const responseHasMore = aggregatedHasMore || responsePage.hasMore;
            const responseComplete = reason === 'all-objects-found' || aggregation.allChildrenResponded();
            addLog('aggregate complete');
            addLog(`reason: ${reason}`);
            addLog(`returning: ${responseObjects.length} objects`);
            addLog(`elapsed: ${Date.now() - aggregationStartedAt}ms`);
            addLog(`PHASE6 AGG COMPLETE callback requestId=${requestId} reason=${reason} objects=${responseObjects.length} upstream=${peerId}`);
            const response = await buildFindResponseObjectsPacket(
              identityRef.current?.id ?? 'unknown',
              peerId,
              requestId,
              responseObjects,
              undefined,
              typeof packet.payload.origin === 'string' ? packet.payload.origin : packet.sender,
              expiresAt,
              responseComplete,
              queryFields.order === 'created_at_desc' && queryFields.limit !== undefined
                ? aggregation.allChildrenSupportPagination()
                : undefined,
              responseHasMore
            );
            if (!await sendFindPacketToConnectedPeer(transport, peerId, response)) return;
            addLog(`aggregate sent upstream to ${peerId}`);
          } finally {
            addLog(`PHASE6 AGG CLEANUP BEFORE DELETE requestId=${requestId} aggregationPresent=${findAggregationRef.current.has(requestId)} routePresent=${findRequestRouteRef.current.has(requestId)} cachePresent=${findRequestCacheRef.current.has(requestId)}`);
            if (findAggregationRef.current.get(requestId)?.aggregation === aggregation) {
              findAggregationRef.current.delete(requestId);
            }
            deleteFindRequestRoute(requestId);
            findRequestCacheRef.current.delete(requestId);
            addLog(`PHASE6 AGG CLEANUP AFTER DELETE requestId=${requestId} aggregationPresent=${findAggregationRef.current.has(requestId)} routePresent=${findRequestRouteRef.current.has(requestId)} cachePresent=${findRequestCacheRef.current.has(requestId)}`);
          }
        }, undefined, isPhase7Query, queryFields.order === 'created_at_desc' && queryFields.limit !== undefined);
        findAggregationRef.current.set(requestId, {
          aggregation,
          requestedObjectIds: new Set(requestedObjectIds),
          upstreamPeer: peerId,
          origin: typeof packet.payload.origin === 'string' ? packet.payload.origin : packet.sender,
          expiresAt
        });
        setFindRequestRoute(requestId, peerId, expiresAtMs);
        addLog(`PHASE 6 aggregation state created: requestId=${requestId} upstream=${peerId} requested=${requestedObjectIds.length}`);
        addLog(`PHASE6 AGG CREATED local=${identityRef.current?.id ?? 'unknown'} requestId=${requestId} upstream=${peerId} children=${nextPeers.join(',') || 'none'} requested=${requestedObjectIds.length} localHits=${localObjects.length}`);
        addLog(`PHASE6 AGG STORED requestId=${requestId} aggregationPresent=${findAggregationRef.current.has(requestId)} routePresent=${findRequestRouteRef.current.has(requestId)} cachePresent=${findRequestCacheRef.current.has(requestId)}`);
        for (const nextPeer of nextPeers) aggregation.addChild(nextPeer);
        aggregation.addLocal(localObjects, localPage.hasMore);
        if (!aggregation.isComplete() && (isPhase7Query || requestedObjectIds.some((objectId) => !localObjects.some((object) => object.object_id === objectId))) && packet.payload.ttl > 0) {
          for (const nextPeer of nextPeers) {
            const origin = typeof packet.payload.origin === 'string' ? packet.payload.origin : packet.sender;
            const forwarded = await forwardFindRequestToChild(aggregation, nextPeer, async () => {
              const forwardedPacket = isPhase7Query
                ? await buildForwardedFindPacket(
                  queryFields,
                  requestId,
                  identityRef.current?.id ?? 'unknown',
                  nextPeer,
                  requestedObjectIds,
                  packet.payload.ttl - 1,
                  origin,
                  expiresAt
                )
                : await buildFindPacket(
                  identityRef.current?.id ?? 'unknown',
                  nextPeer,
                  requestedObjectIds,
                  undefined,
                  requestId,
                  packet.payload.ttl - 1,
                  origin,
                  expiresAt
                );
              const transport = objectTransportRef.current;
              if (!transport || !transport.connectedPeers().includes(nextPeer)) {
                throw new Error('FIND child is unavailable');
              }
              await transport.send(nextPeer, forwardedPacket);
            });
            if (forwarded) forwardedChildren.add(nextPeer);
            void recordFindForwarding(requestId, peerId, nextPeer, forwarded ? 'pending' : 'failed')
              .catch((error: unknown) => addLog(`Failed to record FIND forwarding observation: ${error instanceof Error ? error.message : String(error)}`));
            if (forwarded) {
              addLog(`forwarded request to child ${nextPeer}: requestId=${requestId} ttl=${packet.payload.ttl - 1}`);
            } else {
              addLog(`child ${nextPeer} failed before response`);
            }
          }
        } else {
          for (const nextPeer of nextPeers) await aggregation.failChild(nextPeer);
        }
        return;
      }
      if (typeof packet.payload?.requestId === 'string' && typeof packet.payload?.expiresAt === 'string') {
        const expiresAtMs = Date.parse(packet.payload.expiresAt);
        if (!Number.isNaN(expiresAtMs) && now < expiresAtMs) {
          setFindRequestRoute(packet.payload.requestId, peerId, expiresAtMs);
        }
      }
      const handled = await respondToFindPacket(
        packet,
        store,
        async (response) => {
          addLog(`OBJECT FIND_RESPONSE generated: requestId=${response.payload.requestId} object=${response.payload.object ? 'present' : 'missing'} to=${peerId}`);
          const route = response.payload.requestId ? findRequestRouteRef.current.get(response.payload.requestId) : undefined;
          const aggregationState = response.payload.requestId ? findAggregationRef.current.get(response.payload.requestId) : undefined;
          if (route && route.upstreamPeer !== peerId && typeof response.payload.origin === 'string') {
              void recordFindForwarding(response.payload.requestId, route.upstreamPeer, peerId, 'responded')
                .catch((error: unknown) => addLog(`Failed to record FIND forwarding response: ${error instanceof Error ? error.message : String(error)}`));
              const relayed = await buildFindResponsePacket(
              identityRef.current?.id ?? 'unknown',
              route.upstreamPeer,
              response.payload.object_id,
              response.payload.requestId,
              response.payload.object,
              undefined,
              response.payload.origin,
              response.payload.expiresAt,
              response.payload.complete === true,
              response.payload.pagination_supported === true,
              response.payload.has_more
            );
            if (!shouldRetainFindRequestRoute(peerId, route, aggregationState)) {
              clearFindRequestRouteFailureTimeout(response.payload.requestId, peerId);
              deleteFindRequestRoute(response.payload.requestId);
            } else {
              addLog(`OBJECT FIND_RESPONSE route retained: requestId=${response.payload.requestId} sender=${peerId} remainingChildren=${aggregationState?.aggregation.pendingChildren().join(', ') || 'none'}`);
            }
            addLog(`OBJECT FIND_RESPONSE relayed: requestId=${response.payload.requestId} ${peerId} -> ${route.upstreamPeer}`);
            await objectTransportRef.current?.send(route.upstreamPeer, relayed);
            return;
          }
          const transport = objectTransportRef.current;
          if (!transport) throw new Error('Object transport is unavailable');
          await transport.send(peerId, response);
        },
        identityRef.current?.id ?? 'unknown',
        findRequestCacheRef.current,
        async ({ objectId, requestId, ttl, fromPeer, origin, expiresAt, query }) => {
          addLog(`OBJECT FIND local lookup missed: requestId=${requestId} object=${objectId} ttl=${ttl + 1}`);
          const connectedPeers = objectTransportRef.current?.connectedPeers() ?? [];
          const nextPeers = connectedPeers.filter((candidate) => candidate !== fromPeer && candidate !== identityRef.current?.id);
          if (nextPeers.length === 0) {
            const emptyResponse = await buildFindResponsePacket(
              identityRef.current?.id ?? 'unknown',
              fromPeer,
              objectId,
              requestId,
              undefined,
              undefined,
              origin,
              expiresAt,
              true,
              query?.order === 'created_at_desc' && query.limit !== undefined ? true : undefined,
              query?.order === 'created_at_desc' && query.limit !== undefined ? false : undefined
            );
            deleteFindRequestRoute(requestId);
            await objectTransportRef.current?.send(fromPeer, emptyResponse);
            return;
          }
          const nextPeer = nextPeers[0];
          const forwardedPacket = await buildFindPacket(
            identityRef.current?.id ?? 'unknown',
            nextPeer,
            query ? [] : objectId,
            undefined,
            requestId,
            ttl,
            origin,
            expiresAt,
            query
          );
          setFindRequestRoute(requestId, fromPeer, Date.parse(expiresAt), nextPeer);
          addLog(`OBJECT FIND forwarded: requestId=${requestId} ${fromPeer} -> ${nextPeer} ttl=${ttl} expiresAt=${expiresAt}`);
          try {
            await objectTransportRef.current?.send(nextPeer, forwardedPacket);
            void recordFindForwarding(requestId, fromPeer, nextPeer, 'pending')
              .catch((error: unknown) => addLog(`Failed to record FIND forwarding observation: ${error instanceof Error ? error.message : String(error)}`));
          } catch (error) {
            void recordFindForwarding(requestId, fromPeer, nextPeer, 'failed')
              .catch((recordError: unknown) => addLog(`Failed to record FIND forwarding failure: ${recordError instanceof Error ? recordError.message : String(recordError)}`));
            deleteFindRequestRoute(requestId);
            findRequestCacheRef.current.delete(requestId);
            throw error;
          }
        }
      );
      addLog(`${handled ? 'Handled' : 'Rejected'} generic FIND from ${peerId}`);
      if (!handled) addLog(`OBJECT FIND suppressed or expired: requestId=${packet.payload.requestId}`);
      return;
    }
    if (packet.type === 'FIND_RESPONSE') {
      const requestId = typeof packet.payload?.requestId === 'string' ? packet.payload.requestId : null;
      const aggregationState = requestId ? findAggregationRef.current.get(requestId) : undefined;
      const route = requestId ? findRequestRouteRef.current.get(requestId) : undefined;
      addLog(`FIND_RESPONSE received: requestId=${requestId ?? 'unknown'} aggregationState=${aggregationState ? 'present' : 'absent'} route=${route?.upstreamPeer ?? 'none'} routePresent=${Boolean(route)}`);
      if (aggregationState) {
        if (peerId !== aggregationState.upstreamPeer && aggregationState.aggregation.hasChild(peerId)) {
          const validatedObjects = await validateFindResponseObjects(packet, requestId!, aggregationState.requestedObjectIds);
          const objects = await filterTombstonedObjects(validatedObjects, store);
          void recordFindForwarding(requestId!, aggregationState.upstreamPeer, peerId, 'responded')
            .catch((error: unknown) => addLog(`Failed to record FIND forwarding response: ${error instanceof Error ? error.message : String(error)}`));
          const queryFields = packet.payload as { object_type?: string; author?: string; created_after?: string; created_before?: string; page_before?: { created_at: string; object_id: string }; since?: string; limit?: number; order?: 'created_at_desc' };
          const isPhase7Query = Boolean(queryFields.object_type || queryFields.author || queryFields.created_after || queryFields.created_before || queryFields.page_before || queryFields.since || queryFields.limit !== undefined || queryFields.order);
          if (isPhase7Query) {
            addLog(`PHASE7 CHILD RESPONSE requestId=${requestId} from=${peerId} objects=${objects.map((object) => object.object_id).join(', ') || 'none'} aggregate=${aggregationState.aggregation.aggregateSize() + objects.length}`);
          }
          addLog(`child ${peerId} response received`);
          addLog(`objects: ${objects.length}`);
          addLog(`PHASE6 CHILD RESPONSE local=${identityRef.current?.id ?? 'unknown'} from=${peerId} requestId=${requestId} objects=${objects.length} pendingBefore=${aggregationState.aggregation.pendingChildren().join(', ') || 'none'}`);
          await aggregationState.aggregation.addChildObjects(
            peerId,
            objects,
            packet.payload.complete === true,
            packet.payload.pagination_supported === true && typeof packet.payload.has_more === 'boolean',
            packet.payload.has_more === true
          );
          aggregationState.aggregation.startGracePeriod();
          addLog(`PHASE6 AGG UPDATED local=${identityRef.current?.id ?? 'unknown'} requestId=${requestId} aggregate=${aggregationState.aggregation.aggregateSize()} pendingAfter=${aggregationState.aggregation.pendingChildren().join(', ') || 'none'}`);
          addLog(`aggregate: ${aggregationState.aggregation.aggregateSize()} unique objects`);
          addLog(`children pending: ${aggregationState.aggregation.pendingChildren().join(', ') || 'none'}`);
        } else {
          addLog(`PHASE 6 FIND response ignored: requestId=${requestId} sender=${peerId} is not a selected child pending=${aggregationState.aggregation.pendingChildren().join(',') || 'none'}`);
        }
        return;
      }
      addLog(`PHASE6 RESPONSE PATH CHECK requestId=${requestId ?? 'unknown'} aggregationPresent=${Boolean(aggregationState)} routePresent=${Boolean(route)} routeUpstream=${route?.upstreamPeer ?? 'none'} sender=${peerId}`);
      addLog(`OBJECT FIND_RESPONSE received from ${peerId}: requestId=${requestId ?? 'unknown'} route=${route?.upstreamPeer ?? 'none'}`);
      if (route && route.upstreamPeer !== peerId) {
        clearFindRequestRouteFailureTimeout(requestId!, peerId);
        void recordFindForwarding(requestId!, route.upstreamPeer, peerId, 'responded')
          .catch((error: unknown) => addLog(`Failed to record FIND forwarding response: ${error instanceof Error ? error.message : String(error)}`));
        const shouldRetainRoute = shouldRetainFindRequestRoute(peerId, route, aggregationState);
        const childObjects = Array.isArray(packet.payload.objects)
          ? packet.payload.objects
          : packet.payload.object ? [packet.payload.object] : [];
        const relayObjects = await filterTombstonedObjects(childObjects, store);
        const relayed = Array.isArray(packet.payload.objects) && !packet.payload.object
          ? await buildFindResponseObjectsPacket(
            identityRef.current?.id ?? 'unknown',
            route.upstreamPeer,
            requestId!,
            relayObjects,
            undefined,
            typeof packet.payload.origin === 'string' ? packet.payload.origin : packet.sender,
            typeof packet.payload.expiresAt === 'string' ? packet.payload.expiresAt : undefined,
            packet.payload.complete === true,
            packet.payload.pagination_supported === true,
            packet.payload.has_more
          )
          : await buildFindResponsePacket(
            identityRef.current?.id ?? 'unknown',
            route.upstreamPeer,
            relayObjects[0]?.object_id ?? packet.payload.object_id,
            requestId!,
            relayObjects[0],
            undefined,
            typeof packet.payload.origin === 'string' ? packet.payload.origin : packet.sender,
            typeof packet.payload.expiresAt === 'string' ? packet.payload.expiresAt : undefined,
            packet.payload.complete === true,
            packet.payload.pagination_supported === true,
            packet.payload.has_more
          );
        if (!shouldRetainRoute) {
          deleteFindRequestRoute(requestId!);
        }
        addLog(`OBJECT FIND_RESPONSE relayed: requestId=${requestId} ${peerId} -> ${route.upstreamPeer}`);
        await objectTransportRef.current?.send(route.upstreamPeer, relayed);
      } else if (!route) {
        addLog(`OBJECT FIND_RESPONSE ignored: unknown requestId=${requestId ?? 'unknown'}`);
      }
      return;
    }
    const incomingDm = packet.type === 'OBJECT_STORE'
      && packet.payload.object.object_type === 'mycelium.dm'
      ? packet.payload.object
      : null;
    const incomingPost = packet.type === 'OBJECT_STORE' && packet.payload.object.object_type === 'mycelium.post'
      ? packet.payload.object
      : null;
    const validIncomingPost = incomingPost ? await validateObject(incomingPost) : false;
    const stored = await receiveObjectPacket(packet, store);
    if (incomingDm) {
      await sendDmDeliveryAcknowledgement(peerId, incomingDm, sourceManager);
    }
    if (packet.type === 'OBJECT_STORE' && stored) {
      observeValidatedObjectSupply(peerId, packet.payload.object, addLog, peerObservationIdentity);
    }
    if (packet.type === 'OBJECT_STORE' && packet.payload.object.object_type === IDENTITY_OBJECT_TYPE) {
      await updateContactFromIdentityObject(
        packet.payload.object as IdentityObject,
        sourceManager ? { peerId, manager: sourceManager } : undefined
      );
    }
    if (stored && packet.type === 'OBJECT_STORE' && isDeleteRequest(packet.payload.object)) {
      await handleAcceptedDeleteRequest(packet.payload.object);
    }
    if (stored && validIncomingPost && incomingPost) {
      const authorFingerprint = await resolvePostAuthorFingerprint(incomingPost.author);
      recordNewEligibleHomePosts([
        createLocalPostView(incomingPost as PostObject, authorFingerprint, { source: 'peer' })
      ]);
    }
    if (validIncomingPost && incomingPost) {
      await cachePostChain(incomingPost);
    }
    addLog(`${stored ? 'Stored' : 'Rejected'} generic object from ${peerId}`);
    if (stored && packet.type === 'OBJECT_STORE') {
      inboxServiceRef.current?.notifyObjectStored(packet.payload.object);
      if (!isDeleteRequest(packet.payload.object)) void notifyNewlyAcceptedObject(packet.payload.object);
      if (packet.payload.object.object_type === 'mycelium.reply' || packet.payload.object.object_type === 'mycelium.post') {
        void replyUnread.discover([packet.payload.object]);
      }
      setObjectTestStatus(`Received and stored ${packet.payload.object.object_id} from ${peerId}`);
      void refreshObjectStore();
    }
  };

  const refreshObjectStore = async () => {
    const objects = await objectStoreRef.current?.query();
    setObjectStoreObjects((objects ?? []) as Array<{ object_id: string; object_type: string; author: string; created_at: string; payload: unknown }>);
  };

  useEffect(() => {
    const transport = objectTransportRef.current;
    if (!transport) return;
    return transport.onPacket((peerId, packet, sourceManager) => {
      void handleObjectPacket(peerId, packet, sourceManager).catch((error: unknown) => {
        addLog(`Failed to process object packet from ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
      });
    });
  }, []);

  // Signed posts store the author's raw public key; resolve it to the short fingerprint used for contact matching.
  const resolvePostAuthorFingerprint = async (author: string): Promise<string> => {
    if (identityRef.current && (author === identityRef.current.id || author === identityRef.current.publicKey)) {
      return identityRef.current.id;
    }
    const knownContact = contactsRef.current.find((contact) => contact.fingerprint === author || contact.publicKey === author);
    if (knownContact) return knownContact.fingerprint;
    if (isValidPeerFingerprint(author)) return author;
    try {
      return await deriveFingerprint(author);
    } catch {
      return author;
    }
  };

  const replyUnread = useReplyUnreadController({
    store: objectStoreRef.current,
    identityId: identity?.id ?? null,
    myPublicKey: identity?.publicKey ?? null,
    resolveAuthorFingerprint: resolvePostAuthorFingerprint,
    onError: (error) => addLog(error instanceof Error ? error.message : String(error))
  });

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    let disposed = false;

    const acknowledge = (source: MessageEventSource | null, ids: string[]) => {
      if (ids.length === 0) return;
      const message = { type: 'MYCELIUM_PUSH_ACK_V1', ids };
      try {
        if (source && 'postMessage' in source) {
          source.postMessage(message);
        } else {
          navigator.serviceWorker.controller?.postMessage(message);
        }
      } catch {
        return;
      }
    };

    const processItem = async (id: string, value: unknown): Promise<boolean> => {
      const envelope = parseIncomingWebPushEnvelope(value);
      if (!envelope || envelopeObjectId(envelope) !== id) return true;
      const store = objectStoreRef.current;
      const localIdentity = identityRef.current;
      if (!store || !localIdentity) return false;

      if (envelope.type === 'object') {
        if (!(await validateObject(envelope.object))) return false;
        const packet = await buildObjectStorePacket(localIdentity.id, localIdentity.id, envelope.object);
        await handleObjectPacket('web-push', packet);
        const stored = await store.get(id);
        return stored !== null
          || (isDeletionAwareObjectStore(store) && Boolean(await store.getDeletionTombstone(id)));
      }

      const existing = await store.get(id);
      if (existing && await validateObject(existing)) return true;
      if (isDeletionAwareObjectStore(store) && await store.getDeletionTombstone(id)) return true;

      const transport = objectTransportRef.current;
      const peers = transport?.connectedPeers()
        .filter((peerId) => !blockedPeersRef.current.has(peerId))
        .slice(0, 4) ?? [];
      for (const peerId of peers) {
        if (!transport) break;
        try {
          const found = await findObject(
            localIdentity.id,
            peerId,
            id,
            transport,
            store,
            2,
            (request) => handleAcceptedDeleteRequest(request, false),
            (supplierPeerId, object) => observeValidatedObjectSupply(supplierPeerId, object, addLog, peerObservationIdentity)
          );
          if (!found) continue;
          if (found.object_type === 'mycelium.post' && await validateObject(found)) {
            const authorFingerprint = await resolvePostAuthorFingerprint(found.author);
            recordNewEligibleHomePosts([
              createLocalPostView(found as PostObject, authorFingerprint, { source: 'peer' })
            ]);
            await cachePostChain(found);
          }
          if (found.object_type === 'mycelium.dm') inboxServiceRef.current?.notifyObjectStored(found);
          if (!isDeleteRequest(found)) void notifyNewlyAcceptedObject(found);
          if (found.object_type === 'mycelium.reply' || found.object_type === 'mycelium.post') {
            void replyUnread.discover([found]);
          }
          await refreshObjectStore();
          return true;
        } catch {
          addLog('Web Push reference retrieval failed; it remains staged for a later attempt');
        }
      }
      return false;
    };

    const handleMessage = (event: MessageEvent<unknown>) => {
      const message = event.data;
      if (!message || typeof message !== 'object' || Array.isArray(message)) return;
      const messageType = (message as { type?: unknown }).type;
      if (messageType === 'MYCELIUM_PUSH_WAKE_V1') {
        const flush = requestPushOutboxFlush();
        if (flush) void flush.catch(() => addLog('Opportunistic outbox flush after Web Push failed'));
        return;
      }
      if (messageType !== WEB_PUSH_STAGED_MESSAGE_TYPE) return;
      const items = (message as { items?: unknown }).items;
      if (!Array.isArray(items) || items.length > WEB_PUSH_STAGING_MAX_ENTRIES) return;
      const source = event.source;
      void (async () => {
        const acknowledged: string[] = [];
        for (const item of items) {
          if (disposed || !item || typeof item !== 'object' || Array.isArray(item)) continue;
          const candidate = item as { id?: unknown; envelope?: unknown };
          if (typeof candidate.id !== 'string' || !/^[0-9a-f]{64}$/.test(candidate.id)) continue;
          const id = candidate.id;
          if (webPushProcessingIdsRef.current.has(id)) continue;
          webPushProcessingIdsRef.current.add(id);
          try {
            if (await processItem(id, candidate.envelope)) acknowledged.push(id);
          } catch {
            addLog('Web Push staged item processing failed; it remains staged for a later attempt');
          } finally {
            webPushProcessingIdsRef.current.delete(id);
          }
        }
        acknowledge(source, acknowledged);
      })();
    };

    const requestDrain = () => {
      void navigator.serviceWorker.ready.then((registration) => {
        if (!disposed) {
          (navigator.serviceWorker.controller ?? registration.active)?.postMessage({
            type: 'MYCELIUM_PUSH_DRAIN_V1'
          });
        }
      }).catch(() => {
        if (!disposed) addLog('Web Push staging is unavailable in this browser session');
      });
    };

    navigator.serviceWorker.addEventListener('message', handleMessage);
    window.addEventListener('focus', requestDrain);
    window.addEventListener('online', requestDrain);
    requestDrain();
    return () => {
      disposed = true;
      navigator.serviceWorker.removeEventListener('message', handleMessage);
      window.removeEventListener('focus', requestDrain);
      window.removeEventListener('online', requestDrain);
    };
  }, [identity?.id, connectedPeerIds.join(','), addLog, requestPushOutboxFlush]);

  const logPostChainResult = (postId: string, result: PostChainResult) => {
    if (result.complete && result.storageFailures.length === 0) {
      addLog(`POST ancestry complete for ${postId}: ${result.objects.length} canonical posts cached`);
      return;
    }
    addLog(`POST ancestry incomplete for ${postId}: reason=${result.stopReason}${result.missingObjectId ? ` missing=${result.missingObjectId}` : ''}${result.error ? ` error=${result.error}` : ''} cached=${result.objects.length} storageFailures=${result.storageFailures.length}`);
  };

  const cachePostChain = async (
    post: DistributedObject,
    source: LocalPostView['source'] = 'peer'
  ): Promise<PostChainResult> => {
    const store = objectStoreRef.current;
    if (!store) throw new Error('Object store is unavailable');
    const result = await ensurePostChainCached(post, store, resolvePostParentFromPeers);
    logPostChainResult(post.object_id, result);
    const metadataStore = localPostMetadataStoreRef.current;
    const views = await Promise.all(result.objects.map(async (object) => {
      const metadata = await metadataStore?.get(object.object_id);
      const fingerprint = metadata?.authorFingerprint ?? await resolvePostAuthorFingerprint(object.author);
      const view = createLocalPostView(object as PostObject, fingerprint, {
        source: metadata?.source ?? source,
        ...(metadata?.notInterested === undefined ? {} : { notInterested: metadata.notInterested }),
        ...(metadata?.hidden === undefined ? {} : { hidden: metadata.hidden })
      });
      if (metadataStore && !metadata) await metadataStore.put(localPostMetadata(view));
      return view;
    }));
    setPostViews((previous) => filterDeletedPostViews(views.reduce(upsertLocalPostView, previous), deletedPostIdsRef.current));
    return result;
  };

  const generatedDisplayName = useMemo(() => identity ? fingerprintToHumanName(identity.id) : 'Me', [identity]);

  const getLocalDisplayName = () => myProfile.displayName.trim() || generatedDisplayName || 'Me';

  const buildPeerMetadata = async (peerId: string, followingOverride?: boolean) => {
    const p = myProfileRef.current;
    const id = identityRef.current;
    if (!id) throw new Error('Local identity is unavailable.');
    if (await deriveFingerprint(id.publicKey) !== id.id) {
      throw new Error('Local identity peer ID does not match its public key.');
    }
    const fallbackName = fingerprintToHumanName(id.id);
    const webPush = await webPushManager.getPublishedCapability();
    const metadata = {
      author: id.id,
      publicKey: id.publicKey,
      displayName: p.displayName.trim() || fallbackName || 'Me',
      following: followingOverride ?? contactsRef.current.find((c) => c.fingerprint === peerId)?.followed ?? false,
      timestamp: new Date().toISOString(),
      bio: p.bio.trim() || `Peer id: ${id.id}`,
      tags: [],
      ...(webPush ? { webPush } : {})
    };
    const sequencedMetadata = await createSequencedPeerMetadata(metadata, nextLocalMetadataSequence);
    return id.encryptionPublicKey ? addEncryptionKeyBinding(sequencedMetadata, id) : sequencedMetadata;
  };

  const canPeerProfileDataForManager = (peerId: string, manager: object) => {
    const activeManager = peerManagersRef.current[peerId];
    const isActiveManager = activeManager !== undefined && manager === activeManager;
    return canExchangePeerProfileDataForSession(
      manager,
      activeManager,
      isActiveManager && externalPeerManagersRef.current.has(activeManager),
      isActiveManager && activeManager.isDataChannelOpen(),
      contactsRef.current.some((contact) => contact.fingerprint === peerId)
    );
  };

  const canExchangePublicIdentityProfileForManager = (peerId: string, manager: PeerConnectionManager) => {
    const activeManager = peerManagersRef.current[peerId];
    const isActiveManager = activeManager !== undefined && manager === activeManager;
    return canExchangePublicIdentityProfileForSession(
      manager,
      activeManager,
      isActiveManager && activeManager.isDataChannelOpen(),
      isActiveManager && authenticatedPeerManagersRef.current.has(activeManager)
        && (!externalPeerManagersRef.current.has(activeManager)
          || publicKeysMatchByteForByte(
            authenticatedPeerPublicKeysRef.current.get(activeManager) ?? '',
            activeManager.getExpectedRemotePublicKey() ?? ''
          ))
    );
  };

  const peerProfileSendModeForManager = (peerId: string, manager: PeerConnectionManager) => {
    const activeManager = peerManagersRef.current[peerId];
    const isActiveManager = activeManager !== undefined && manager === activeManager;
    return getPeerProfileSendMode(
      manager,
      activeManager,
      isActiveManager && externalPeerManagersRef.current.has(activeManager),
      isActiveManager && activeManager.isDataChannelOpen(),
      contactsRef.current.some((contact) => contact.fingerprint === peerId)
    );
  };

  const sendPeerMetadata = async (manager: PeerConnectionManager, peerId: string, followingOverride?: boolean) => {
    const initialMode = peerProfileSendModeForManager(peerId, manager);
    if (initialMode === 'none') return false;
    try {
      const sendFullProfile = async () => {
        const metadata = await buildPeerMetadata(peerId, followingOverride);
        if (peerProfileSendModeForManager(peerId, manager) !== 'full') return false;
        manager.sendMetadata(metadata);
        return true;
      };
      if (initialMode === 'full') return await sendFullProfile();

      const localIdentity = identityRef.current;
      if (!localIdentity) throw new Error('Local identity is unavailable.');
      if (await deriveFingerprint(localIdentity.publicKey) !== localIdentity.id) {
        throw new Error('Local identity peer ID does not match its public key.');
      }
      const sequence = await nextLocalMetadataSequence();
      const currentMode = peerProfileSendModeForManager(peerId, manager);
      if (currentMode === 'full') return await sendFullProfile();
      if (currentMode !== 'authentication') return false;
      await manager.sendAuthenticationProfile(localIdentity.publicKey, sequence);
      return true;
    } catch (error) {
      addLog(`Profile metadata was not sent: ${describePeerMetadataPreparationFailure(error)}`);
      return false;
    }
  };

  const publishLocalIdentityProfile = async (
    localIdentity: IdentityRecord,
    profile: Pick<typeof myProfile, 'displayName' | 'bio' | 'profilePicture'>,
    replicate = true
  ): Promise<IdentityObject> => {
    const store = objectStoreRef.current;
    if (!store) throw new Error('Profile object storage is unavailable');
    const displayName = profile.displayName.trim() || fingerprintToHumanName(localIdentity.id);
    const bio = profile.bio.trim() || `Peer id: ${localIdentity.id}`;
    const existing = await getLatestIdentityObject(store, localIdentity.publicKey);
    const profilePicture = profile.profilePicture === undefined
      ? existing?.payload.profile_picture
      : profile.profilePicture ?? undefined;
    if (existing
      && existing.payload.display_name === displayName
      && existing.payload.bio === bio
      && existing.payload.encryption_public_key === localIdentity.encryptionPublicKey
      && JSON.stringify(existing.payload.profile_picture ?? null) === JSON.stringify(profilePicture ?? null)) {
      return existing;
    }

    const encryptionKeyBinding = await createEncryptionKeyBinding({
      publicKey: localIdentity.publicKey,
      privateKey: localIdentity.privateKey,
      encryptionPublicKey: localIdentity.encryptionPublicKey
    });
    const object = await createSignedIdentityObject({
      display_name: displayName,
      bio,
      encryption_public_key: localIdentity.encryptionPublicKey,
      encryption_key_binding: encryptionKeyBinding,
      ...(profilePicture ? { profile_picture: profilePicture } : {})
    }, createObjectIdentity({
      id: localIdentity.id,
      publicKey: localIdentity.publicKey,
      privateKey: localIdentity.privateKey
    }));
    await store.put(object);
    await publishIdentityProfileToDiscovery(object);

    if (replicate) {
      const transport = objectTransportRef.current;
      if (transport) {
        const signer: PacketSigner = (packet) => signString(localIdentity.privateKey, canonicalize(packet));
        await replicateObject(localIdentity.id, object, transport, signer, new Set(), addLog);
      }
    }
    addLog(`Stored signed profile object ${object.object_id} for ${localIdentity.id}`);
    return object;
  };

  const publishIdentityProfileToDiscovery = async (profile: IdentityObject) => {
    const socket = signallingSocketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      await publishObject(profile, socket);
      addLog(`Published signed identity profile ${profile.object_id} to discovery`);
    } catch (error) {
      addLog(`Failed to publish signed identity profile: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const validatePopularPeerProfiles = async (
    peers: PopularPeer[]
  ): Promise<PopularPeerWithIdentityProfile[]> => {
    const store = objectStoreRef.current;
    return Promise.all(peers.map(async (peer) => {
      if (!peer.identity_profile) {
        return { peer_id: peer.peer_id, activity_score: peer.activity_score };
      }
      if (!store) {
        addLog(`Could not validate popular peer profile for ${peer.peer_id}: object storage is unavailable`);
        return { peer_id: peer.peer_id, activity_score: peer.activity_score };
      }
      try {
        const profile = await storeRequestedIdentityProfile(store, peer.identity_profile, peer.peer_id);
        if (!profile) {
          addLog(`Rejected discovery profile for popular peer ${peer.peer_id}`);
          return { peer_id: peer.peer_id, activity_score: peer.activity_score };
        }
        return {
          peer_id: peer.peer_id,
          activity_score: peer.activity_score,
          identity_profile: profile
        };
      } catch (error) {
        addLog(`Failed to validate discovery profile for ${peer.peer_id}: ${error instanceof Error ? error.message : String(error)}`);
        return { peer_id: peer.peer_id, activity_score: peer.activity_score };
      }
    }));
  };

  const sendCachedIdentityProfiles = async (peerId: string, manager: PeerConnectionManager) => {
    const store = objectStoreRef.current;
    const transport = objectTransportRef.current;
    const localIdentity = identityRef.current;
    if (!store || !transport || !localIdentity
      || !canPeerProfileDataForManager(peerId, manager)
      || !transport.connectedPeers().includes(peerId)) return;
    const profiles = await getLatestIdentityObjects(store);
    if (profiles.length === 0 || !canPeerProfileDataForManager(peerId, manager)) return;
    const signer: PacketSigner = (packet) => signString(localIdentity.privateKey, canonicalize(packet));
    const profileTransport: ObjectTransport = {
      connectedPeers: () => canPeerProfileDataForManager(peerId, manager)
        ? transport.connectedPeers().filter((connectedPeer) => connectedPeer === peerId)
        : [],
      send: async (targetPeerId, packet) => {
        if (targetPeerId !== peerId || !canPeerProfileDataForManager(peerId, manager)) {
          throw new Error('Profile exchange session is no longer eligible');
        }
        await transport.send(targetPeerId, packet);
      },
      onPacket: transport.onPacket.bind(transport)
    };
    const sentCount = await sendObjectBatches(
      localIdentity.id,
      peerId,
      profiles,
      profileTransport,
      signer
    );
    addLog(`Exchanged ${sentCount} cached signed profile objects with ${peerId}`);
  };

  const updateContactFromIdentityObject = async (
    object: IdentityObject,
    sourceSession?: { peerId: string; manager: object }
  ) => {
    const mayUpdateContact = () => !sourceSession
      || canExchangePublicIdentityProfileForManager(sourceSession.peerId, sourceSession.manager as PeerConnectionManager);
    if (!mayUpdateContact()) return;
    if (!(await validateIdentityObject(object))) return;
    const store = objectStoreRef.current;
    const latest = store
      ? await getLatestIdentityObject(store, object.author)
      : object;
    if (!latest) return;

    const fingerprint = await deriveFingerprint(latest.author);
    if (!mayUpdateContact()) return;
    const previous = contactsRef.current.find((contact) =>
      contact.fingerprint === fingerprint || contact.publicKey === latest.author
    );
    const updated = contactWithIdentityProfile(previous, latest, fingerprint);
    const next = previous
      ? contactsRef.current.map((contact) => contact === previous ? updated : contact)
      : [...contactsRef.current, updated];
    contactsRef.current = next;
    setContacts(next);
    try {
      await saveContact(updated);
    } catch (error) {
      addLog(`Failed to persist signed profile for ${fingerprint}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const requestIdentityProfileIfMissing = async (
    peerId: string,
    manager: PeerConnectionManager,
    publicKey: string
  ) => {
    if (!canExchangePublicIdentityProfileForManager(peerId, manager)) return;
    const cachedContactProfile = contactsRef.current.find((contact) => contact.fingerprint === peerId)?.identityObject;
    if (cachedContactProfile
      && !isObjectExpired(cachedContactProfile)
      && await validateIdentityObject(cachedContactProfile)
      && cachedContactProfile.author === publicKey
      && await deriveFingerprint(cachedContactProfile.author) === peerId) {
      return;
    }
    const store = objectStoreRef.current;
    if (!store) return;
    const profile = await getLatestIdentityObject(store, publicKey);
    if (profile && await deriveFingerprint(profile.author) === peerId) {
      await updateContactFromIdentityObject(profile);
      return;
    }

    if (!canExchangePublicIdentityProfileForManager(peerId, manager)) return;
    try {
      if (await manager.requestIdentityProfile(createPacketId())) {
        addLog(`Requested signed identity profile from ${peerId}`);
      }
    } catch (error) {
      addLog(`Failed to request signed identity profile from ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const resolvePeerSignalIdentityObject = async (peerId: string): Promise<IdentityObject | null> => {
    const contact = contactsRef.current.find((candidate) => candidate.fingerprint === peerId);
    const store = objectStoreRef.current;
    const candidates: IdentityObject[] = [];
    if (store && contact?.publicKey && contact.publicKey !== peerId) {
      const latest = await getLatestIdentityObject(store, contact.publicKey);
      if (latest) candidates.push(latest);
    }
    if (store) candidates.push(...await getLatestIdentityObjects(store));
    if (contact?.identityObject) candidates.push(contact.identityObject);

    for (const candidate of candidates) {
      if (isObjectExpired(candidate)
        || !(await validateIdentityObject(candidate))
        || await deriveFingerprint(candidate.author) !== peerId) {
        continue;
      }
      return candidate;
    }
    return null;
  };

  const resolveLocalPeerSignalIdentity = async (localIdentity: IdentityRecord): Promise<PeerSignalIdentity> => {
    const store = objectStoreRef.current;
    if (!store) throw new Error('Local peer signalling identity is unavailable');
    const identityObject = await getLatestIdentityObject(store, localIdentity.publicKey);
    if (!identityObject
      || isObjectExpired(identityObject)
      || identityObject.author !== localIdentity.publicKey
      || identityObject.payload.encryption_public_key !== localIdentity.encryptionPublicKey
      || await deriveFingerprint(identityObject.author) !== localIdentity.id) {
      throw new Error('A valid local signed identity profile is unavailable for encrypted signalling');
    }
    return {
      identityObject,
      signingPrivateKey: localIdentity.privateKey,
      encryptionPrivateKey: localIdentity.encryptionPrivateKey
    };
  };

  const enqueueEncryptedPeerSignal = (
    message: PeerSignalMessage,
    socket?: WebSocket,
    expectedIdentity?: IdentityRecord
  ): Promise<void> => outgoingPeerSignalQueueRef.current.enqueue(async () => {
    const localIdentity = identityRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('Encrypted signalling send failed: WebSocket is not open');
    }
    if (!localIdentity || message.from !== localIdentity.id || blockedPeersRef.current.has(message.to)) {
      throw new Error('Encrypted signalling sender or recipient is unavailable');
    }
    if (expectedIdentity
      && (localIdentity.id !== expectedIdentity.id
        || localIdentity.privateKey !== expectedIdentity.privateKey
        || localIdentity.encryptionPrivateKey !== expectedIdentity.encryptionPrivateKey)) {
      throw new Error('Encrypted signalling send cancelled because the local identity changed');
    }
    const negotiationId = message.payload.negotiationId;
    if (typeof negotiationId !== 'string') {
      throw new Error('Encrypted signalling negotiation ID is missing');
    }
    const recipientIdentityObject = await resolvePeerSignalIdentityObject(message.to);
    if (!recipientIdentityObject) {
      throw new Error(`A valid signed identity profile is unavailable for ${message.to}`);
    }
    const sender = await resolveLocalPeerSignalIdentity(localIdentity);
    const envelope = await createPeerSignalEnvelope(
      sender,
      { identityObject: recipientIdentityObject },
      negotiationId,
      message.type,
      message.payload
    );
    const wireMessage: EncryptedPeerSignalMessage = {
      type: 'encrypted-signal',
      from: message.from,
      to: message.to,
      negotiationId,
      signalType: message.type,
      envelope
    };
    if (!isEncryptedPeerSignalMessage(wireMessage)) {
      throw new Error('Encrypted signalling wire message failed validation');
    }
    if (identityRef.current?.id !== localIdentity.id
      || identityRef.current.privateKey !== localIdentity.privateKey
      || identityRef.current.encryptionPrivateKey !== localIdentity.encryptionPrivateKey
      || socket.readyState !== WebSocket.OPEN) {
      throw new Error('Encrypted signalling send cancelled because the identity or WebSocket changed');
    }
    socket.send(JSON.stringify(wireMessage));
  });

  const handleIdentityProfileResponse = async (
    peerId: string,
    manager: PeerConnectionManager,
    candidate: unknown
  ) => {
    if (!canExchangePublicIdentityProfileForManager(peerId, manager)) return;
    if (candidate === null) {
      addLog(`Peer ${peerId} has no signed identity profile to share`);
      return;
    }
    const store = objectStoreRef.current;
    if (!store) {
      manager.allowIdentityProfileRequestRetry();
      addLog(`Cannot store signed identity profile from ${peerId}: object storage is unavailable`);
      return;
    }
    let profile: IdentityObject | null;
    try {
      profile = await storeRequestedIdentityProfile(store, candidate, peerId);
    } catch (error) {
      manager.allowIdentityProfileRequestRetry();
      throw error;
    }
    if (!profile) {
      manager.allowIdentityProfileRequestRetry();
      addLog(`Rejected signed identity profile from ${peerId}: invalid profile or signing author mismatch`);
      return;
    }
    await updateContactFromIdentityObject(profile, { peerId, manager });
    addLog(`Stored signed identity profile from ${peerId}`);
  };

  const getAuthenticatedConnectedPeerIds = () => {
    const transport = objectTransportRef.current;
    return (transport?.connectedPeers() ?? []).filter((peerId) => {
      const manager = peerManagersRef.current[peerId];
      return manager !== undefined
        && manager.isDataChannelOpen()
        && authenticatedPeerManagersRef.current.has(manager);
    });
  };

  const getAuthenticatedConnectedAuthors = () => collectAuthenticatedConnectedAuthors(
    authenticatedPeerAuthorsRef.current,
    peerManagersRef.current,
    authenticatedPeerManagersRef.current
  );

  const closeAndRemoveAuthenticatedPeerManager = (peerId: string, expected?: PeerConnectionManager) => {
    verifiedObservationIdentityCacheRef.current.delete(peerId);
    const manager = expected ?? peerManagersRef.current[peerId];
    if (manager) {
      removeAuthenticatedPeerAuthor(authenticatedPeerAuthorsRef.current, peerId, manager);
      authenticatedPeerManagersRef.current.delete(manager);
      externalPeerManagersRef.current.delete(manager);
    }
    if (activePeerAttemptsRef.current.has(peerId)) settlePeerRecoveryAttempt(peerId, false);
    return closeAndRemovePeerManager(peerManagersRef.current, peerId, expected);
  };

  const clearPeerOnlyBootstrapRetry = (peerId: string) => {
    const timer = peerOnlyBootstrapRetryTimersRef.current.get(peerId);
    if (timer !== undefined) window.clearTimeout(timer);
    peerOnlyBootstrapRetryTimersRef.current.delete(peerId);
    peerOnlyBootstrapRetryAttemptsRef.current.delete(peerId);
  };

  const schedulePeerOnlyBootstrapRetry = (peerId: string) => {
    if (serverUseModeRef.current !== 'peer-only'
      || !bootstrapCoordinatorRef.current
      || !bootstrapCandidateIdsRef.current.includes(peerId)
      || peerOnlyBootstrapRetryTimersRef.current.has(peerId)
      || peerManagersRef.current[peerId]?.isDataChannelOpen()) return;

    const attempt = peerOnlyBootstrapRetryAttemptsRef.current.get(peerId) ?? 0;
    const delayMs = Math.min(5 * 60_000, 5_000 * (2 ** Math.min(attempt, 6)));
    peerOnlyBootstrapRetryAttemptsRef.current.set(peerId, attempt + 1);
    addLog(`Peer-only bootstrap peer ${peerId} disconnected; retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt + 1})`);

    const timer = window.setTimeout(() => {
      peerOnlyBootstrapRetryTimersRef.current.delete(peerId);
      if (serverUseModeRef.current !== 'peer-only'
        || peerManagersRef.current[peerId]?.isDataChannelOpen()
        || objectTransportRef.current?.connectedPeers().includes(peerId)) return;
      const coordinator = bootstrapCoordinatorRef.current;
      if (!coordinator) return;
      void coordinator.refresh().then(() => {
        if (!objectTransportRef.current?.connectedPeers().includes(peerId)) {
          schedulePeerOnlyBootstrapRetry(peerId);
        }
      }).catch((error: unknown) => {
        addLog(`Peer-only bootstrap retry failed for ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
        schedulePeerOnlyBootstrapRetry(peerId);
      });
    }, delayMs);
    peerOnlyBootstrapRetryTimersRef.current.set(peerId, timer);
  };

  const refreshConnectedPeerProfiles = async () => {
    const connectedPeers = objectTransportRef.current?.connectedPeers() ?? [];
    await Promise.all(connectedPeers.map(async (peerId) => {
      const manager = peerManagersRef.current[peerId];
      if (!manager) return;
      try {
        await sendPeerMetadata(manager, peerId);
      } catch (error) {
        addLog(`Failed to refresh profile for ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
  };

  const handlePeerMetadata = async (
    peerId: string,
    metadata: PeerMetadata,
    manager: PeerConnectionManager
  ) => {
    if (peerManagersRef.current[peerId] !== manager || !manager.isDataChannelOpen()) return;
    const rawMetadataPublicKey = metadata?.publicKey;
    const expectedRemotePublicKey = manager.getExpectedRemotePublicKey();
    if (externalPeerManagersRef.current.has(manager)
      && (typeof rawMetadataPublicKey !== 'string'
        || !expectedRemotePublicKey
        || !publicKeysMatchByteForByte(rawMetadataPublicKey, expectedRemotePublicKey))) {
      addLog(`Rejected libp2p profile key that does not match the signed transport binding for ${peerId}`);
      return;
    }
    const metadataPublicKey = typeof metadata?.publicKey === 'string' && metadata.publicKey.trim()
      ? metadata.publicKey.trim()
      : undefined;
    if (!metadataPublicKey) return;
    authenticatedPeerManagersRef.current.add(manager);
    if (typeof rawMetadataPublicKey === 'string') {
      authenticatedPeerPublicKeysRef.current.set(manager, rawMetadataPublicKey);
    }
    recordAuthenticatedPeerAuthor(authenticatedPeerAuthorsRef.current, peerId, manager, metadataPublicKey);
    requestPeerIntroductionsRef.current?.(peerId, manager);
    if (!canExchangePublicIdentityProfileForManager(peerId, manager)) return;
    if (!onlinePeerDiscoveryStartedRef.current.has(manager)) {
      onlinePeerDiscoveryStartedRef.current.add(manager);
      void onlinePeerDiscoveryRef.current?.().catch((error: unknown) => {
        addLog(`Connected-peer FIND discovery failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      if (metadataPublicKey) {
        void requestIdentityProfileIfMissing(peerId, manager, metadataPublicKey)
          .catch((error: unknown) => addLog(`Failed to request signed identity profile from ${peerId}: ${error instanceof Error ? error.message : String(error)}`));
      }
      void syncFeedPeer(peerId);
    }
    if (!canPeerProfileDataForManager(peerId, manager)) return;

    const binding = metadata.encryptionKeyBinding;
    const verifiedEncryptionPublicKey = binding
      && binding.signing_public_key === metadataPublicKey
      && await verifyEncryptionKeyBinding(binding)
      ? binding.encryption_public_key
      : undefined;
    if (!canPeerProfileDataForManager(peerId, manager)) return;
    const result = await acceptPeerMetadata(
      metadataPublicKey,
      peerId,
      metadata.sequence,
      {
        authenticatedDisplayName: metadata.displayName,
        follower: metadata.following,
        webPush: metadata.webPush,
        ...(verifiedEncryptionPublicKey ? { verifiedEncryptionPublicKey } : {})
      }
    );
    if (result.status !== 'accepted') {
      if (result.status === 'storage-failure') {
        addLog('Authenticated profile metadata could not be persisted.');
      } else if (result.status === 'identity-mismatch' || result.status === 'invalid-input') {
        addLog('Authenticated profile metadata did not match the stored peer identity or expected format.');
      }
      return;
    }
    if (!canPeerProfileDataForManager(peerId, manager)) return;
    if (result.encryptionKeyChanged) {
      console.warn(`Peer encryption key changed for ${peerId}; keeping previously trusted key`);
    }
    if (recordAcceptedPeerMetadataSequence(
      acceptedPeerMetadataSequencesRef.current,
      metadataPublicKey,
      result.highestSequence
    )) {
      setContacts((previous) => {
        const next = mergeAcceptedPeerMetadataContact(
          previous,
          result,
          acceptedPeerMetadataSequencesRef.current
        );
        contactsRef.current = next;
        return next;
      });
    }
    addLog(`Received authenticated profile metadata revision ${result.highestSequence} from ${peerId}`);
  };

  const peerObservationIdentity = async (peerId: string): Promise<PeerIdentityEvidence> => {
    const manager = peerManagersRef.current[peerId];
    const resolveVerifiedIdentity = async (): Promise<Extract<PeerIdentityEvidence, { kind: 'verified' }> | null> => {
      try {
        const authenticatedAuthor = authenticatedPeerAuthorsRef.current.get(peerId);
        if (manager
          && authenticatedAuthor?.manager === manager
          && externalPeerManagersRef.current.has(manager)
          && authenticatedPeerManagersRef.current.has(manager)
          && manager.isDataChannelOpen()) {
          const expectedRemotePublicKey = manager.getExpectedRemotePublicKey();
          if (expectedRemotePublicKey
            && publicKeysMatchByteForByte(authenticatedAuthor.publicKey, expectedRemotePublicKey)
            && await deriveFingerprint(expectedRemotePublicKey) === peerId) {
            return { kind: 'verified', peerId, publicKey: expectedRemotePublicKey };
          }
        }

        const contact = contactsRef.current.find((candidate) => candidate.fingerprint === peerId);
        const identityObject = contact?.identityObject;
        if (contact
          && identityObject
          && identityObject.author === contact.publicKey
          && await validateIdentityObject(identityObject)
          && await deriveFingerprint(identityObject.author) === peerId) {
          return { kind: 'verified', peerId, publicKey: identityObject.author };
        }
        return null;
      } catch {
        return null;
      }
    };

    if (manager?.isDataChannelOpen()) {
      const cached = verifiedObservationIdentityCacheRef.current.get(peerId);
      if (cached?.manager === manager) {
        const identity = await cached.promise;
        if (identity) return identity;
        if (verifiedObservationIdentityCacheRef.current.get(peerId) === cached) {
          verifiedObservationIdentityCacheRef.current.delete(peerId);
        }
      } else {
        const entry = { manager, promise: resolveVerifiedIdentity() };
        verifiedObservationIdentityCacheRef.current.set(peerId, entry);
        const identity = await entry.promise;
        if (identity) return identity;
        if (verifiedObservationIdentityCacheRef.current.get(peerId) === entry) {
          verifiedObservationIdentityCacheRef.current.delete(peerId);
        }
      }
    } else {
      const identity = await resolveVerifiedIdentity();
      if (identity) return identity;
    }
    return { kind: 'session', peerId };
  };

  const addKnownPeer = async (peerId: string) => {
    if (!peerId || peerId === identity?.id || peerId === identity?.publicKey) return;
    if (blockedPeersRef.current.has(peerId)) {
      addLog(`Ignoring blocked peer from network: ${peerId}`);
      return;
    }
    if (!isValidPeerFingerprint(peerId)) {
      addLog(`Ignoring invalid peer id from network: ${peerId}`);
      return;
    }
    const existing = contactsRef.current.find((c) => c.fingerprint === peerId);
    if (existing) return;
    const connected = objectTransportRef.current?.connectedPeers().includes(peerId) ?? false;
    const connectedAt = connected ? new Date().toISOString() : undefined;
    const contact: Contact = {
      publicKey: peerId,
      fingerprint: peerId,
      addedAt: new Date().toISOString(),
      followed: false,
      follower: false,
      online: connected,
      connected,
      ...(connectedAt ? { lastSeen: connectedAt } : {})
    };
    await saveContact(contact);
    const nextContacts = dedupeContactsByFingerprint([...contactsRef.current, contact]);
    contactsRef.current = nextContacts;
    setContacts(nextContacts);
  };

  const clearPeerWaitingInterval = (peerId: string) => {
    const interval = waitingPeerIntervalsRef.current.get(peerId);
    if (interval !== undefined) {
      window.clearInterval(interval);
      waitingPeerIntervalsRef.current.delete(peerId);
    }
  };

  const clearPeerAttemptTimeout = (peerId: string) => {
    const timeout = peerAttemptTimeoutsRef.current.get(peerId);
    if (timeout !== undefined) {
      window.clearTimeout(timeout);
      peerAttemptTimeoutsRef.current.delete(peerId);
    }
    activePeerAttemptsRef.current.delete(peerId);
    peerAttemptObservationIdsRef.current.delete(peerId);
    peerCapacityRef.current?.release(peerId);
  };

  const recordPeerAttemptFailure = (peerId: string) => {
    const failureId = peerAttemptObservationIdsRef.current.get(peerId);
    if (!failureId) return;
    void recordConnectionFailure(peerId, failureId)
      .catch((error: unknown) => addLog(`Failed to record connection attempt failure for ${peerId}: ${error instanceof Error ? error.message : String(error)}`));
  };

  const settlePeerRecoveryAttempt = (peerId: string, connected: boolean) => {
    const resolve = peerRecoveryAttemptResolversRef.current.get(peerId);
    peerRecoveryAttemptResolversRef.current.delete(peerId);
    clearPeerAttemptTimeout(peerId);
    resolve?.(connected);
  };

  const clearPeerDisconnectedTimeout = (peerId: string) => {
    const timeout = peerDisconnectedTimeoutsRef.current.get(peerId);
    if (timeout !== undefined) {
      window.clearTimeout(timeout);
      peerDisconnectedTimeoutsRef.current.delete(peerId);
    }
  };

  const clearPeerElectionFallback = (peerId: string) => {
    const timeout = peerElectionFallbackTimersRef.current.get(peerId);
    if (timeout !== undefined) {
      window.clearTimeout(timeout);
      peerElectionFallbackTimersRef.current.delete(peerId);
    }
  };

  const startPeerElectionFallback = (peerId: string) => {
    if (peerElectionFallbackTimersRef.current.has(peerId)) return;
    peerElectionFallbackTimersRef.current.set(peerId, window.setTimeout(() => {
      peerElectionFallbackTimersRef.current.delete(peerId);
      const socket = signallingSocketRef.current;
      const localPeerId = identityRef.current?.id;
      if (!localPeerId || socket?.readyState !== WebSocket.OPEN) return;
      const manager = peerManagersRef.current[peerId];
      if (manager?.isDataChannelOpen()) return;
      clearPeerWaitingInterval(peerId);
      addLog(`Peer ${peerId} election wait timed out after 15 seconds; initiating fallback connection`);
      requestPeerOffer(peerId, manager, socket, true);
    }, 15_000));
  };

  const startPeerAttemptTimeout = (
    peerId: string,
    timeoutMs = 30_000,
    direction: 'inbound' | 'outbound' = 'outbound',
    allowBeyondPreferredTarget = false
  ) => {
    if (peerAttemptTimeoutsRef.current.has(peerId)) return true;
    if (!peerCapacityRef.current?.reserve(peerId, direction, allowBeyondPreferredTarget)) return false;
    if (objectTransportRef.current?.connectedPeers().includes(peerId)) return true;
    activePeerAttemptsRef.current.add(peerId);
    const attemptObservationId = newConnectionAttemptObservationId();
    peerAttemptObservationIdsRef.current.set(peerId, attemptObservationId);
    const timeout = window.setTimeout(() => {
      if (peerAttemptTimeoutsRef.current.get(peerId) !== timeout) return;
      peerAttemptTimeoutsRef.current.delete(peerId);
      activePeerAttemptsRef.current.delete(peerId);
      peerCapacityRef.current?.release(peerId);
      addLog(`Peer ${peerId} connection attempt timed out after ${Math.round(timeoutMs / 1000)} seconds`);
      recordPeerAttemptFailure(peerId);
      settlePeerRecoveryAttempt(peerId, false);
      const manager = peerManagersRef.current[peerId];
      if (manager && !manager.isDataChannelOpen()) {
        closeAndRemoveAuthenticatedPeerManager(peerId, manager);
      }
      peerRecoveryRef.current?.notifyConnectivityChanged();
    }, timeoutMs);
    peerAttemptTimeoutsRef.current.set(peerId, timeout);
    return true;
  };

  const cancelPendingPeerNegotiations = () => {
    for (const peerId of [...activePeerAttemptsRef.current]) {
      settlePeerRecoveryAttempt(peerId, false);
      const manager = peerManagersRef.current[peerId];
      if (manager && !manager.isDataChannelOpen()) {
        closeAndRemoveAuthenticatedPeerManager(peerId, manager);
      }
    }
  };

  const handleSaveServerUseMode = (mode: ServerUseMode): boolean => {
    if (mode === serverUseModeRef.current) return true;
    try {
      saveServerUseMode(mode);
    } catch (error) {
      addLog(`Connection mode could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }

    serverUseModeRef.current = mode;
    if (mode === 'peer-only') {
      suppressReconnectRef.current = true;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      cancelPendingPeerNegotiations();
      const socket = signallingSocketRef.current;
      signallingSocketRef.current = null;
      socket?.close();
      signallingStatusRef.current = 'disabled';
      setSignallingStatus('disabled');
      addLog('Peer-only mode enabled: signalling disabled; pending negotiations cancelled; established direct connections kept open.');
    } else {
      suppressReconnectRef.current = false;
      addLog('Server-assisted mode enabled: reconnecting to signalling and discovery services.');
    }
    setServerUseMode(mode);
    return true;
  };

  const startPeerWaitingInterval = (peerId: string) => {
    if (waitingPeerIntervalsRef.current.has(peerId)) return;
    waitingPeerIntervalsRef.current.set(peerId, window.setInterval(() => {
      const manager = peerManagersRef.current[peerId];
      if (manager?.isDataChannelOpen()) {
        clearPeerWaitingInterval(peerId);
        clearPeerElectionFallback(peerId);
        return;
      }
      addLog(`Still waiting for peer ${peerId} to initiate`);
    }, 10_000));
  };

  const recordPeerPostReception = (peerId: string, count: number) => {
    if (count <= 0) return;
    const now = Date.now();
    const previous = peerPostReceptionTimesRef.current.get(peerId);
    const elapsed = previous === undefined ? 'first reception' : `${now - previous}ms since previous reception`;
    peerPostReceptionTimesRef.current.set(peerId, now);
    addLog(`Received ${count} posts from peer ${peerId} at ${new Date(now).toISOString()} (${elapsed})`);
  };

  const ensurePeerManager = (
    peerId: string,
    externalTransport = false,
    expectedRemotePublicKey?: string
  ) => {
    if (externalTransport && !expectedRemotePublicKey) {
      addLog(`Ignoring libp2p session setup without a verified binding key for ${peerId}`);
      return null;
    }
    if (!identity?.id || peerId === identity.id) {
      if (peerId === identity?.id) addLog(`Ignoring self peer manager request for ${peerId}`);
      return null;
    }
    const existing = peerManagersRef.current[peerId];
    if (existing) {
      const existingIsExternal = externalPeerManagersRef.current.has(existing);
      const expectedKeyMatches = !externalTransport
        || existing.getExpectedRemotePublicKey() === expectedRemotePublicKey;
      if (existingIsExternal === externalTransport && expectedKeyMatches && !existing.needsReplacement()) {
        return existing;
      }
      if (existing.isDataChannelOpen() || existing.isNegotiating() || activePeerAttemptsRef.current.has(peerId)) {
        return null;
      }
      addLog(`Replacing ${existingIsExternal ? 'libp2p' : 'WebRTC'} peer manager for ${peerId} with ${externalTransport ? 'libp2p' : 'WebRTC'}`);
      closeAndRemoveAuthenticatedPeerManager(peerId, existing);
    }
    if (!identity) return null;

    const packetSigner = async (packet: {
      protocol: 'mycelium';
      version: 1;
      id: string;
      type: string;
      timestamp: string;
      sender: string;
      recipient: string | null;
      payload: Record<string, unknown>;
    }) => signString(identity.privateKey, canonicalize(packet));

    let manager: PeerConnectionManager;
    let connectionObservationSessionId = '';
    let connectionObservationPromise: Promise<void> = Promise.resolve();
    const isCurrentManager = (peer: string) => peerManagersRef.current[peer] === manager;
    manager = new PeerConnectionManager(
      identity.id,
      (peer, state) => {
        if (!isCurrentManager(peer)) return;
        if (state === 'connected') {
          clearPeerDisconnectedTimeout(peer);
        } else if (state === 'disconnected' && !peerDisconnectedTimeoutsRef.current.has(peer)) {
          peerDisconnectedTimeoutsRef.current.set(peer, window.setTimeout(() => {
            peerDisconnectedTimeoutsRef.current.delete(peer);
            const currentManager = peerManagersRef.current[peer];
            if (currentManager !== manager || currentManager.isDataChannelOpen()) return;
            addLog(`Peer ${peer} remained ICE-disconnected; replacing its connection manager`);
            recordPeerAttemptFailure(peer);
            settlePeerRecoveryAttempt(peer, false);
            closeAndRemoveAuthenticatedPeerManager(peer, currentManager);
            peerRecoveryRef.current?.notifyConnectivityChanged();
          }, 15_000));
        }
        if (state === 'disconnected') {
          feedDisconnectSubscribersRef.current.forEach((subscriber) => subscriber(peer));
        }
        setConnectionStatus(state);
        updateContactState(peer, { connected: state === 'connected', lastConnectionStatus: state });
        if (state !== 'connected') {
          setDataChannelOpen(false);
        }
      },
      (signal, socket) => enqueueEncryptedPeerSignal(signal, socket, identity),
      async (peer: string, object: DistributedObject) => {
        if (!isCurrentManager(peer)) return;
        if (blockedPeersRef.current.has(peer)) {
          addLog(`Blocked peer ${peer} post ignored`);
          return;
        }
        if (object.object_type === 'mycelium.post') recordPeerPostReception(peer, 1);
        const store = objectStoreRef.current;
        const transport = objectTransportRef.current;
        if (!store || !transport) return;
        const existedBefore = await store.get(object.object_id);
        let stored: boolean;
        try {
          if (!await validateObject(object)) {
            addLog(`Rejected invalid object ${object.object_id} from ${peer}`);
            return;
          }
          stored = await receiveAndReplicate(
            object,
            peer,
            store,
            transport,
            identityRef.current?.id ?? identity.id,
            packetSigner,
            addLog,
            resolvePostParentFromPeers
          );
        } catch (error) {
          if (!existedBefore && await store.get(object.object_id)) {
            inboxServiceRef.current?.notifyObjectStored(object);
            if (!isDeleteRequest(object)) void notifyNewlyAcceptedObject(object);
          }
          throw error;
        }
        await sendDmDeliveryAcknowledgement(peer, object, manager);
        if (stored) {
          observeValidatedObjectSupply(peer, object, addLog, peerObservationIdentity);
        }
        if (object.object_type === IDENTITY_OBJECT_TYPE) {
          await updateContactFromIdentityObject(object as IdentityObject, { peerId: peer, manager });
        }
        if (!stored) {
          if (object.object_type === 'mycelium.post' && await validateObject(object)) {
            await cachePostChain(object);
          }
          return;
        }
        inboxServiceRef.current?.notifyObjectStored(object);
        if (!isDeleteRequest(object)) void notifyNewlyAcceptedObject(object);
        if (isDeleteRequest(object)) {
          await handleAcceptedDeleteRequest(object, false);
          addLog(`Received and accepted Delete Request ${object.object_id} from ${peer}`);
          return;
        }
        if (object.object_type === 'mycelium.reply') void replyUnread.discover([object]);
        recommendationIndexRef.current.add(object);
        setRecommendationRevision((revision) => revision + 1);
        const authorFingerprint = await resolvePostAuthorFingerprint(object.author);
        const view = object.object_type === 'mycelium.post'
          ? createLocalPostView(object as PostObject, authorFingerprint, { source: 'peer' })
          : null;
        if (view) {
          recordNewEligibleHomePosts([view]);
          setPostViews((prev) => filterDeletedPostViews(upsertLocalPostView(prev, view), deletedPostIdsRef.current));
          await cachePostChain(object);
          void replyUnread.discover([object]);
        }
        addLog(`Received verified object ${object.object_id} from ${peer}`);
      },
      async (peer: string, _metadata: PeerMetadata, packet?: MyceliumPacket) => {
        if (!isCurrentManager(peer)) return;
        if (!isValidPeerFingerprint(peer)) {
          addLog(`Ignoring profile metadata from invalid peer id: ${peer}`);
          return;
        }
        if (blockedPeersRef.current.has(peer)) {
          addLog(`Blocked peer ${peer} metadata ignored`);
          return;
        }
        const accepted = await dispatchAuthenticatedProfileMetadata(
          peer,
          packet,
          (authenticatedMetadata) => handlePeerMetadata(peer, authenticatedMetadata, manager),
          (failure) => addLog(`Rejected unauthenticated profile metadata from ${peer}: ${failure}`),
          externalPeerManagersRef.current.has(manager)
            ? manager.getExpectedRemotePublicKey()
            : undefined
        );
        if (!accepted) return;
      },
      async (peer: string, _since: string | null = null, limit = 100, after: FeedCursor | null = null, requestId?: string) => {
        if (!isCurrentManager(peer)) return;
        if (blockedPeersRef.current.has(peer)) {
          addLog(`Blocked peer ${peer} requested feed ignored`);
          return;
        }

        const store = objectStoreRef.current;
        const feedPage = store && identityRef.current
          ? await queryFeedPage(store, identityRef.current.publicKey, { after, limit: Math.max(1, limit) })
          : { objects: [], next_cursor: after, has_more: false };

        const transport = objectTransportRef.current;
        const localIdentity = identityRef.current;
        if (!store || !transport || !localIdentity || !transport.connectedPeers().includes(peer)) return;
        const expandedPage = await expandObjectsWithPostChains(
          feedPage.objects,
          store,
          resolvePostParentFromPeers
        );
        expandedPage.chains.forEach((chain) => {
          if (!chain.complete || chain.storageFailures.length > 0) {
            logPostChainResult(chain.objects[chain.objects.length - 1]?.object_id ?? 'unknown', chain);
          }
        });
        const sentCount = await sendObjectBatches(
          localIdentity.id,
          peer,
          expandedPage.objects,
          transport,
          packetSigner,
          {
            request_id: requestId ?? null,
            next_cursor: feedPage.next_cursor,
            has_more: feedPage.has_more
          }
        );
        addLog(`Sent ${feedPage.objects.length} feed objects and ancestor-expanded ${sentCount} canonical objects to ${peer}`);
      },
      async (peer: string, objects: DistributedObject[], page?: FeedPageMetadata) => {
        const processBatch = async () => {
          let processingError: unknown;
          try {
            if (!isCurrentManager(peer)) throw new Error('Feed batch peer is no longer active');
            if (blockedPeersRef.current.has(peer)) throw new Error('Feed batch peer is blocked');
            recordPeerPostReception(peer, objects.filter((object) => object.object_type === 'mycelium.post').length);

            const store = objectStoreRef.current;
            const transport = objectTransportRef.current;
            if (!store || !transport) throw new Error('Feed batch storage is unavailable');
            const existingObjects = await Promise.all(objects.map((object) => store.get(object.object_id)));
            const existingIds = new Set(objects.filter((_, index) => existingObjects[index]).map((object) => object.object_id));
            let storedFlags: boolean[];
            try {
              storedFlags = await receiveBatchAndReplicate(
                objects,
                peer,
                store,
                transport,
                identityRef.current?.id ?? identity.id,
                packetSigner,
                addLog,
                resolvePostParentFromPeers
              );
            } catch (error) {
              for (const object of objects) {
                if (!existingIds.has(object.object_id) && await store.get(object.object_id)) {
                  inboxServiceRef.current?.notifyObjectStored(object);
                }
              }
              throw error;
            }
            for (let index = 0; index < objects.length; index += 1) {
              const object = objects[index];
              if (object && storedFlags[index]) {
                observeValidatedObjectSupply(peer, object, addLog, peerObservationIdentity);
              }
            }
            for (const object of objects) {
              if (object.object_type === IDENTITY_OBJECT_TYPE) {
                await updateContactFromIdentityObject(object as IdentityObject, { peerId: peer, manager });
              }
            }
            const newlyAcceptedDeleteRequests = objects.filter((object, index) => (
              storedFlags[index] && isDeleteRequest(object)
            ));
            for (const request of newlyAcceptedDeleteRequests) {
              await handleAcceptedDeleteRequest(request, false);
            }
            const newlyStoredObjects: DistributedObject[] = [];
            for (let index = 0; index < objects.length; index += 1) {
              const object = objects[index];
              if (!storedFlags[index] || !object || isDeleteRequest(object)) continue;
              if (isDeletionAwareObjectStore(store)
                && await store.getDeletionTombstone(object.object_id)) continue;
              newlyStoredObjects.push(object);
            }
            const newlyDiscoveredReplies = newlyStoredObjects.filter((object) => (
              object.object_type === 'mycelium.reply' || object.object_type === 'mycelium.post'
            ));
            if (newlyDiscoveredReplies.length > 0) void replyUnread.discover(newlyDiscoveredReplies);
            for (let index = 0; index < objects.length; index += 1) {
              const object = objects[index];
              if (!storedFlags[index] && object?.object_type === 'mycelium.post' && await validateObject(object)) {
                await cachePostChain(object);
              }
            }
            newlyStoredObjects.forEach((object) => inboxServiceRef.current?.notifyObjectStored(object));
            newlyStoredObjects.forEach((object) => void notifyNewlyAcceptedObject(object));
            const receivedViews: LocalPostView[] = [];
            for (const object of newlyStoredObjects) {
              recommendationIndexRef.current.add(object);
              setRecommendationRevision((revision) => revision + 1);
              const authorFingerprint = await resolvePostAuthorFingerprint(object.author);
              if (object.object_type === 'mycelium.post') receivedViews.push(createLocalPostView(object as PostObject, authorFingerprint, { source: 'peer' }));
            }

            recordNewEligibleHomePosts(receivedViews);
            setPostViews((prev) => filterDeletedPostViews(receivedViews.reduce(upsertLocalPostView, prev), deletedPostIdsRef.current));
            addLog(`Received ${newlyStoredObjects.length} canonical objects from ${peer}`);
          } catch (error) {
            processingError = error instanceof Error ? error : new Error('Feed batch processing failed');
            if (page) addLog(`Feed batch processing failed for ${peer.slice(0, 12)}`);
            else throw error;
          } finally {
            if (page?.request_id) {
              feedBatchSubscribersRef.current.forEach((subscriber) => {
                subscriber(peer, page, objects, processingError);
              });
            }
          }
        };
        const previousBatch = feedBatchProcessingQueuesRef.current.get(peer) ?? Promise.resolve();
        const queuedBatch = previousBatch.catch(() => undefined).then(processBatch);
        feedBatchProcessingQueuesRef.current.set(peer, queuedBatch);
        try {
          await queuedBatch;
        } finally {
          if (feedBatchProcessingQueuesRef.current.get(peer) === queuedBatch) {
            feedBatchProcessingQueuesRef.current.delete(peer);
          }
        }
      },
      async (peer: string) => {
        if (!isCurrentManager(peer)) return;
        const openedAt = Date.now();
        if (!connectionObservationSessionId) {
          connectionObservationSessionId = connectionObservationId(manager.getConnectionId());
          connectionObservationPromise = peerObservationIdentity(peer)
            .then((peerIdentity) => recordConnectionOpened(peer, connectionObservationSessionId, peerIdentity, openedAt))
            .catch((error: unknown) => addLog(`Failed to record connection to ${peer}: ${error instanceof Error ? error.message : String(error)}`));
        }
        settlePeerRecoveryAttempt(peer, true);
        clearPeerOnlyBootstrapRetry(peer);
        const connectedManager = peerManagersRef.current[peer];
        if (connectedManager && !isUnlistedExternalPeerSession(
          connectedManager,
          peerManagersRef.current[peer],
          externalPeerManagersRef.current.has(connectedManager),
          contactsRef.current.some((contact) => contact.fingerprint === peer)
        )) {
          await addKnownPeer(peer);
        }
        setDataChannelOpen(true);
        setActivePeerId(peer);
        updateContactStateAndPersist(peer, { connected: true, lastSeen: new Date().toISOString() });
        peerRecoveryRef.current?.notifyConnectivityChanged();
        inboxServiceRef.current?.notifyPeerConnected();
        void dmServiceRef.current?.flushOutbox();
        addLog(`Peer ${peer} data channel open`);
        addLog(`Peer ${peer} connected (initiated by ${connectedManager?.didInitiateConnection() ? 'us' : 'them'})`);
        clearPeerWaitingInterval(peer);
        clearPeerElectionFallback(peer);
        clearPeerAttemptTimeout(peer);
        if (connectedManager) {
          await sendPeerMetadata(connectedManager, peer);
          try {
            await sendCachedIdentityProfiles(peer, connectedManager);
          } catch (error) {
            addLog(`Cached profile exchange failed for ${peer}: ${error instanceof Error ? error.message : String(error)}`);
          }
          const contact = contactsRef.current.find((candidate) => candidate.fingerprint === peer);
          if (contact?.followed || profileContactIdRef.current === peer) {
            void syncFeedPeer(peer);
          }
        }
      },
      (peer: string) => {
        const closedAt = Date.now();
        removeAuthenticatedPeerAuthor(authenticatedPeerAuthorsRef.current, peer, manager);
        authenticatedPeerManagersRef.current.delete(manager);
        if (connectionObservationSessionId) {
          void connectionObservationPromise
            .then(() => recordConnectionClosed(peer, connectionObservationSessionId, closedAt))
            .catch((error: unknown) => addLog(`Failed to record disconnection from ${peer}: ${error instanceof Error ? error.message : String(error)}`));
        }
        if (!isCurrentManager(peer)) return;
        addLog(`Peer ${peer} disconnected (data channel or peer connection closed)`);
        clearPeerDisconnectedTimeout(peer);
        clearPeerWaitingInterval(peer);
        clearPeerElectionFallback(peer);
        recordPeerAttemptFailure(peer);
        settlePeerRecoveryAttempt(peer, false);
        feedDisconnectSubscribersRef.current.forEach((subscriber) => subscriber(peer));
        for (const [requestId, state] of findAggregationRef.current.entries()) {
          if (state.aggregation.hasChild(peer)) {
            addLog(`child ${peer} disconnected`);
            addLog('marking child failed');
            void recordFindForwarding(requestId, state.upstreamPeer, peer, 'failed')
              .catch((error: unknown) => addLog(`Failed to record FIND forwarding outcome: ${error instanceof Error ? error.message : String(error)}`));
            void state.aggregation.failChild(peer);
          }
        }
        // Remove dead manager so reconnect creates a fresh RTCPeerConnection
        closeAndRemoveAuthenticatedPeerManager(peer, manager);
        if (selectedContactIdRef.current === peer) {
          setDataChannelOpen(false);
          setActivePeerId(null);
        }
        updateContactState(peer, { connected: false, lastConnectionStatus: 'disconnected' });
        peerRecoveryRef.current?.notifyConnectivityChanged();
        schedulePeerOnlyBootstrapRetry(peer);
      },
      (peer: string, event: string) => {
        if (!isCurrentManager(peer)) return;
        if (/connection=failed|(?:offer|answer|ICE).*(?:failed|error|timeout)/i.test(event)) {
          recordPeerAttemptFailure(peer);
          addLog(redactNetworkAddresses(`Peer ${peer} connection failed: ${event}`));
        }
        addLog(redactNetworkAddresses(`Peer ${peer}: ${event}`));
      },
      (peer: string) => {
        if (!isCurrentManager(peer)) return;
        // Respond to PROFILE_REQUEST with our current profile
        const manager = peerManagersRef.current[peer];
        if (manager) {
          void sendPeerMetadata(manager, peer)
            .then((sent) => {
              if (sent) addLog(`Sent profile to ${peer} (on request)`);
            })
            .catch((error: unknown) => addLog(`Failed to send profile to ${peer}: ${error instanceof Error ? error.message : String(error)}`));
        }
      },
      packetSigner,
      undefined,
      undefined,
      (peer, packet) => {
        objectTransportRef.current?.handlePacket(peer, packet, manager);
      },
      (peer, requestId) => {
        if (!isCurrentManager(peer)) return;
        const store = objectStoreRef.current;
        const localIdentity = identityRef.current;
        const currentManager = peerManagersRef.current[peer];
        if (!store || !localIdentity || currentManager !== manager
          || !canExchangePublicIdentityProfileForManager(peer, manager)) return;
        void getLatestIdentityObject(store, localIdentity.publicKey)
          .then((profile) => {
            if (!canExchangePublicIdentityProfileForManager(peer, manager)) return false;
            return manager.sendIdentityProfileResponse(requestId, profile).then(() => true);
          })
          .then((sent) => {
            if (sent) addLog(`Sent signed identity profile response to ${peer}`);
          })
          .catch((error: unknown) => addLog(`Failed to send signed identity profile to ${peer}: ${error instanceof Error ? error.message : String(error)}`));
      },
      (peer, _requestId, candidate) => {
        void handleIdentityProfileResponse(peer, manager, candidate)
          .catch((error: unknown) => addLog(`Failed to process signed identity profile from ${peer}: ${error instanceof Error ? error.message : String(error)}`));
      },
      {
        externalTransport,
        ...(externalTransport && expectedRemotePublicKey ? { expectedRemotePublicKey } : {}),
        onPeerIntroductionsPacket: (peer, packet) => {
          const handler = peerIntroductionsPacketHandlerRef.current;
          if (handler) {
            handler(peer, manager, packet);
            return;
          }
          const authenticatedPublicKey = authenticatedPeerPublicKeysRef.current.get(manager);
          const packetBytes = new TextEncoder().encode(JSON.stringify(packet)).byteLength;
          if (import.meta.env.VITE_BOOTSTRAP_PEER_INTRODUCTIONS_ENABLED === 'true'
            && isCurrentManager(peer)
            && externalPeerManagersRef.current.has(manager)
            && authenticatedPeerManagersRef.current.has(manager)
            && manager.isDataChannelOpen()
            && authenticatedPublicKey === manager.getExpectedRemotePublicKey()
            && packetBytes <= 32 * 1024
            && queuedPeerIntroductionPacketsRef.current.length < 128) {
            queuedPeerIntroductionPacketsRef.current.push({ peerId: peer, manager, packet });
          }
        }
      }
    );

    if (externalTransport) externalPeerManagersRef.current.add(manager);
    peerManagersRef.current[peerId] = manager;
    return manager;
  };

  const requestPeerOffer = (
    peerId: string,
    manager: PeerConnectionManager | undefined,
    socket: WebSocket,
    forceInitiation = false,
    attemptTimeoutMs = 30_000
  ) => {
    if (!identity?.id || peerId === identity.id || socket.readyState !== WebSocket.OPEN) return;
    if (import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED === 'true'
      && !libp2pBindingRefreshReadyRef.current) {
      pendingLibp2pPeerIdsRef.current.add(peerId);
      addLog(`Peer ${peerId} connection deferred until signed libp2p transport bindings are resolved`);
      return;
    }
    if (import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED === 'true'
      && libp2pPreferredPeerIdsRef.current.has(peerId)
      && !libp2pFallbackPeerIdsRef.current.has(peerId)) {
      if (libp2pRefreshBootstrapRef.current?.(peerId)) {
        settlePeerRecoveryAttempt(peerId, false);
        return;
      }
      const refresh = libp2pRefreshContactsRef.current;
      if (refresh) {
        window.setTimeout(() => {
          void refresh().catch((error: unknown) => {
            addLog(`Libp2p reconnect binding refresh failed for ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
          });
        }, 750);
      } else {
        pendingLibp2pPeerIdsRef.current.add(peerId);
      }
      return;
    }
    const existingManager = peerManagersRef.current[peerId] ?? manager;
    if (identity.id > peerId && !forceInitiation) {
      if (existingManager?.isUnused()) {
        closeAndRemoveAuthenticatedPeerManager(peerId, existingManager);
      }
      addLog(`Waiting for ${peerId} to initiate the peer connection`);
      startPeerWaitingInterval(peerId);
      startPeerElectionFallback(peerId);
      return;
    }
    if (existingManager?.isDataChannelOpen()
      || existingManager?.isNegotiating()
      || activePeerAttemptsRef.current.has(peerId)) return;
    if (existingManager?.needsReplacement()) {
      closeAndRemoveAuthenticatedPeerManager(peerId, existingManager);
    }
    if (!startPeerAttemptTimeout(peerId, attemptTimeoutMs, 'outbound')) {
      if (existingManager?.isUnused()) {
        closeAndRemoveAuthenticatedPeerManager(peerId, existingManager);
      }
      addLog(`Peer ${peerId} connection attempt deferred: connection capacity is full`);
      settlePeerRecoveryAttempt(peerId, false);
      return;
    }
    const admittedManager = ensurePeerManager(peerId);
    if (!admittedManager) {
      settlePeerRecoveryAttempt(peerId, false);
      return;
    }
    void admittedManager.createOffer(peerId, socket).catch((error: unknown) => {
      if (peerManagersRef.current[peerId] !== admittedManager) return;
      recordPeerAttemptFailure(peerId);
      settlePeerRecoveryAttempt(peerId, false);
      addLog(`Peer ${peerId} connection failed: ${error instanceof Error ? error.message : String(error)}`);
      if (peerManagersRef.current[peerId] === admittedManager && !admittedManager.isDataChannelOpen()) {
        closeAndRemoveAuthenticatedPeerManager(peerId, admittedManager);
      }
      peerRecoveryRef.current?.notifyConnectivityChanged();
    });
  };

  const initiatePeerConnections = (peerIds: readonly string[], sourceLabel: string) => {
    const localPeerId = identity?.id;
    if (!localPeerId) return;
    const candidates = [...new Set(peerIds)].filter((peerId) => (
      isValidPeerFingerprint(peerId)
      && peerId !== localPeerId
      && !blockedPeersRef.current.has(peerId)
    ));
    const socket = signallingSocketRef.current;
    let initiatedAttempts = 0;
    for (const peerId of candidates) {
      if ((peerCapacityRef.current?.getOccupiedCount() ?? 0) >= DEFAULT_PREFERRED_CONNECTION_TARGET) {
        addLog(`${sourceLabel} dialing stopped: preferred connection target reached`);
        break;
      }

      const prefersLibp2p = import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED === 'true'
        && libp2pPreferredPeerIdsRef.current.has(peerId)
        && !libp2pFallbackPeerIdsRef.current.has(peerId);
      if (prefersLibp2p) {
        const refresh = libp2pRefreshContactsRef.current;
        if (refresh) {
          window.setTimeout(() => {
            void refresh().catch((error: unknown) => {
              addLog(`Libp2p peer-list binding refresh failed for ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
            });
          }, 750);
        } else {
          pendingLibp2pPeerIdsRef.current.add(peerId);
        }
        addLog(`${sourceLabel} delegating ${peerId} dial election to the verified libp2p transport identity`);
        continue;
      }
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        addLog(`${sourceLabel} dial skipped for ${peerId}: signalling=closed and no verified libp2p binding`);
        continue;
      }
      const manager = peerManagersRef.current[peerId];
      const channelState = manager?.getDataChannelState() ?? 'missing';
      if (channelState === 'open') {
        clearPeerWaitingInterval(peerId);
        clearPeerElectionFallback(peerId);
        addLog(`${sourceLabel} dial skipped for ${peerId}: data channel already open`);
        continue;
      }
      const electedToWait = localPeerId > peerId;
      if (electedToWait) {
        startPeerWaitingInterval(peerId);
        startPeerElectionFallback(peerId);
      }
      if (channelState === 'connecting' || manager?.isNegotiating()) {
        addLog(`${sourceLabel} dial deferred for ${peerId}: channel=${channelState} negotiating=${manager?.isNegotiating() ?? false}`);
        continue;
      }
      if (activePeerAttemptsRef.current.size >= 2 || initiatedAttempts >= 2) {
        addLog(`${sourceLabel} dial deferred for ${peerId}: connection attempt limit reached`);
        continue;
      }
      if (electedToWait) {
        addLog(`${sourceLabel} dial deferred for ${peerId}: local ID is not the initiator`);
        continue;
      }
      clearPeerWaitingInterval(peerId);
      clearPeerElectionFallback(peerId);
      addLog(`${sourceLabel} initiating connection to ${peerId}: channel=${channelState}`);
      requestPeerOffer(peerId, manager, socket);
      initiatedAttempts += 1;
    }
  };

  const discoverConnectedPeerProfiles = async (): Promise<string[]> => {
    const localIdentity = identityRef.current;
    const store = objectStoreRef.current;
    const objectTransport = objectTransportRef.current;
    if (!localIdentity || !store || !objectTransport) return [];
    let connectedPeers = objectTransport.connectedPeers();
    for (let attempt = 0; connectedPeers.length === 0 && attempt < 8; attempt += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 125));
      if (identityRef.current !== localIdentity || objectStoreRef.current !== store
        || objectTransportRef.current !== objectTransport) return [];
      connectedPeers = objectTransport.connectedPeers();
    }
    if (connectedPeers.length === 0) return [];

    const findTransport = wrapFindTransport({
      objectTransport,
      signPacket: (packet) => signString(localIdentity.privateKey, canonicalize(packet))
    });
    const result = await collectFindResults({
      transport: findTransport,
      sender: localIdentity.id,
      criteria: {
        object_type: IDENTITY_OBJECT_TYPE,
        author_connected: true,
        limit: 50
      },
      onValidatedObject: (peerId, object) => observeValidatedObjectSupply(peerId, object, addLog, peerObservationIdentity),
      timeoutMs: 5000
    });
    const peerIds = await storeDiscoveredIdentityProfiles(store, result.objects, localIdentity.id);
    for (const candidate of result.objects) {
      if (candidate.object_type === IDENTITY_OBJECT_TYPE) {
        await updateContactFromIdentityObject(candidate as IdentityObject);
      }
    }
    initiatePeerConnections(peerIds, 'FIND');
    return peerIds;
  };
  onlinePeerDiscoveryRef.current = async () => {
    await discoverConnectedPeerProfiles();
  };

  const findPeerIdentityProfileViaConnectedPeers = async (targetPeerId: string): Promise<boolean> => {
    const localIdentity = identityRef.current;
    const store = objectStoreRef.current;
    const objectTransport = objectTransportRef.current;
    if (!localIdentity || !store || !objectTransport
      || objectTransport.connectedPeers().length === 0) return false;

    const result = await collectFindResults({
      transport: wrapFindTransport({
        objectTransport,
        signPacket: (packet) => signString(localIdentity.privateKey, canonicalize(packet))
      }),
      sender: localIdentity.id,
      criteria: {
        object_type: IDENTITY_OBJECT_TYPE,
        author_connected: false,
        limit: 100
      },
      onValidatedObject: (peerId, object) => observeValidatedObjectSupply(peerId, object, addLog, peerObservationIdentity),
      timeoutMs: 5000
    });
    const matches: IdentityObject[] = [];
    for (const candidate of result.objects) {
      if (candidate.object_type !== IDENTITY_OBJECT_TYPE) continue;
      if (await deriveFingerprint(candidate.author) === targetPeerId) matches.push(candidate as IdentityObject);
    }
    if (matches.length === 0) {
      addLog(`Connected-peer FIND did not have a cached identity profile for ${targetPeerId}`);
      return false;
    }
    await storeDiscoveredIdentityProfiles(store, matches, localIdentity.id);
    for (const profile of matches) await updateContactFromIdentityObject(profile);
    addLog(`Recovered signed identity profile for ${targetPeerId} through connected peers`);
    return true;
  };

  const handlePeerList = async (peers: string[], initiateConnections = true) => {
    const localPeerId = identity?.id;
    if (!localPeerId) return;
    const validPeers = peers.filter((peerId) => {
      if (!peerId || peerId === localPeerId) return false;
      return isValidPeerFingerprint(peerId) && !blockedPeersRef.current.has(peerId);
    });
    const invalidPeers = peers.filter((peerId) => !validPeers.includes(peerId) && !blockedPeersRef.current.has(peerId) && peerId !== localPeerId);
    if (invalidPeers.length) {
      addLog(`Ignoring ${invalidPeers.length} invalid peer ids from peer-list`);
    }
    addLog(`Peer-list received: ${peers.length} announced, ${validPeers.length} valid online peers`);
    const onlinePeerIds = new Set(validPeers);
    for (const peerId of peerElectionFallbackTimersRef.current.keys()) {
      if (!onlinePeerIds.has(peerId)) {
        clearPeerWaitingInterval(peerId);
        clearPeerElectionFallback(peerId);
      }
    }
    for (const peerId of waitingPeerIntervalsRef.current.keys()) {
      if (!onlinePeerIds.has(peerId)) clearPeerWaitingInterval(peerId);
    }
    const peerListForLog = [localPeerId, ...validPeers].sort();
    for (const peerId of validPeers) {
      const lowerPeerId = localPeerId < peerId ? localPeerId : peerId;
      addLog(`Peer list: [${peerListForLog.join(', ')}]; lower=${lowerPeerId}; elected-initiator=${localPeerId === lowerPeerId ? 'us' : 'them'}`);
    }

    for (const peerId of validPeers) {
      await addKnownPeer(peerId);
    }

    const nextContacts = dedupeContactsByFingerprint(contactsRef.current).map((contact) => ({
      ...contact,
      online: onlinePeerIds.has(contact.fingerprint)
    }));
    contactsRef.current = nextContacts;
    setContacts(nextContacts);

    if (!initiateConnections) return;
    initiatePeerConnections(validPeers, 'Peer-list');
  };

  useEffect(() => {
    if (!identity?.id) return;

    const capacity = new PeerConnectionCapacity(
      () => objectTransportRef.current?.connectedPeers() ?? [],
      20,
      4,
      DEFAULT_PREFERRED_CONNECTION_TARGET
    );
    peerCapacityRef.current = capacity;
    return () => {
      if (peerCapacityRef.current === capacity) peerCapacityRef.current = null;
    };
  }, [identity?.id]);

  useEffect(() => {
    if (!identity?.id || !contactsLoaded || serverUseMode !== 'server-assisted') return;
    const capacity = peerCapacityRef.current;
    if (!capacity) return;

    const recovery = new PeerRecoveryCoordinator({
      getConnectedPeers: () => objectTransportRef.current?.connectedPeers() ?? [],
      getPendingPeerIds: () => capacity.getPendingPeerIds(),
      getPreviouslyConnectedPeers: () => contactsRef.current
        .filter((contact): contact is Contact & { lastSeen: string } => (
          isValidPeerFingerprint(contact.fingerprint) && typeof contact.lastSeen === 'string'
        ))
        .map((contact) => ({ peerId: contact.fingerprint, lastConnectedAt: contact.lastSeen })),
      discoverOnlinePeers: async () => {
        const socket = signallingSocketRef.current;
        const localPeerId = identityRef.current?.id;
        if (!socket || !localPeerId) throw new Error('Signalling is not connected');
        let peers: string[];
        try {
          peers = await requestOnlinePeerList(socket, localPeerId);
        } catch (error) {
          addLog(`Online peer discovery failed: ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        }
        await handlePeerList(peers, false);
        return peers;
      },
      isAttemptInProgress: (peerId) => {
        const manager = peerManagersRef.current[peerId];
        return activePeerAttemptsRef.current.has(peerId)
          || Boolean(manager && (manager.isDataChannelOpen() || manager.isNegotiating()));
      },
      attemptPeer: (peerId) => {
        const socket = signallingSocketRef.current;
        if (!socket || socket.readyState !== WebSocket.OPEN || blockedPeersRef.current.has(peerId)) {
          return Promise.resolve(false);
        }
        const manager = peerManagersRef.current[peerId];
        if (manager?.isDataChannelOpen()) return Promise.resolve(true);
        if (manager?.isNegotiating() || activePeerAttemptsRef.current.has(peerId)) {
          return Promise.resolve(false);
        }

        return new Promise<boolean>((resolve) => {
          peerRecoveryAttemptResolversRef.current.set(peerId, resolve);
          requestPeerOffer(peerId, manager, socket, true, 15_000);
        });
      }
    });

    peerRecoveryRef.current = recovery;
    recovery.notifyConnectivityChanged();
    return () => {
      recovery.dispose();
      for (const timeout of peerAttemptTimeoutsRef.current.values()) {
        window.clearTimeout(timeout);
      }
      peerAttemptTimeoutsRef.current.clear();
      activePeerAttemptsRef.current.clear();
      for (const resolve of peerRecoveryAttemptResolversRef.current.values()) resolve(false);
      peerRecoveryAttemptResolversRef.current.clear();
      if (peerRecoveryRef.current === recovery) peerRecoveryRef.current = null;
    };
  }, [identity?.id, contactsLoaded, serverUseMode]);

  useEffect(() => {
    peerRecoveryRef.current?.notifyConnectivityChanged();
  }, [connectedPeerIds]);

  useEffect(() => {
    let active = true;
    setIdentityBootstrapStatus('loading');

    async function bootstrap() {
      const initialization = await loadOrCreateLocalIdentity();
      const loadedIdentity: IdentityRecord = initialization.identity;
      let showWelcomeWizard = initialization.created;
      try {
        showWelcomeWizard = prepareWelcomeOnboarding(localStorage, initialization.created);
      } catch (error) {
        addLog(`Welcome onboarding state could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      }
      let profileForObject: MyProfileSettings = myProfileRef.current;
      await ensureTurnIceServers();
      const rawProfile = localStorage.getItem('myProfile');
      if (rawProfile) {
        try {
          const parsed = JSON.parse(rawProfile);
          if (typeof parsed.displayName === 'string' || typeof parsed.bio === 'string' || parsed.feedMix || Array.isArray(parsed.blockedPeers) || Array.isArray(parsed.hiddenPeers) || parsed.profilePicture !== undefined) {
            const parsedFeedMix = parsed.feedMix && typeof parsed.feedMix === 'object'
              ? {
                  followedAuthors: Number(parsed.feedMix.followedAuthors ?? DEFAULT_FEED_MIX.followedAuthors),
                  followedLikes: Number(parsed.feedMix.followedLikes ?? DEFAULT_FEED_MIX.followedLikes),
                  discoveryRandom: Number(parsed.feedMix.discoveryRandom ?? DEFAULT_FEED_MIX.discoveryRandom)
                }
              : DEFAULT_FEED_MIX;
            const blockedPeers = Array.isArray(parsed.blockedPeers)
              ? parsed.blockedPeers.filter((value: unknown): value is string => typeof value === 'string')
              : [];
            const hiddenPeers = Array.isArray(parsed.hiddenPeers)
              ? parsed.hiddenPeers.filter((value: unknown): value is string => typeof value === 'string')
              : [];
            const rawDisplayName = typeof parsed.displayName === 'string' ? parsed.displayName.trim() : '';
            const sanitizedDisplayName = rawDisplayName && /^([0-9a-fA-F]{16,})$/.test(rawDisplayName)
              ? fingerprintToHumanName(loadedIdentity?.id ?? rawDisplayName)
              : rawDisplayName;

            const parsedProfilePicture = parsed.profilePicture === null
              ? null
              : isIdentityProfilePicture(parsed.profilePicture)
                ? parsed.profilePicture
                : undefined;
            const restoredProfile: MyProfileSettings = {
              displayName: sanitizedDisplayName,
              bio: typeof parsed.bio === 'string' ? parsed.bio : '',
              feedMix: {
                followedAuthors: Math.max(0, parsedFeedMix.followedAuthors),
                followedLikes: Math.max(0, parsedFeedMix.followedLikes),
                discoveryRandom: Math.max(0, parsedFeedMix.discoveryRandom)
              },
              blockedPeers,
              hiddenPeers,
              ...(parsedProfilePicture === undefined ? {} : { profilePicture: parsedProfilePicture })
            };
            profileForObject = restoredProfile;
            setMyProfile(restoredProfile);
            setSavedProfileSnapshot(editableProfileSnapshot(restoredProfile));
          }
        } catch {
          addLog('Saved profile settings could not be parsed; using defaults.');
        }
      }
      const signedProfile = await publishLocalIdentityProfile(loadedIdentity, profileForObject, false);
      const signedPicture = signedProfile.payload.profile_picture;
      if (profileForObject.profilePicture === undefined && profilePictureDataUrl(signedPicture)) {
        const restoredProfile: MyProfileSettings = {
          ...myProfileRef.current,
          ...profileForObject,
          profilePicture: signedPicture
        };
        myProfileRef.current = restoredProfile;
        setMyProfile(restoredProfile);
        setSavedProfileSnapshot(editableProfileSnapshot(restoredProfile));
      }
      if (!active) return;
      setIdentity(loadedIdentity);
      setIdentityBootstrapStatus('ready');
      setIdentityBootstrapError('');
      setWelcomeWizardOpen(showWelcomeWizard);
      addLog(`${initialization.created ? 'Identity created' : 'Identity loaded'}: ${loadedIdentity.id}`);
    }
    void bootstrap().catch((error: unknown) => {
      if (!active) return;
      const message = error instanceof Error ? error.message : String(error);
      setIdentityBootstrapStatus('error');
      setIdentityBootstrapError(message);
      addLog(`Identity bootstrap failed: ${message}`);
    });
    return () => {
      active = false;
    };
  }, [identityBootstrapAttempt]);

  useEffect(() => {
    async function loadLocalData() {
      const cs = await loadContacts();
      const loadedContacts = await Promise.all(dedupeContactsByFingerprint(cs || []).map(async (contact) => {
        const cachedProfile = contact.identityObject;
        if (!cachedProfile) return contact;
        if (isObjectExpired(cachedProfile)
          || !(await validateIdentityObject(cachedProfile))
          || await deriveFingerprint(cachedProfile.author) !== contact.fingerprint) {
          const {
            identityObject: _cachedProfile,
            profilePicture: _cachedPicture,
            ...contactWithoutCachedProfile
          } = contact;
          return { ...contactWithoutCachedProfile, displayName: undefined };
        }
        return {
          ...contact,
          publicKey: cachedProfile.author,
          displayName: cachedProfile.payload.display_name,
          profilePicture: cachedProfile.payload.profile_picture
        };
      }));
      contactsRef.current = loadedContacts;
      setContacts(loadedContacts);
      setContactsLoaded(true);
      addLog(`Contacts loaded: ${loadedContacts.length}`);
      const store = objectStoreRef.current;
      if (store) {
        try {
          for (const profile of await getLatestIdentityObjects(store)) {
            await updateContactFromIdentityObject(profile);
          }
        } catch (error) {
          addLog(`Cached signed profiles could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    void loadLocalData().catch((error: unknown) => {
      addLog(`Contacts could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, []);

  useEffect(() => {
    const deduped = dedupeContactsByFingerprint(contacts);
    if (deduped.length === contacts.length) return;

    addLog(`Deduplicated ${contacts.length - deduped.length} duplicate contacts`);
    setContacts(deduped);

    void (async () => {
      const seenFingerprints = new Set<string>();
      for (const contact of contacts) {
        if (seenFingerprints.has(contact.fingerprint)) {
          await deleteContact(contact.publicKey);
          continue;
        }
        seenFingerprints.add(contact.fingerprint);
      }

      for (const contact of deduped) {
        await saveContact(contact);
      }
    })();
  }, [contacts]);

  useEffect(() => {
    const invalidContacts = contacts.filter((contact) => !isValidPeerFingerprint(contact.fingerprint));
    if (!invalidContacts.length) return;

    addLog(`Removing ${invalidContacts.length} invalid contacts from local state`);
    setContacts((prev) => prev.filter((contact) => isValidPeerFingerprint(contact.fingerprint)));

    void (async () => {
      for (const contact of invalidContacts) {
        await deleteContact(contact.publicKey);
      }
    })();
  }, [contacts]);

  useEffect(() => {
    if (!identity?.id) return;
    if (serverUseMode === 'peer-only') {
      signallingSocketRef.current = null;
      setSignallingStatus('disabled');
      return;
    }

    suppressReconnectRef.current = false;
    const signalUrl = resolveSignalServerUrl();
    addLog(`Connecting to signalling endpoint: ${signalUrl}`);

    let socket: WebSocket | null = null;
    const activeSocket = connectToSignalling(
      identity.id,
      async (message: SignalMessage) => {
        const messageSocket = socket;
        if (!messageSocket || signallingSocketRef.current !== messageSocket) return;
        if (message.type === 'peer-list') {
          const peerIds = Array.isArray(message.peers)
            ? message.peers.filter((peerId): peerId is string => typeof peerId === 'string')
            : [];
          const peerListMessage = { ...message, peers: peerIds };
          const isRecoveryResponse = resolveOnlinePeerList(peerListMessage);
          await handlePeerList(
            peerIds.filter((peerId) => !blockedPeersRef.current.has(peerId)),
            !isRecoveryResponse
          );
          peerRecoveryRef.current?.notifyConnectivityChanged();
          return;
        }

        if (message.type === 'discovery-result') {
          handleDiscoveryResult(message.packet);
          return;
        }

        if (message.type === 'peer-discovery-result') {
          handlePeerDiscoveryResult(message.packet);
          return;
        }

        if (message.type === 'encrypted-signal') {
          if (!isEncryptedPeerSignalMessage(message)) {
            addLog('Ignoring malformed encrypted signalling message');
            return;
          }
          const queued = incomingPeerSignalQueueRef.current.enqueue(async () => {
            const localIdentity = identityRef.current;
            if (!localIdentity
              || localIdentity.id !== identity.id
              || localIdentity.privateKey !== identity.privateKey
              || localIdentity.encryptionPrivateKey !== identity.encryptionPrivateKey
              || signallingSocketRef.current !== messageSocket
              || messageSocket.readyState !== WebSocket.OPEN) {
              return;
            }
            if (message.from === localIdentity.id || blockedPeersRef.current.has(message.from)) {
              addLog(`Ignoring encrypted signalling message from self or blocked peer: ${message.from}`);
              return;
            }
            const remoteIdentityObject = await resolvePeerSignalIdentityObject(message.from);
            if (!remoteIdentityObject) {
              throw new Error(`No valid, unexpired signed identity profile is available for ${message.from}`);
            }
            const localSignalIdentity = await resolveLocalPeerSignalIdentity(localIdentity);
            const decrypted = await openPeerSignalEnvelope(
              message.envelope,
              localSignalIdentity,
              { identityObject: remoteIdentityObject },
              {
                negotiationId: message.negotiationId,
                signalType: message.signalType,
                replayGuard: peerSignalReplayGuardRef.current
              }
            );
            if (signallingSocketRef.current !== messageSocket || messageSocket.readyState !== WebSocket.OPEN) return;
            await processDecryptedPeerSignal(decrypted, messageSocket);
          });
          void queued.catch((error: unknown) => {
            addLog(`Rejected encrypted signalling message from ${message.from}: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      },
      (status) => {
        if (socket && signallingSocketRef.current !== socket) return;
        if (serverUseModeRef.current === 'peer-only') {
          setSignallingStatus('disabled');
          return;
        }
        if (status === 'connected' && import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED === 'true') {
          // A peer-list packet can arrive immediately after the WebSocket opens.
          // Hold new legacy WebRTC attempts until the signed libp2p bindings have
          // been refreshed for this signalling session.
          libp2pBindingRefreshReadyRef.current = false;
        }
        setSignallingStatus(status);
        addLog(`Signalling server status: ${status}`);
        if (status === 'closed') cancelPendingPeerNegotiations();
        if (status === 'connected' && reconnectTimerRef.current !== null) {
          window.clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = null;
        }
        if (!suppressReconnectRef.current && (status === 'error' || status === 'closed') && reconnectTimerRef.current === null) {
          addLog(`Signalling reconnect timer scheduled in 3000ms after ${status}`);
          reconnectTimerRef.current = window.setTimeout(() => {
            reconnectTimerRef.current = null;
            setSignallingReconnectTick((prev) => prev + 1);
            addLog('Signalling reconnect timer fired; retrying signalling connection');
          }, 3000);
        }
      }
    );

    socket = activeSocket;
    signallingSocketRef.current = activeSocket;
    return () => {
      suppressReconnectRef.current = true;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (signallingSocketRef.current === activeSocket) signallingSocketRef.current = null;
      activeSocket.close();
    };
  }, [identity, signallingReconnectTick, serverUseMode]);

  const libp2pContactKey = contacts
    .map((contact) => contact.fingerprint)
    .filter((fingerprint) => isValidPeerFingerprint(fingerprint))
    .sort()
    .join('|');

  useEffect(() => {
    if (import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED !== 'true') return;
    if (!identity || !contactsLoaded) return;

    let active = true;
    const peerIntroductionsEnabled = import.meta.env.VITE_BOOTSTRAP_PEER_INTRODUCTIONS_ENABLED === 'true';
    let initialContactFingerprints = new Set<string>();
    let peerIntroductionsGuard: PeerIntroductionsGuard | null = null;
    let shareableBootstrapRecords: import('./crypto/transport-binding').SignedTransportBinding[] = [];
    const introducedRecords = new Map<string, import('./crypto/transport-binding').SignedTransportBinding>();
    const pendingPeerIntroductionRequests = new Map<PeerConnectionManager, {
      requestId: string;
      expiresAt: number;
      timer: number;
    }>();
    const requestedPeerIntroductionManagers = new Map<PeerConnectionManager, number>();
    let peerIntroductionRefreshTimer: number | null = null;
    let startPromise: Promise<void> | null = null;
    let refreshContacts: (() => Promise<void>) | null = null;
    let bindingPublishedLogWritten = false;
    let transport: import('./p2p/browser-libp2p-transport').BrowserLibp2pTransport | null = null;
    let sessions: import('./p2p/libp2p-peer-session').BrowserLibp2pPeerSessionAdapter | null = null;
    let stopPromise: Promise<void> | null = null;
    let bindingRefreshInterval: number | null = null;
    let bootstrapRefreshTimer: number | null = null;
    let startupRetryTimer: number | null = null;
    let startupRetryAttempt = 0;
    let bootstrapCoordinator: BootstrapCoordinator | null = null;
    let resolveBootstrapCandidatesReady: (() => void) | undefined;
    const bootstrapCandidatesReady = new Promise<void>((resolve) => {
      resolveBootstrapCandidatesReady = resolve;
    });
    let refreshInFlight = false;
    let refreshPending = false;
    let bootstrapCandidatesReadyForContactDials = false;
    type TransportBindingCandidate = {
      fingerprint: string;
      record: import('./crypto/transport-binding').SignedTransportBinding;
    };
    const bindingByTransportPeer = new Map<string, TransportBindingCandidate[]>();
    const bootstrapBindingByTransportPeer = new Map<string, TransportBindingCandidate[]>();
    const recordsByFingerprint = new Map<string, import('./crypto/transport-binding').SignedTransportBinding>();
    const bootstrapRecordsByFingerprint = new Map<string, import('./crypto/transport-binding').SignedTransportBinding>();
    let hasActiveAddressLease: (record: import('./crypto/transport-binding').SignedTransportBinding) => boolean;

    const stop = () => {
      resolveBootstrapCandidatesReady?.();
      resolveBootstrapCandidatesReady = undefined;
      if (stopPromise) return stopPromise;
      const stoppingSessions = sessions;
      const stoppingTransport = transport;
      const stoppingCoordinator = bootstrapCoordinator;
      sessions = null;
      transport = null;
      bootstrapCoordinator = null;
      if (browserLibp2pTransportRef.current === stoppingTransport) browserLibp2pTransportRef.current = null;
      if (bootstrapCoordinatorRef.current === stoppingCoordinator) bootstrapCoordinatorRef.current = null;
      for (const timer of peerOnlyBootstrapRetryTimersRef.current.values()) window.clearTimeout(timer);
      peerOnlyBootstrapRetryTimersRef.current.clear();
      peerOnlyBootstrapRetryAttemptsRef.current.clear();
      stoppingCoordinator?.stop();
      const pendingStop = (async () => {
        try {
          await stoppingSessions?.stop();
        } finally {
          await stoppingTransport?.stop();
        }
      })();
      stopPromise = pendingStop.finally(() => {
        stopPromise = null;
      });
      return stopPromise;
    };

    const start = async (initialSocket?: WebSocket) => {
      initialContactFingerprints = new Set(contactsRef.current
        .map((contact) => contact.fingerprint)
        .filter((fingerprint) => isValidPeerFingerprint(fingerprint)));
      const [transportModule, sessionModule] = await Promise.all([
        import('./p2p/browser-libp2p-transport'),
        import('./p2p/libp2p-peer-session')
      ]);
      if (!active) return;
      hasActiveAddressLease = sessionModule.hasActiveTransportBindingAddress;
      const useLocalTestNodeFactory = import.meta.env.DEV
        && import.meta.env.VITE_E2E_TEST_API === 'true'
        && import.meta.env.VITE_LIBP2P_LOCAL_TEST_NODE !== 'false';
      const localTestHelpers = useLocalTestNodeFactory
        ? await import('./integration/helpers/local-libp2p-node')
        : null;
      const localTestNodeFactory = localTestHelpers?.createLocalBrowserLibp2pNode;
      if (localTestNodeFactory) addLog('Using the loopback-permissive libp2p node factory for isolated E2E testing only');
      const networkNamespace = import.meta.env.VITE_LIBP2P_NETWORK_NAMESPACE?.trim() || undefined;
      transport = new transportModule.BrowserLibp2pTransport(identity, {
        relayMultiaddr: import.meta.env.VITE_LIBP2P_RELAY_MULTIADDR,
        namespace: networkNamespace,
        ...(localTestNodeFactory ? { createNode: localTestNodeFactory } : {})
      });
      browserLibp2pTransportRef.current = transport;
      addLog('Starting additive browser libp2p transport runtime');
      const started = await transport.start(initialSocket);
      if (!active) return;
      if (started.published) {
        bindingPublishedLogWritten = true;
        addLog('Browser libp2p transport ready and binding published for ' + started.peerId);
      } else if (transport.getLocalBinding()) {
        addLog('Browser libp2p node ' + started.peerId + ' is running with a signed local binding; discovery publication is deferred');
      } else {
        addLog('Browser libp2p node ' + started.peerId + ' is running in direct-dial-only mode; no relay address is published');
      }

      const node = transport.getNode();
      const relayMultiaddr = transport.getRelayMultiaddr();
      if (!node) throw new Error('Libp2p node disappeared during session setup');
      const sessionNode = localTestHelpers
        ? localTestHelpers.createLocalBrowserSessionNode(node)
        : node;
      sessions = new sessionModule.BrowserLibp2pPeerSessionAdapter(
        sessionNode,
        relayMultiaddr ?? undefined,
        {
          namespace: networkNamespace,
          addressPolicy: import.meta.env.VITE_LIBP2P_TEST_ADDRESS_POLICY === 'public'
            ? 'public'
            : localTestHelpers ? 'local' : 'public',
          getLocalBinding: () => transport?.getLocalBinding() ?? null,
          onAuthenticatedBinding: async (record) => {
            if (!hasActiveAddressLease(record)) {
              throw new Error('Authenticated peer supplied a revoked or expired transport binding');
            }
            const fingerprint = record.binding.mycelium_fingerprint;
            const scope = fingerprint + '\\0' + record.binding.peer_id;
            const existing = introducedRecords.get(scope);
            if (existing && record.binding.revision === existing.binding.revision
              && (record.signature !== existing.signature
                || canonicalize(record.binding) !== canonicalize(existing.binding))) {
              throw new Error('Authenticated peer supplied conflicting signed bindings at the same revision');
            }
            if (!existing || record.binding.revision > existing.binding.revision) {
              introducedRecords.set(scope, structuredClone(record));
            }
          }
        }
      );
      await sessions.start(async (transportPeerId, channel, _connection, remoteBinding) => {
        if (remoteBinding.binding.peer_id !== transportPeerId || !hasActiveAddressLease(remoteBinding)) {
          throw new Error('Incoming libp2p session has an invalid or expired signed transport binding');
        }
        const fingerprint = remoteBinding.binding.mycelium_fingerprint;
        const knownBindings = [
          ...(bindingByTransportPeer.get(transportPeerId) ?? []),
          ...(bootstrapBindingByTransportPeer.get(transportPeerId) ?? []),
          ...[...introducedRecords.values()]
            .filter((record) => record.binding.peer_id === transportPeerId)
            .map((record) => ({ fingerprint: record.binding.mycelium_fingerprint, record }))
        ];
        if (knownBindings.some((candidate) => candidate.fingerprint !== fingerprint)) {
          throw new Error('Incoming libp2p session conflicts with a previously verified transport identity');
        }
        const highestKnownRevision = Math.max(-1, ...knownBindings.map(({ record }) => record.binding.revision));
        if (remoteBinding.binding.revision < highestKnownRevision) {
          throw new Error('Incoming libp2p session presented a stale transport-binding revision');
        }
        if (blockedPeersRef.current.has(fingerprint) || fingerprint === identity.id) {
          throw new Error('Incoming libp2p session belongs to a blocked or local Mycelium identity');
        }
        const existing = peerManagersRef.current[fingerprint];
        if (existing && externalPeerManagersRef.current.has(existing) && existing.isDataChannelOpen()) {
          throw new Error('An authenticated libp2p application session already exists for this Mycelium identity');
        }
        if (existing && !externalPeerManagersRef.current.has(existing)) {
          closeAndRemoveAuthenticatedPeerManager(fingerprint, existing);
        }
        const manager = ensurePeerManager(fingerprint, true, remoteBinding.binding.mycelium_public_key);
        if (!manager) throw new Error('Could not allocate an application peer manager for the incoming libp2p session');
        if (!startPeerAttemptTimeout(fingerprint, 30_000, 'inbound')) {
          if (!manager.isDataChannelOpen()) closeAndRemoveAuthenticatedPeerManager(fingerprint, manager);
          throw new Error('Application peer connection capacity is full');
        }
        manager.attachExternalDataChannel(fingerprint, channel);
        settlePeerRecoveryAttempt(fingerprint, true);
        void discoverConnectedPeerProfiles().catch((error: unknown) => {
          addLog('Authenticated peer profile discovery failed: ' + (error instanceof Error ? error.message : String(error)));
        });
        addLog('Accepted self-authenticated libp2p transport session for Mycelium peer ' + fingerprint);
        void bootstrapCoordinator?.refresh().catch((error: unknown) => {
          addLog('Authenticated peer binding refresh failed: ' + (error instanceof Error ? error.message : String(error)));
        });
      });

      const connectingPeerIds = new Set<string>();
      const connectPeer = async (fingerprint: string, bootstrapInitiator = false): Promise<boolean> => {
        if (connectingPeerIds.has(fingerprint)) return false;
        connectingPeerIds.add(fingerprint);
        try {
          const contactRecord = recordsByFingerprint.get(fingerprint);
          const bootstrapRecord = bootstrapRecordsByFingerprint.get(fingerprint);
          const activeContactRecord = contactRecord && hasActiveAddressLease(contactRecord)
            ? contactRecord
            : undefined;
          const activeBootstrapRecord = bootstrapRecord && hasActiveAddressLease(bootstrapRecord)
            ? bootstrapRecord
            : undefined;
          let record = activeContactRecord ?? activeBootstrapRecord;
          if (activeContactRecord && activeBootstrapRecord) {
            if (activeContactRecord.binding.peer_id === activeBootstrapRecord.binding.peer_id) {
              record = activeBootstrapRecord.binding.revision > activeContactRecord.binding.revision
                ? activeBootstrapRecord
                : activeContactRecord;
            } else {
              const now = Date.now();
              const latestActiveLeaseExpiry = (candidate: NonNullable<typeof activeContactRecord>) => Math.max(
                0,
                ...candidate.binding.address_leases
                  .map((lease) => Date.parse(lease.expires_at))
                  .filter((expiry) => Number.isFinite(expiry) && expiry > now)
              );
              const rankedRecords = [activeContactRecord, activeBootstrapRecord].sort((left, right) => (
                latestActiveLeaseExpiry(right) - latestActiveLeaseExpiry(left)
                || Date.parse(right.binding.expires_at) - Date.parse(left.binding.expires_at)
                || Date.parse(right.binding.issued_at) - Date.parse(left.binding.issued_at)
                || left.binding.peer_id.localeCompare(right.binding.peer_id)
              ));
              record = rankedRecords[0];
            }
          }
          if (!active || !record || !hasActiveAddressLease(record)
            || blockedPeersRef.current.has(fingerprint) || fingerprint === identity.id) {
            settlePeerRecoveryAttempt(fingerprint, false);
            return false;
          }
          const current = peerManagersRef.current[fingerprint];
          if (current && externalPeerManagersRef.current.has(current) && current.isDataChannelOpen()) {
            settlePeerRecoveryAttempt(fingerprint, true);
            return true;
          }
          if (objectTransportRef.current?.connectedPeers().includes(fingerprint)) {
            settlePeerRecoveryAttempt(fingerprint, true);
            return true;
          }
          if (activePeerAttemptsRef.current.has(fingerprint)
            || current?.isDataChannelOpen()
            || current?.isNegotiating()) {
            return false;
          }
          if (sessions?.hasSessionForTransportPeer(record.binding.peer_id)) {
            return false;
          }
          if (libp2pFallbackPeerIdsRef.current.has(fingerprint)
            && current && !externalPeerManagersRef.current.has(current)
            && (current.isDataChannelOpen() || current.isNegotiating())) {
            settlePeerRecoveryAttempt(fingerprint, false);
            return false;
          }
          const occupiedPeerCount = peerCapacityRef.current?.getOccupiedCount()
            ?? objectTransportRef.current?.connectedPeers().length
            ?? 0;
          if (occupiedPeerCount >= DEFAULT_PREFERRED_CONNECTION_TARGET && !bootstrapInitiator) {
            addLog(`Libp2p session to ${fingerprint} deferred: preferred connection target is full (occupied=${occupiedPeerCount}, target=${DEFAULT_PREFERRED_CONNECTION_TARGET})`);
            settlePeerRecoveryAttempt(fingerprint, false);
            return false;
          }
          if (occupiedPeerCount >= DEFAULT_PREFERRED_CONNECTION_TARGET && bootstrapInitiator) {
            addLog(`Bootstrap seed ${fingerprint} is using a reserved slot above the preferred connection target (occupied=${occupiedPeerCount})`);
          }
          if (current && !externalPeerManagersRef.current.has(current)) {
            closeAndRemoveAuthenticatedPeerManager(fingerprint, current);
          }
          if (!sessions) {
            pendingLibp2pPeerIdsRef.current.add(fingerprint);
            settlePeerRecoveryAttempt(fingerprint, false);
            return false;
          }
          const remoteHasActiveDirectListener = record.binding.address_leases.some((lease) =>
            lease.type === 'multiaddr'
            && lease.address.includes('/webrtc-direct/')
            && Number.isFinite(Date.parse(lease.expires_at))
            && Date.parse(lease.expires_at) > Date.now()
          );
          const discoveryUnavailable = signallingSocketRef.current?.readyState !== WebSocket.OPEN;
          const forceBootstrapInitiation = bootstrapInitiator && discoveryUnavailable;
          if (!forceBootstrapInitiation
            && !sessions.shouldInitiate(record.binding.peer_id, remoteHasActiveDirectListener)) {
            addLog('Libp2p connection to ' + fingerprint + ' deferred: remote transport peer is the designated dialer');
            settlePeerRecoveryAttempt(fingerprint, false);
            return false;
          }
          if (forceBootstrapInitiation) {
            addLog('Using the signed bootstrap seed to initiate a server-independent connection to ' + fingerprint);
          }
          if (!startPeerAttemptTimeout(fingerprint, 30_000, 'outbound', bootstrapInitiator)) {
            addLog(`Libp2p session to ${fingerprint} deferred: application peer capacity is full`);
            return false;
          }
          const manager = ensurePeerManager(fingerprint, true, record.binding.mycelium_public_key);
          if (!manager) {
            settlePeerRecoveryAttempt(fingerprint, false);
            return false;
          }
          try {
            let lastError: unknown;
            for (let attempt = 0; attempt < 5; attempt += 1) {
              try {
                await sessions.connect(record, fingerprint, manager, forceBootstrapInitiation);
                lastError = undefined;
                void discoverConnectedPeerProfiles().catch((error: unknown) => {
                  addLog('Authenticated peer profile discovery failed: ' + (error instanceof Error ? error.message : String(error)));
                });
                void bootstrapCoordinator?.refresh().catch((refreshError: unknown) => {
                  addLog('Authenticated peer binding refresh failed: ' + (refreshError instanceof Error ? refreshError.message : String(refreshError)));
                });
                break;
              } catch (error) {
                lastError = error;
                const message = error instanceof Error ? error.message : String(error);
                const protocolNotReady = /protocol selection failed|no protocol handler|protocol not supported|unexpected eof|stream closed while reading|stream reset/i.test(message);
                const transientDialFailure = (typeof Event !== 'undefined' && error instanceof Event)
                  || /dial|connection|timeout|timed\s*out|webrtc|relay|ice|network|aborted/i.test(message);
                const retryLimit = protocolNotReady ? 5 : 2;
                if ((!protocolNotReady && !transientDialFailure) || attempt >= retryLimit - 1 || !active) throw error;
                const delayMs = 750;
                addLog(protocolNotReady
                  ? `Libp2p peer-session protocol is not ready at ${fingerprint}; retrying (${attempt + 1}/${retryLimit})`
                  : `Libp2p session dial to ${fingerprint} failed transiently; retrying (${attempt + 1}/${retryLimit}): ${message}`);
                await new Promise((resolve) => window.setTimeout(resolve, delayMs));
              }
            }
            if (lastError) throw lastError;
            libp2pFallbackPeerIdsRef.current.delete(fingerprint);
            settlePeerRecoveryAttempt(fingerprint, true);
            addLog(`Established libp2p application session with Mycelium peer ${fingerprint}`);
            return true;
          } catch (error) {
            settlePeerRecoveryAttempt(fingerprint, false);
            if (peerManagersRef.current[fingerprint] === manager && !manager.isDataChannelOpen()) {
              closeAndRemoveAuthenticatedPeerManager(fingerprint, manager);
            }
            if (!active || blockedPeersRef.current.has(fingerprint)) return false;
            void findPeerIdentityProfileViaConnectedPeers(fingerprint).catch((findError: unknown) => {
              addLog(`Connected-peer FIND profile recovery failed for ${fingerprint}: ${findError instanceof Error ? findError.message : String(findError)}`);
            });
            libp2pFallbackPeerIdsRef.current.add(fingerprint);
            addLog(`Libp2p session to ${fingerprint} failed; falling back to WebRTC: ${error instanceof Error ? error.message : String(error)}`);
            const currentSocket = signallingSocketRef.current;
            if (currentSocket?.readyState === WebSocket.OPEN) {
              requestPeerOffer(fingerprint, peerManagersRef.current[fingerprint], currentSocket, true);
            }
            return false;
          }
        } finally {
          connectingPeerIds.delete(fingerprint);
        }
      };

      libp2pPeerConnectRef.current = connectPeer;

      refreshContacts = async () => {
        if (!active) return;
        if (!bootstrapCandidatesReadyForContactDials) {
          refreshPending = true;
          return;
        }
        if (refreshInFlight) {
          refreshPending = true;
          return;
        }
        refreshInFlight = true;
        try {
          do {
            refreshPending = false;
            const currentSocket = signallingSocketRef.current;
            const signallingAvailable = currentSocket?.readyState === WebSocket.OPEN;
            if (signallingAvailable && currentSocket && transport) {
              transport.setSignallingSocket(currentSocket);
              try {
                const published = await transport.publishCurrentBinding(currentSocket);
                if (published) {
                  bindingPublishedLogWritten = true;
                  addLog('Browser libp2p transport ready and binding published for ' + (transport.localPeerId ?? 'unknown peer'));
                }
              } catch (error) {
                addLog('Could not publish the browser libp2p transport binding after signalling reconnect: ' + (error instanceof Error ? error.message : String(error)));
              }
            }
            const knownFingerprints = dedupeContactsByFingerprint(contactsRef.current)
              .map((contact) => contact.fingerprint)
              .filter((fingerprint) => fingerprint !== identity.id && !blockedPeersRef.current.has(fingerprint));
            const knownSet = new Set(knownFingerprints);

            for (const fingerprint of [...recordsByFingerprint.keys()]) {
              if (knownSet.has(fingerprint)) continue;
              recordsByFingerprint.delete(fingerprint);
              libp2pFallbackPeerIdsRef.current.delete(fingerprint);
            }
            for (const [transportPeerId, bindings] of bindingByTransportPeer) {
              const retainedBindings = bindings.filter(({ fingerprint }) => knownSet.has(fingerprint));
              if (retainedBindings.length > 0) bindingByTransportPeer.set(transportPeerId, retainedBindings);
              else bindingByTransportPeer.delete(transportPeerId);
            }

            let bindingsByFingerprint: Map<string, import('./crypto/transport-binding').SignedTransportBinding[]>;
            if (signallingAvailable && currentSocket) {
              try {
                bindingsByFingerprint = await transport!.fetchBindingsForContacts(currentSocket, knownFingerprints);
              } catch (error) {
                const partial = error && typeof error === 'object'
                  ? (error as { partialResults?: unknown }).partialResults
                  : undefined;
                if (!(partial instanceof Map)) throw error;
                bindingsByFingerprint = partial as Map<string, import('./crypto/transport-binding').SignedTransportBinding[]>;
                addLog('Some libp2p transport-binding lookups failed; continuing with ' + bindingsByFingerprint.size + ' verified contacts');
              }
            } else {
              const cached = await Promise.all(knownFingerprints.map(async (fingerprint) => [
                fingerprint,
                await loadCachedTransportBindings(networkNamespace ?? transportModule.MYCELIUM_MAINNET_NAMESPACE, fingerprint)
              ] as const));
              bindingsByFingerprint = new Map(cached);
              addLog('Discovery server unavailable; loaded verified cached bindings for ' + bindingsByFingerprint.size + '/' + knownFingerprints.length + ' contacts');
            }

            for (let retry = 0; signallingAvailable && currentSocket && retry < 5 && active; retry += 1) {
              const missingFingerprints = knownFingerprints.filter((fingerprint) => !bindingsByFingerprint.has(fingerprint)
                || !(bindingsByFingerprint.get(fingerprint)?.length));
              if (missingFingerprints.length === 0) break;
              await new Promise((resolve) => window.setTimeout(resolve, 1000));
              if (!active || currentSocket.readyState !== WebSocket.OPEN) break;
              try {
                const retriedBindings = await transport!.fetchBindingsForContacts(currentSocket, missingFingerprints);
                for (const [fingerprint, records] of retriedBindings) bindingsByFingerprint.set(fingerprint, records);
              } catch (error) {
                const partial = error && typeof error === 'object'
                  ? (error as { partialResults?: unknown }).partialResults
                  : undefined;
                if (partial instanceof Map) {
                  for (const [fingerprint, records] of partial as Map<string, import('./crypto/transport-binding').SignedTransportBinding[]>) {
                    bindingsByFingerprint.set(fingerprint, records);
                  }
                } else {
                  addLog(`Libp2p transport-binding retry ${retry + 1} failed: ${error instanceof Error ? error.message : String(error)}`);
                }
              }
            }
            if (!active) break;

            for (const fingerprint of knownFingerprints) {
              if (!bindingsByFingerprint.has(fingerprint)) continue;
              const records = bindingsByFingerprint.get(fingerprint) ?? [];
              for (const [transportPeerId, bindings] of bindingByTransportPeer) {
                const retainedBindings = bindings.filter((binding) => binding.fingerprint !== fingerprint);
                if (retainedBindings.length > 0) bindingByTransportPeer.set(transportPeerId, retainedBindings);
                else bindingByTransportPeer.delete(transportPeerId);
              }
              const activeRecords = records.filter(hasActiveAddressLease);
              if (activeRecords.length === 0) {
                recordsByFingerprint.delete(fingerprint);
                libp2pFallbackPeerIdsRef.current.delete(fingerprint);
                continue;
              }
              const sorted = [...activeRecords].sort((a, b) => {
                const expiry = (record: typeof a) => Math.max(0, ...record.binding.address_leases.map((lease) => Date.parse(lease.expires_at) || 0));
                return expiry(b) - expiry(a);
              });
              const preferred = sorted[0];
              if (!preferred) continue;
              const previous = recordsByFingerprint.get(fingerprint);
              recordsByFingerprint.set(fingerprint, preferred);
              if (!previous || previous.binding.revision !== preferred.binding.revision) {
                libp2pFallbackPeerIdsRef.current.delete(fingerprint);
              }
              for (const record of activeRecords) {
                const transportPeerId = record.binding.peer_id;
                const bindings = bindingByTransportPeer.get(transportPeerId) ?? [];
                bindingByTransportPeer.set(transportPeerId, [...bindings, { fingerprint, record }]);
              }
            }

            libp2pPreferredPeerIdsRef.current = new Set([
              ...recordsByFingerprint.keys(),
              ...bootstrapRecordsByFingerprint.keys()
            ]);
            const publishedContactCount = recordsByFingerprint.size;
            addLog(`Resolved signed libp2p transport bindings for ${publishedContactCount}/${knownFingerprints.length} known contacts`);
            // Do not let peer-list handling start legacy WebRTC while this first
            // signed-binding lookup is still in flight. Otherwise one browser can
            // reject the other's legacy attempt while it waits for libp2p.
            libp2pBindingRefreshReadyRef.current = true;
            const pendingPeerIds = [...pendingLibp2pPeerIdsRef.current];
            pendingLibp2pPeerIdsRef.current.clear();
            for (const fingerprint of new Set([...recordsByFingerprint.keys(), ...pendingPeerIds])) {
              if (!active) break;
              if (!recordsByFingerprint.has(fingerprint) && !bootstrapRecordsByFingerprint.has(fingerprint)) {
                if (knownSet.has(fingerprint)) {
                  addLog(`No verified libp2p transport binding is available for ${fingerprint}; retaining legacy WebRTC fallback`);
                  if (pendingPeerIds.includes(fingerprint) && currentSocket?.readyState === WebSocket.OPEN && currentSocket) {
                    requestPeerOffer(fingerprint, peerManagersRef.current[fingerprint], currentSocket);
                  }
                }
                continue;
              }
              await connectPeer(fingerprint);
            }
          } while (refreshPending && active);
        } finally {
          refreshInFlight = false;
        }
      };

      if (!refreshContacts) throw new Error('Libp2p contact refresh was not initialized');
      libp2pRefreshContactsRef.current = refreshContacts;
      const bootstrapEndpoints = parseBootstrapEnvironmentList(import.meta.env.VITE_BOOTSTRAP_ENDPOINTS);
      let bootstrapSeedMirrors = parseBootstrapEnvironmentList(import.meta.env.VITE_BOOTSTRAP_SEED_MIRRORS);
      if (discoveryDisabledByUrl) {
        addLog('Discovery signalling is disabled by ?discovery=false; configured signed HTTPS bootstrap sources remain available.');
      }
      const releaseManifestValue = import.meta.env.VITE_BOOTSTRAP_RELEASE_KEY_MANIFEST?.trim();
      let bootstrapReleaseKeyManifest: unknown;
      if (releaseManifestValue) {
        try {
          if (releaseManifestValue.length > 16_384) throw new Error('Manifest exceeds the configuration size cap');
          bootstrapReleaseKeyManifest = JSON.parse(releaseManifestValue);
        } catch {
          bootstrapSeedMirrors = [];
          addLog('Invalid bootstrap release-key manifest JSON; signed seed-list loading is disabled');
        }
      }
      let lastBootstrapSummary = '';
      const minimumSequenceValue = import.meta.env.VITE_BOOTSTRAP_MINIMUM_SEQUENCE?.trim();
      let minimumSeedSequence: number | undefined;
      if (minimumSequenceValue) {
        const parsedMinimum = Number(minimumSequenceValue);
        if (Number.isSafeInteger(parsedMinimum) && parsedMinimum >= 0) {
          minimumSeedSequence = parsedMinimum;
        } else {
          bootstrapSeedMirrors = [];
          addLog('Invalid bootstrap minimum seed sequence; signed seed-list loading is disabled');
        }
      }
      const minimumManifestSequenceValue = import.meta.env.VITE_BOOTSTRAP_MINIMUM_RELEASE_MANIFEST_SEQUENCE?.trim();
      let minimumReleaseManifestSequence: number | undefined;
      if (minimumManifestSequenceValue) {
        const parsedMinimum = Number(minimumManifestSequenceValue);
        if (Number.isSafeInteger(parsedMinimum) && parsedMinimum >= 0) {
          minimumReleaseManifestSequence = parsedMinimum;
        } else {
          bootstrapSeedMirrors = [];
          addLog('Invalid minimum release-manifest sequence; signed seed-list loading is disabled');
        }
      }
      if (bootstrapSeedMirrors.length > 0 && !bootstrapReleaseKeyManifest) {
        addLog('Bootstrap seed mirrors are configured without a root-signed release-key manifest; signed seed-list loading is disabled');
        bootstrapSeedMirrors = [];
      }

      const bootstrapNamespace = networkNamespace ?? transportModule.MYCELIUM_MAINNET_NAMESPACE;
      peerIntroductionsGuard = new PeerIntroductionsGuard();
      const updateLibp2pPreferredPeerIds = () => {
        libp2pPreferredPeerIdsRef.current = new Set([
          ...recordsByFingerprint.keys(),
          ...bootstrapRecordsByFingerprint.keys()
        ]);
      };
      const pruneExpiredBootstrapBindings = () => {
        pruneIntroducedRecords();
        for (const [fingerprint, record] of bootstrapRecordsByFingerprint) {
          if (hasActiveAddressLease(record)) continue;
          bootstrapRecordsByFingerprint.delete(fingerprint);
          for (const [transportPeerId, bindings] of bootstrapBindingByTransportPeer) {
            const retainedBindings = bindings.filter((binding) => binding.fingerprint !== fingerprint);
            if (retainedBindings.length > 0) bootstrapBindingByTransportPeer.set(transportPeerId, retainedBindings);
            else bootstrapBindingByTransportPeer.delete(transportPeerId);
          }
        }
        updateLibp2pPreferredPeerIds();
      };
      const pruneIntroducedRecords = () => {
        for (const [scope, entry] of introducedRecords) {
          if (hasActiveAddressLease(entry)) continue;
          introducedRecords.delete(scope);
        }
      };
      bootstrapCoordinator = new BootstrapCoordinator({
        namespace: bootstrapNamespace,
        loadCandidates: async () => {
          shareableBootstrapRecords = [];
          const result = await fetchBootstrapSources({
            namespace: bootstrapNamespace,
            endpoints: bootstrapEndpoints,
            seedMirrors: bootstrapSeedMirrors,
            releaseKeyManifest: bootstrapReleaseKeyManifest,
            rootPublicKeyBase64Spki: PINNED_BOOTSTRAP_ROOT_PUBLIC_KEY_BASE64_SPKI,
            minimumReleaseManifestSequence,
            minimumSeedSequence
          });
          shareableBootstrapRecords = selectShareableBootstrapIntroductions(result, Date.now());
          for (const record of [...result.fetched, ...result.seed, ...result.cached]) {
            initialContactFingerprints.add(record.binding.mycelium_fingerprint);
          }
          pruneIntroducedRecords();
          const allCandidates = [
            ...result.fetched,
            ...result.seed,
            ...result.cached,
            ...introducedRecords.values()
          ];
          const uniqueSubjects = new Set(
            allCandidates.map(({ binding }) => binding.mycelium_fingerprint)
          ).size;
          const summary = [
            bootstrapEndpoints.length,
            result.fetched.length,
            result.seed.length,
            result.cached.length,
            introducedRecords.size,
            uniqueSubjects,
            result.sourceFailures.length + result.seedFailures.length
          ].join(':');
          if (summary !== lastBootstrapSummary) {
            lastBootstrapSummary = summary;
            addLog(
              `Bootstrap summary: endpoints=${bootstrapEndpoints.length}, fetched=${result.fetched.length}, `
              + `releaseSeeds=${result.seed.length}, cached=${result.cached.length}, `
              + `introduced=${introducedRecords.size}, `
              + `uniqueSubjects=${uniqueSubjects}, `
              + `failures=${result.sourceFailures.length + result.seedFailures.length}`
            );
          }
          return [
            ...result.fetched,
            ...result.seed,
            ...result.cached,
            ...introducedRecords.values()
          ];
        },
        getConnectedPeers: () => objectTransportRef.current?.connectedPeers() ?? [],
        getSelfFingerprint: () => identityRef.current?.id,
        isBlocked: (fingerprint) => blockedPeersRef.current.has(fingerprint),
        onCandidates: (candidates) => {
          bootstrapCandidateIdsRef.current = candidates.map(({ binding }) => binding.mycelium_fingerprint);
          bootstrapBindingByTransportPeer.clear();
          bootstrapRecordsByFingerprint.clear();
          for (const record of candidates) {
            const fingerprint = record.binding.mycelium_fingerprint;
            if (fingerprint === identity.id
              || blockedPeersRef.current.has(fingerprint)
              || !hasActiveAddressLease(record)) continue;
            bootstrapRecordsByFingerprint.set(fingerprint, record);
            const transportPeerId = record.binding.peer_id;
            const bindings = bootstrapBindingByTransportPeer.get(transportPeerId) ?? [];
            bootstrapBindingByTransportPeer.set(transportPeerId, [...bindings, { fingerprint, record }]);
          }
          updateLibp2pPreferredPeerIds();
          resolveBootstrapCandidatesReady?.();
          resolveBootstrapCandidatesReady = undefined;
        },
        attempt: (candidate) => connectPeer(candidate.binding.mycelium_fingerprint, true),
        onAttemptError: (fingerprint, error) => {
          addLog(`Bootstrap connection attempt failed for ${fingerprint}: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
      bootstrapCoordinatorRef.current = bootstrapCoordinator;
      requestPeerIntroductionsRef.current = (peerId, manager) => {
        if (!peerIntroductionsEnabled
          || !active
          || !isInitialContactIntroductionPeer(peerId, initialContactFingerprints)
          || peerManagersRef.current[peerId] !== manager
          || !externalPeerManagersRef.current.has(manager)
          || !authenticatedPeerManagersRef.current.has(manager)
          || !manager.isDataChannelOpen()) return;
        const now = Date.now();
        const lastRequestAt = requestedPeerIntroductionManagers.get(manager) ?? 0;
        if (now - lastRequestAt < PEER_INTRODUCTIONS_MESSAGE_TTL_MS) return;
        const authenticatedKey = authenticatedPeerPublicKeysRef.current.get(manager);
        const expectedRemoteKey = manager.getExpectedRemotePublicKey();
        if (!authenticatedKey || !expectedRemoteKey
          || !publicKeysMatchByteForByte(authenticatedKey, expectedRemoteKey)) return;
        if (!peerIntroductionsGuard?.tryRecordOutgoingRequest(peerId, now)) return;
        requestedPeerIntroductionManagers.set(manager, now);
        const payload = createPeerIntroductionsRequestPayload();
        const expiresAt = Date.parse(payload.expires_at);
        const timer = window.setTimeout(() => {
          pendingPeerIntroductionRequests.delete(manager);
        }, PEER_INTRODUCTIONS_MESSAGE_TTL_MS);
        pendingPeerIntroductionRequests.set(manager, { requestId: payload.request_id, expiresAt, timer });
        void manager.sendPeerIntroductionsPacket('PEER_INTRODUCTIONS_REQUEST', { ...payload })
          .catch((error: unknown) => {
            pendingPeerIntroductionRequests.delete(manager);
            requestedPeerIntroductionManagers.delete(manager);
            window.clearTimeout(timer);
            addLog(`Peer-introduction request to ${peerId} failed: ${error instanceof Error ? error.message : String(error)}`);
          });
      };
      peerIntroductionsPacketHandlerRef.current = (peerId, manager, packet) => {
        void (async () => {
          const currentAuthenticatedManager = () => peerIntroductionsEnabled
            && active
            && peerManagersRef.current[peerId] === manager
            && externalPeerManagersRef.current.has(manager)
            && authenticatedPeerManagersRef.current.has(manager)
            && manager.isDataChannelOpen();
          if (!currentAuthenticatedManager()) return;
          const authenticatedPublicKey = authenticatedPeerPublicKeysRef.current.get(manager);
          const expectedRemotePublicKey = manager.getExpectedRemotePublicKey();
          if (!authenticatedPublicKey || !expectedRemotePublicKey
            || !publicKeysMatchByteForByte(authenticatedPublicKey, expectedRemotePublicKey)) return;
          const auth: PeerIntroductionsAuth = {
            peerFingerprint: peerId,
            localFingerprint: identityRef.current?.id ?? identity.id,
            authenticatedPublicKey,
            expectedRemotePublicKey
          };
          if (packet.type === 'PEER_INTRODUCTIONS_REQUEST') {
            const request = await peerIntroductionsGuard?.acceptRequest(packet, auth);
            if (!request || !currentAuthenticatedManager()) return;
            const now = Date.now();
            const responseExpiry = Math.min(
              Date.parse(request.expires_at),
              now + PEER_INTRODUCTIONS_MESSAGE_TTL_MS
            );
            if (responseExpiry <= now) return;
            const records = selectShareablePeerIntroductions([
              ...shareableBootstrapRecords,
              ...introducedRecords.values()
            ].filter((record) => record.binding.mycelium_fingerprint !== peerId
              && record.binding.mycelium_fingerprint !== (identityRef.current?.id ?? identity.id)
              && !blockedPeersRef.current.has(record.binding.mycelium_fingerprint)), now);
            await manager.sendPeerIntroductionsPacket('PEER_INTRODUCTIONS_RESPONSE', {
              schema_version: PEER_INTRODUCTIONS_SCHEMA_VERSION,
              request_id: request.request_id,
              expires_at: new Date(responseExpiry).toISOString(),
              records
            });
            return;
          }
          const pending = pendingPeerIntroductionRequests.get(manager);
          if (!pending) return;
          if (pending.expiresAt <= Date.now()) {
            pendingPeerIntroductionRequests.delete(manager);
            window.clearTimeout(pending.timer);
            return;
          }
          pruneIntroducedRecords();
          const incomingRecords = packet.payload?.records;
          if (!Array.isArray(incomingRecords)
            || introducedRecords.size + incomingRecords.length > 128) {
            throw new Error('Introduced-record storage limit reached');
          }
          const records = await peerIntroductionsGuard?.acceptResponse(
            packet,
            auth,
            pending.requestId,
            bootstrapNamespace,
            currentAuthenticatedManager
          );
          pendingPeerIntroductionRequests.delete(manager);
          window.clearTimeout(pending.timer);
          if (!records || !currentAuthenticatedManager()) return;
          for (const record of records) {
            const scope = `${record.binding.mycelium_fingerprint}\0${record.binding.peer_id}`;
            const existing = introducedRecords.get(scope);
            if (!existing || record.binding.revision >= existing.binding.revision) {
              introducedRecords.set(scope, record);
            }
          }
          pruneIntroducedRecords();
          void bootstrapCoordinator?.refresh().catch((error: unknown) => {
            addLog(`Introduced bootstrap candidate refresh failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        })().catch((error: unknown) => {
          addLog(`Rejected peer-introduction packet from ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      };
      const queuedIntroductionPackets = queuedPeerIntroductionPacketsRef.current.splice(0);
      for (const queued of queuedIntroductionPackets) {
        peerIntroductionsPacketHandlerRef.current?.(queued.peerId, queued.manager, queued.packet);
      }
      for (const [peerId, manager] of Object.entries(peerManagersRef.current)) {
        requestPeerIntroductionsRef.current?.(peerId, manager);
      }
      if (peerIntroductionsEnabled) {
        addLog('Authenticated peer introductions enabled; refreshing connected bootstrap peers every 65 seconds');
        peerIntroductionRefreshTimer = window.setInterval(() => {
          if (!active) return;
          for (const [peerId, manager] of Object.entries(peerManagersRef.current)) {
            requestPeerIntroductionsRef.current?.(peerId, manager);
          }
        }, 65_000);
      } else {
        addLog('Authenticated peer introductions disabled by VITE_BOOTSTRAP_PEER_INTRODUCTIONS_ENABLED');
      }
      libp2pRefreshBootstrapRef.current = (fingerprint) => {
        if (!active || !bootstrapRecordsByFingerprint.has(fingerprint) || !bootstrapCoordinator) return false;
        void bootstrapCoordinator.refresh().catch((error: unknown) => {
          addLog(`Bootstrap candidate refresh failed for ${fingerprint}: ${error instanceof Error ? error.message : String(error)}`);
        });
        return true;
      };

      const scheduleBootstrapRefresh = () => {
        if (!active) return;
        const jitteredDelay = 10 * 60 * 1000 + Math.floor(Math.random() * 5 * 60 * 1000);
        const nextExpiry = Math.min(...[...bootstrapRecordsByFingerprint.values()].map((record) => {
          const leaseExpiry = Math.max(0, ...record.binding.address_leases.map((lease) => Date.parse(lease.expires_at) || 0));
          return Math.min(Date.parse(record.binding.expires_at) || 0, leaseExpiry);
        }));
        const expiryDelay = Number.isFinite(nextExpiry) ? Math.max(0, nextExpiry - Date.now()) : Infinity;
        const delay = Math.min(jitteredDelay, expiryDelay);
        bootstrapRefreshTimer = window.setTimeout(() => {
          pruneExpiredBootstrapBindings();
          void bootstrapCoordinator?.refresh()
            .catch((error: unknown) => {
              addLog(`Bootstrap refresh failed: ${error instanceof Error ? error.message : String(error)}`);
            })
            .finally(scheduleBootstrapRefresh);
        }, delay);
      };

      bindingRefreshInterval = window.setInterval(() => {
        void refreshContacts?.().catch((error: unknown) => {
          addLog(`Periodic libp2p binding refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }, 15 * 60 * 1000);
      void bootstrapCoordinator.refresh().catch((error: unknown) => {
        resolveBootstrapCandidatesReady?.();
        resolveBootstrapCandidatesReady = undefined;
        addLog(`Bootstrap source refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      }).finally(scheduleBootstrapRefresh);
      await bootstrapCandidatesReady;
      bootstrapCandidatesReadyForContactDials = true;
      await refreshContacts();
    };

    const clearStartupRetry = () => {
      if (startupRetryTimer === null) return;
      window.clearTimeout(startupRetryTimer);
      startupRetryTimer = null;
    };

    const scheduleStartupRetry = (error: unknown) => {
      if (!active || startupRetryTimer !== null || !shouldRetryBrowserLibp2pStartup(error)) return;
      const delayMs = getBrowserLibp2pStartupRetryDelay(startupRetryAttempt);
      startupRetryAttempt += 1;
      addLog(`Browser libp2p startup will retry in ${Math.round(delayMs / 1000)}s (attempt ${startupRetryAttempt})`);
      startupRetryTimer = window.setTimeout(() => {
        startupRetryTimer = null;
        const currentSocket = signallingSocketRef.current;
        libp2pRuntimeEnsureRef.current?.(
          currentSocket?.readyState === WebSocket.OPEN ? currentSocket : undefined
        );
      }, delayMs);
    };

    const ensureRuntime = (socket?: WebSocket) => {
      if (!active) return;
      clearStartupRetry();
      if (transport && sessions && refreshContacts) {
        if (socket?.readyState === WebSocket.OPEN) {
          libp2pBindingRefreshReadyRef.current = false;
          void refreshContacts().catch((error: unknown) => {
            addLog('Libp2p binding refresh after signalling reconnect failed: ' + (error instanceof Error ? error.message : String(error)));
          });
        }
        return;
      }
      if (startPromise) return;
      libp2pBindingRefreshReadyRef.current = false;
      startPromise = start(socket)
        .then(() => {
          startupRetryAttempt = 0;
        })
        .catch(async (error: unknown) => {
          libp2pBindingRefreshReadyRef.current = true;
          libp2pPreferredPeerIdsRef.current.clear();
          const pendingPeerIds = [...pendingLibp2pPeerIdsRef.current];
          pendingLibp2pPeerIdsRef.current.clear();
          const currentSocket = signallingSocketRef.current;
          if (active && currentSocket?.readyState === WebSocket.OPEN) {
            for (const peerId of pendingPeerIds) requestPeerOffer(peerId, peerManagersRef.current[peerId], currentSocket);
          }
          if (active) addLog('Browser libp2p application transport startup failed; WebRTC remains available: ' + (error instanceof Error ? error.message : String(error)));
          try {
            await stop();
          } catch (stopError) {
            addLog('Browser libp2p transport cleanup failed: ' + (stopError instanceof Error ? stopError.message : String(stopError)));
          }
          startPromise = null;
          scheduleStartupRetry(error);
        });
    };

    libp2pRuntimeEnsureRef.current = ensureRuntime;
    const initialSocket = signallingSocketRef.current;
    ensureRuntime(initialSocket?.readyState === WebSocket.OPEN ? initialSocket : undefined);

    return () => {
      active = false;
      clearStartupRetry();
      if (bindingRefreshInterval !== null) window.clearInterval(bindingRefreshInterval);
      if (bootstrapRefreshTimer !== null) window.clearTimeout(bootstrapRefreshTimer);
      if (peerIntroductionRefreshTimer !== null) window.clearInterval(peerIntroductionRefreshTimer);
      bootstrapCoordinator?.stop();
      if (bootstrapCoordinatorRef.current === bootstrapCoordinator) bootstrapCoordinatorRef.current = null;
      bootstrapCandidateIdsRef.current = [];
      pendingPeerIntroductionRequests.forEach(({ timer }) => window.clearTimeout(timer));
      pendingPeerIntroductionRequests.clear();
      queuedPeerIntroductionPacketsRef.current = [];
      introducedRecords.clear();
      if (requestPeerIntroductionsRef.current) requestPeerIntroductionsRef.current = null;
      if (peerIntroductionsPacketHandlerRef.current) peerIntroductionsPacketHandlerRef.current = null;
      bootstrapBindingByTransportPeer.clear();
      bootstrapRecordsByFingerprint.clear();
      bindingByTransportPeer.clear();
      recordsByFingerprint.clear();
      libp2pPreferredPeerIdsRef.current.clear();
      libp2pBindingRefreshReadyRef.current = false;
      libp2pFallbackPeerIdsRef.current.clear();
      pendingLibp2pPeerIdsRef.current.clear();
      libp2pPeerConnectRef.current = null;
      libp2pRefreshContactsRef.current = null;
      libp2pRefreshBootstrapRef.current = null;
      libp2pRuntimeEnsureRef.current = null;
      void stop().catch((error: unknown) => {
        addLog(`Browser libp2p transport shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
  }, [identity?.id, contactsLoaded]);

  useEffect(() => {
    if (import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED !== 'true' || signallingStatus !== 'connected') return;
    const socket = signallingSocketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    libp2pRuntimeEnsureRef.current?.(socket);
  }, [signallingStatus]);

  useEffect(() => {
    if (import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED !== 'true') return;
    const refresh = libp2pRefreshContactsRef.current;
    if (refresh) {
      void refresh().catch((error: unknown) => {
        addLog(`Libp2p contact binding refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }, [libp2pContactKey]);

  useEffect(() => {
    if (!identity?.id || serverUseMode !== 'server-assisted') return;
    const interval = window.setInterval(() => {
      addLog('30-second peer reconnect interval fired');
      const socket = signallingSocketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;

      let initiatedAttempts = 0;
      dedupeContactsByFingerprint(contactsRef.current).forEach((contact) => {
        if (!contact.fingerprint || contact.fingerprint === identity.id) return;
        if (!contact.online) return;
        if (activePeerAttemptsRef.current.has(contact.fingerprint) || initiatedAttempts >= 2) return;
        const manager = peerManagersRef.current[contact.fingerprint];
        const shouldReconnect = !manager
          || manager.needsReplacement()
          || !manager.isDataChannelOpen();

        if (shouldReconnect
          && !manager?.isNegotiating()
          && contact.lastConnectionStatus !== 'signalling'
          && contact.lastConnectionStatus !== 'connecting') {
          addLog(`Reconnect attempt to ${contact.fingerprint}`);
          requestPeerOffer(contact.fingerprint, manager, socket);
          initiatedAttempts += 1;
        }
      });
    }, 30000);

    return () => window.clearInterval(interval);
  }, [identity, serverUseMode]);

  useEffect(() => {
    if (!identity?.id) return;
    void handleRefreshHomeFeed();
  }, [identity?.id]);

  useEffect(() => {
    if (!identity?.id) return;
    const interval = window.setInterval(() => {
      void refreshTurnIceServers();
    }, 10 * 60 * 1000);
    return () => window.clearInterval(interval);
  }, [identity?.id]);

  useEffect(() => {
    if (!identity?.id) return;
    const p2pOnly = import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED === 'true';
    if (!p2pOnly && signallingStatus !== 'connected') return;
    void handleFetchDiscovery();
    if (signallingStatus !== 'connected') return;
    const store = objectStoreRef.current;
    if (!store) return;
    void getLatestIdentityObject(store, identity.publicKey)
      .then(async (profile) => {
        const publishedProfile = profile ?? await publishLocalIdentityProfile(identity, myProfileRef.current, false);
        await publishIdentityProfileToDiscovery(publishedProfile);
      })
      .catch((error: unknown) => addLog(`Failed to load signed identity profile for discovery publication: ${error instanceof Error ? error.message : String(error)}`));
  }, [identity?.id, signallingStatus]);

  useEffect(() => {
    if (!identity?.id
      || page !== 'discover'
      || import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED !== 'true') return;
    const interval = window.setInterval(() => {
      void handleFetchDiscovery();
    }, 90_000);
    return () => window.clearInterval(interval);
  }, [identity?.id, page]);

  useEffect(() => {
    const activePage = conversationPostId ? null : page;
    if (activePageRef.current === activePage) return;
    activePageRef.current = activePage;

    if (!identity?.id) return;
    if (activePage === 'discover' && signallingStatus === 'connected') void handleFetchDiscovery();
  }, [page, conversationPostId, identity?.id, signallingStatus]);

  useEffect(() => {
    if (!identity?.id || page !== 'home' || conversationPostId) return;
    void handleRefreshHomeFeed();
  }, [page, conversationPostId, identity?.id, contacts.length]);

  useEffect(() => {
    if (!identity?.id || !contactsLoaded || connectedPeerIds.length > 0 || signallingStatus !== 'connected' || peerPoolRequestedRef.current) return;
    const socket = signallingSocketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    peerPoolRequestedRef.current = true;
    void fetchPeerPool(socket).then((peerIds) => {
      setPossiblePeerIds(peerIds.filter((peerId) => peerId !== identity.id && !blockedPeersRef.current.has(peerId)));
      addLog(`Loaded ${peerIds.length} possible peers from discovery`);
    }).catch((error: unknown) => {
      addLog(`Peer pool request failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, [identity?.id, contactsLoaded, connectedPeerIds.length, signallingStatus]);

  useEffect(() => {
    if (!identity?.id || !contactsLoaded || signallingStatus !== 'connected' || popularPeersRequestedRef.current) return;
    const socket = signallingSocketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    popularPeersRequestedRef.current = true;
    void fetchPopularPeers(socket).then(async (peers) => {
      const verifiedPeers = await validatePopularPeerProfiles(peers);
      setPopularPeers(verifiedPeers.filter((peer) => peer.peer_id !== identity.id && !blockedPeersRef.current.has(peer.peer_id)));
    }).catch((error: unknown) => {
      addLog(`Popular peers request failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, [identity?.id, contactsLoaded, contacts, signallingStatus]);

  useEffect(() => {
    if (!identity?.id) return;
    const interval = window.setInterval(() => {
      addLog('60-second home-sync interval fired');
      const lastSync = localStorage.getItem('myceliumLastHomeSync');
      if (!lastSync) {
        void handleRefreshHomeFeed();
        return;
      }
      const elapsedMs = Date.now() - new Date(lastSync).getTime();
      if (elapsedMs >= 10 * 60 * 1000) {
        void handleRefreshHomeFeed();
      }
    }, 60000);
    return () => window.clearInterval(interval);
  }, [identity?.id]);

  async function handleAddContactFromKey(publicKey: string, displayName?: string) {
    if (blockedPeersRef.current.has(publicKey)) {
      addLog(`Refusing to add blocked peer: ${publicKey}`);
      return;
    }
    const fingerprint = await deriveFingerprint(publicKey);
    const contact: Contact = {
      publicKey,
      fingerprint,
      displayName,
      addedAt: new Date().toISOString(),
      followed: false
    };
    await saveContact(contact);
    setContacts((prev) => [...prev.filter((c) => c.publicKey !== publicKey), contact]);
    addLog(`Added contact ${fingerprint}`);
  }

  async function handleAddPeerByAddress(address: string) {
    if (!identity) return false;
    const normalized = address.trim();
    if (!normalized) return false;
    const peerId = parsePeerId(normalized);
    if (normalized.startsWith('@') && !peerId) {
      addLog('Could not add peer: the supplied @handle is invalid.');
      return false;
    }
    const blockedPeerAddress = peerId ?? normalized;
    if (blockedPeersRef.current.has(blockedPeerAddress)) {
      addLog(`Refusing to add blocked peer address: ${blockedPeerAddress}`);
      return false;
    }

    let fingerprint = peerId ?? normalized;
    let publicKey = peerId ?? normalized;

    if (!peerId && !normalized.includes(':') && !normalized.startsWith('myc:') && normalized.length > 40) {
      try {
        fingerprint = await deriveFingerprint(normalized);
      } catch {
        fingerprint = normalized;
      }
    }

    const existing = contacts.find((contact) => contact.fingerprint === fingerprint || contact.publicKey === publicKey);
    const connectedNow = objectTransportRef.current?.connectedPeers().includes(fingerprint) ?? false;
    const contact: Contact = {
      publicKey,
      fingerprint,
      displayName: existing?.displayName,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      followed: true,
      follower: existing?.follower,
      online: connectedNow || existing?.online === true,
      connected: connectedNow,
      lastConnectionStatus: existing?.lastConnectionStatus,
      lastSeen: connectedNow ? new Date().toISOString() : existing?.lastSeen,
      profile: existing?.profile,
      lastReadAt: existing?.lastReadAt
    };

    await saveContact(contact);
    setContacts((prev) => {
      const filtered = prev.filter((entry) => entry.fingerprint !== fingerprint);
      const next = dedupeContactsByFingerprint([...filtered, contact]);
      contactsRef.current = next;
      return next;
    });

    addLog(`Added peer address ${fingerprint}`);
    if (!existing?.followed) {
      addLog(`Following ${fingerprint}`);
    }

    const socket = signallingSocketRef.current;
    const manager = peerManagersRef.current[fingerprint];
    if (manager?.isDataChannelOpen()) {
      await sendPeerMetadata(manager, fingerprint, true);
      void syncFeedPeer(fingerprint);
    } else if (socket?.readyState === WebSocket.OPEN) {
      requestPeerOffer(fingerprint, manager, socket);
      addLog(`Attempting connection to ${fingerprint}`);
    } else if (serverUseModeRef.current === 'peer-only') {
      pendingLibp2pPeerIdsRef.current.add(fingerprint);
      const refreshBindings = libp2pRefreshContactsRef.current;
      if (refreshBindings) {
        void refreshBindings().catch((error: unknown) => {
          addLog(`Peer-only binding lookup failed for ${fingerprint}: ${error instanceof Error ? error.message : String(error)}`);
        });
        addLog(`Peer added. Checking local signed transport bindings for ${fingerprint}; discovery remains disabled.`);
      } else {
        addLog(`Peer added. Queued local signed-binding lookup for ${fingerprint}; discovery remains disabled.`);
      }
    } else {
      addLog('Peer added. Waiting for signalling connection to connect.');
    }
    return true;
  }

  async function handleToggleFollow(peerId: string) {
    const existing = contactsRef.current.find((c) => c.publicKey === peerId || c.fingerprint === peerId);
    const normalizedId = existing?.publicKey || existing?.fingerprint || peerId;
    const fingerprint = existing?.fingerprint || (isValidPeerFingerprint(peerId) ? peerId : await deriveFingerprint(peerId));
    const baseContact: Contact = existing ?? {
      publicKey: normalizedId,
      fingerprint,
      displayName: undefined,
      addedAt: new Date().toISOString(),
      followed: false
    };
    const connectedNow = objectTransportRef.current?.connectedPeers().includes(fingerprint) ?? false;
    const updated = {
      ...baseContact,
      publicKey: normalizedId,
      fingerprint,
      followed: !baseContact.followed,
      online: connectedNow || baseContact.online === true,
      connected: connectedNow,
      lastSeen: connectedNow ? new Date().toISOString() : baseContact.lastSeen
    };

    await saveContact(updated);
    setContacts((prev) => {
      const next = dedupeContactsByFingerprint(prev.map((c) => (c.publicKey === normalizedId || c.fingerprint === peerId || c.fingerprint === fingerprint ? updated : c)).concat(existing ? [] : [updated]));
      contactsRef.current = next;
      return next;
    });
    const socket = signallingSocketRef.current;
    const manager = peerManagersRef.current[fingerprint];
    if (manager?.isDataChannelOpen()) {
      await sendPeerMetadata(manager, fingerprint, updated.followed);
      if (updated.followed) void syncFeedPeer(fingerprint);
    } else if (socket?.readyState === WebSocket.OPEN) {
      requestPeerOffer(fingerprint, manager, socket);
    } else if (updated.followed && serverUseModeRef.current === 'peer-only') {
      pendingLibp2pPeerIdsRef.current.add(fingerprint);
      const refreshBindings = libp2pRefreshContactsRef.current;
      if (refreshBindings) {
        void refreshBindings().catch((error: unknown) => {
          addLog(`Peer-only follow binding lookup failed for ${fingerprint}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      addLog(`Following ${fingerprint}; checking cached and introduced signed transport bindings without signalling`);
    }
    addLog(`${updated.followed ? 'Following' : 'Unfollowed'} ${updated.fingerprint || updated.publicKey}`);
  }

  async function handleRemoveContact(publicKey: string) {
    await deleteContact(publicKey);
    setContacts((prev) => prev.filter((c) => c.publicKey !== publicKey));
    addLog(`Removed contact`);
  }

  const handleHidePost = async (postId: string) => {
    setHiddenPostIds((prev) => {
      const next = new Set(prev);
      next.add(postId);
      localStorage.setItem('hiddenPosts', JSON.stringify(Array.from(next)));
      return next;
    });
    const target = postViews.find((post) => post.object.object_id === postId);
    if (target) {
      await localPostMetadataStoreRef.current?.put(localPostMetadata({ ...target, hidden: true }));
      setPostViews((prev) => filterDeletedPostViews(upsertLocalPostView(prev, { ...target, hidden: true }), deletedPostIdsRef.current));
    }
  };

  const handleUnhidePost = async (postId: string) => {
    setHiddenPostIds((prev) => {
      const next = new Set(prev);
      next.delete(postId);
      localStorage.setItem('hiddenPosts', JSON.stringify(Array.from(next)));
      return next;
    });
    setHiddenDiscoveryIds((prev) => {
      const next = new Set(prev);
      next.delete(postId);
      localStorage.setItem('hiddenDiscovery', JSON.stringify(Array.from(next)));
      return next;
    });
    const target = postViews.find((post) => post.object.object_id === postId);
    if (target) {
      const next = { ...target, hidden: false };
      await localPostMetadataStoreRef.current?.put(localPostMetadata(next));
      setPostViews((prev) => filterDeletedPostViews(upsertLocalPostView(prev, next), deletedPostIdsRef.current));
      setDiscoveryPosts((prev) => filterDeletedPostViews(upsertLocalPostView(prev, next), deletedPostIdsRef.current));
    }
  };

  const handleHideDiscoveryPost = async (postId: string) => {
    setHiddenDiscoveryIds((prev) => {
      const next = new Set(prev);
      next.add(postId);
      localStorage.setItem('hiddenDiscovery', JSON.stringify(Array.from(next)));
      return next;
    });
    const target = discoveryPosts.find((post) => post.object.object_id === postId);
    if (target) {
      await localPostMetadataStoreRef.current?.put(localPostMetadata({ ...target, hidden: true }));
      setPostViews((prev) => filterDeletedPostViews(upsertLocalPostView(prev, { ...target, hidden: true }), deletedPostIdsRef.current));
      setDiscoveryPosts((prev) => filterDeletedPostViews(upsertLocalPostView(prev, { ...target, hidden: true }), deletedPostIdsRef.current));
    }
  };

  const handleLikePost = async (objectId: string) => {
    const target = discoveryPosts.find((post) => post.object.object_id === objectId) ?? postViews.find((post) => post.object.object_id === objectId);
    if (target && identity && target.object.author !== identity.publicKey) {
      const store = objectStoreRef.current;
      if (!store) throw new Error('Object store is unavailable');
      const chain = await cachePostChain(target.object, target.source ?? 'peer');
      if (chain.stopReason === 'invalid-object' || chain.storageFailures.includes(objectId)) {
        addLog(`Like cancelled: target post ${objectId} could not be validated and cached`);
        return;
      }
      const isLiked = getRecommendationSummary(objectId).recommended_by_me;
      const sequence = await recommendationSequenceStoreRef.current!.next(identity.publicKey);
      const recommendation = await createSignedRecommendationObject(objectId, isLiked ? 'withdraw' : 'recommend', sequence, createObjectIdentity(identity));
      await objectStoreRef.current?.put(recommendation);
      recommendationIndexRef.current.add(recommendation);
      setRecommendationRevision((revision) => revision + 1);
      setPostViews((prev) => filterDeletedPostViews(upsertLocalPostView(prev, target), deletedPostIdsRef.current));
      setDiscoveryPosts((prev) => filterDeletedPostViews(upsertLocalPostView(prev, target), deletedPostIdsRef.current));
      await localPostMetadataStoreRef.current?.put(localPostMetadata(target));
      const socket = signallingSocketRef.current;
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          await publishObject(recommendation, socket);
          addLog(`Published ${isLiked ? 'recommendation withdrawal' : 'recommendation'} to discovery`);
        } catch (error) {
          addLog(`Discovery recommendation publish failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        addLog('Discovery recommendation publish skipped: not connected to signalling server');
      }
      addLog(`Liked post ${objectId}`);
    }
  };

  const handleDislikePost = async (objectId: string) => {
    const target = postViews.find((post) => post.object.object_id === objectId) ?? discoveryPosts.find((post) => post.object.object_id === objectId);
    if (target) {
      const next = { ...target, notInterested: true };
      setPostViews((prev) => filterDeletedPostViews(upsertLocalPostView(prev, next), deletedPostIdsRef.current));
      setDiscoveryPosts((prev) => filterDeletedPostViews(upsertLocalPostView(prev, next), deletedPostIdsRef.current));
      await localPostMetadataStoreRef.current?.put(localPostMetadata(next));
      addLog(`Disliked post ${objectId}`);
    }
  };

  const submitDeleteRequest = async (target: DistributedObject) => {
    try {
      if (!identity) throw new Error('A local identity is required to delete an object');
      const store = objectStoreRef.current;
      if (!store || !isDeletionAwareObjectStore(store)) {
        throw new Error('Deletion-aware object storage is unavailable');
      }
      const request = await createDeleteRequest(target, createObjectIdentity(identity));
      if (!(await acceptDeleteRequest(request, store))) {
        throw new Error('The Delete Request was not accepted by local storage');
      }
      await handleAcceptedDeleteRequest(request);
      addLog(`Created and applied Delete Request ${request.object_id} for ${target.object_id}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setProfileNotice(`Could not delete this object: ${message}`);
      addLog(`Delete Request failed for ${target.object_id}: ${message}`);
    }
  };

  const handleDeletePost = async (objectId: string) => {
    const store = objectStoreRef.current;
    if (!store) return;
    const target = await store.get(objectId)
      ?? [...postViews, ...discoveryPosts, ...discoveryReplyPosts]
        .find((view) => view.object.object_id === objectId)?.object
      ?? null;
    if (!target) {
      setProfileNotice('This post is no longer available to delete.');
      return;
    }
    if (!window.confirm('Delete this post? This action will remove it from your feeds and propagate the deletion to peers. This cannot be undone.')) return;
    await submitDeleteRequest(target);
  };

  const handleDeleteMessage = async (objectId: string) => {
    const target = await objectStoreRef.current?.get(objectId);
    if (!target) {
      setProfileNotice('This message is no longer available to delete.');
      return;
    }
    await submitDeleteRequest(target);
  };

  async function handleCreatePost(
    publishToDiscovery = false,
    replyTo?: string,
    replyContent?: string,
    selectedMentions: readonly PostMention[] = [],
    contentOverride?: string,
    requireDiscoveryPublish = false
  ) {
    if (!identity) {
      if (requireDiscoveryPublish) throw new Error('Your identity is not ready yet. Please try publishing again.');
      return;
    }
    const discoverySocket = signallingSocketRef.current;
    if (requireDiscoveryPublish && (!discoverySocket || discoverySocket.readyState !== WebSocket.OPEN)) {
      throw new Error('Connect to Mycelium before publishing publicly. Your draft is still here.');
    }
    const isReply = Boolean(replyTo);
    const content = (isReply ? replyContent : contentOverride ?? newPostContent)?.trim() ?? '';
    if (!content) return;
    if (content.length > MAX_POST_CONTENT_LENGTH) {
      addLog(`Post cancelled: content exceeds the ${MAX_POST_CONTENT_LENGTH.toLocaleString()} character limit.`);
      return;
    }
    const mentions = isReply ? [] : mentionsPresentInText(content, selectedMentions);
    const tags = isReply ? [] : newPostTags.split(',').map((t) => t.trim()).filter(Boolean);
    const objectStore = objectStoreRef.current;
    if (!objectStore) throw new Error('Object store is unavailable');
    let replyTarget = replyTo
      ? [...postViews, ...discoveryPosts].find((post) => post.object.object_id === replyTo)
      : undefined;
    let verifiedReplyParent: DistributedObject | undefined;
    if (replyTo) {
      if (!/^[0-9a-f]{64}$/.test(replyTo)) {
        addLog(`Reply cancelled: invalid parent object ID ${replyTo}`);
        return;
      }
      let parentObject = await objectStore.get(replyTo);
      if (!parentObject && replyTarget) parentObject = replyTarget.object;
      if (!parentObject) parentObject = await resolvePostParentFromPeers(replyTo);
      if (!parentObject || parentObject.object_id !== replyTo || parentObject.object_type !== 'mycelium.post') {
        addLog(`Reply cancelled: parent post ${replyTo} is unavailable`);
        return;
      }
      const parentChain = await cachePostChain(parentObject, replyTarget?.source ?? 'peer');
      if (parentChain.stopReason === 'invalid-object' || parentChain.storageFailures.includes(replyTo)) {
        addLog(`Reply cancelled: parent post ${replyTo} could not be validated and cached`);
        return;
      }
      verifiedReplyParent = parentObject;
      if (!replyTarget || replyTarget.object.object_id !== replyTo) {
        replyTarget = createLocalPostView(
          parentObject as PostObject,
          await resolvePostAuthorFingerprint(parentObject.author),
          { source: 'peer' }
        );
      }
    }
    const objectIdentity = createObjectIdentity(identity);
    const imageSizes = await checkExternalImageSizes(content);
    const postObject = await createSignedObject({
      object_type: 'mycelium.post',
      created_at: new Date().toISOString(),
      payload: createPostObjectPayload(content, tags, mentions, replyTo, replyTarget?.authorFingerprint, imageSizes),
      replication_policy: {}
    }, objectIdentity) as PostObject;
    const storedLocally = await objectStore.put(postObject);
    const postChain = await ensurePostChainCached(postObject, objectStore, resolvePostParentFromPeers);
    logPostChainResult(postObject.object_id, postChain);

    const localPostView = createLocalPostView(postObject, identity.id, { source: 'local' });
    recordNewEligibleHomePosts([localPostView]);
    setPostViews((prev) => filterDeletedPostViews(upsertLocalPostView(prev, localPostView), deletedPostIdsRef.current));
    await localPostMetadataStoreRef.current?.put(localPostMetadata(localPostView));

    addLog(`Created and stored object post ${postObject.object_id}`);
    const postTransport = objectTransportRef.current;
    if (postTransport) {
      const signer: PacketSigner = (packet) => signString(identity.privateKey, canonicalize(packet));
      for (const chainObject of postChain.objects) {
        await replicateObject(identity.id, chainObject, postTransport, signer, new Set(), addLog);
      }
    }
    if (!isReply && contentOverride === undefined) {
      setNewPostContent('');
      setNewPostTags('');
    }

    if (replyTo) {
      const targetPost = replyTarget;
      const targetPeer = targetPost
        ? targetPost.authorFingerprint
        : undefined;
      if (targetPost && targetPeer && identity) {
        const replyIdentity = createObjectIdentity(identity);
        const replyObject = await createSignedObject({
          object_type: 'mycelium.reply',
          created_at: new Date().toISOString(),
          payload: createReplyObjectPayload(replyTo, targetPeer, postObject.object_id, content),
          replication_policy: {}
        }, replyIdentity);
        const replyResult = await sendReplyToAuthor(identity.id, replyObject, objectTransportRef.current!, targetPeer, (packet) => signString(identity.privateKey, canonicalize(packet)));
        addLog(replyResult.sent
          ? `Pushed reply object ${replyObject.object_id} to ${targetPeer}`
          : `Reply object ${replyObject.object_id} author ${targetPeer} is not connected`);
      }
    }

    await completePostDirectSharingAndDispatchFollowers(async () => {
      const objectTransport = objectTransportRef.current;
      const directlySharedMentionPeers = new Set<string>();
      for (const peerId of objectTransport?.connectedPeers() ?? []) {
        const contact = contacts.find((c) => c.fingerprint === peerId);
        const isMentionTarget = mentions.some((mention) => mention.peerId === peerId);
        if (((contact?.followed && contact.connected) || isMentionTarget) && objectTransport) {
          if (isMentionTarget) directlySharedMentionPeers.add(peerId);
          try {
            const sentCount = await sendObjectBatches(
              identity.id,
              peerId,
              postChain.objects,
              objectTransport,
              (packet) => signString(identity.privateKey, canonicalize(packet))
            );
            addLog(`Shared canonical post chain (${sentCount} objects) ending ${postObject.object_id} with connected ${isMentionTarget ? 'mentioned peer' : 'followed peer'} ${peerId}`);
          } catch (error) {
            addLog(`Failed to share post chain ending ${postObject.object_id} with ${peerId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      const directMentionTargets = [...new Set(mentions
        .map((mention) => mention.peerId)
        .filter((peerId) => !directlySharedMentionPeers.has(peerId)))];
      if (objectTransport && directMentionTargets.length > 0) {
        const results = await sendObjectToPeers(
          identity.id,
          postObject,
          directMentionTargets,
          objectTransport,
          (packet) => signString(identity.privateKey, canonicalize(packet))
        );
        for (const result of results) {
          addLog(result.sent
            ? `Pushed mentioned post ${postObject.object_id} directly to ${result.peerId}`
            : `Mentioned post ${postObject.object_id} direct delivery ${result.reachable ? `failed: ${result.error ?? 'unknown transport error'}` : 'skipped: peer is not connected'} for ${result.peerId}`);
        }
      }
    }, {
      post: postObject,
      storedLocally,
      localPublicKey: identity.publicKey,
      localFingerprint: identity.id,
      contacts: contactsRef.current,
      blockedPeers: blockedPeersRef.current,
      invalidateWebPushCapability: invalidateWebPushCapabilityLocally,
      ...(verifiedReplyParent ? { replyParent: verifiedReplyParent } : {}),
      dispatch: dispatchWebPushObject
    });

    if (verifiedReplyParent) {
      void dispatchLocalReplyToParent({
        reply: postObject,
        parent: verifiedReplyParent,
        storedLocally,
        localPublicKey: identity.publicKey,
        localFingerprint: identity.id,
        contacts: contactsRef.current,
        blockedPeers: blockedPeersRef.current,
        invalidateWebPushCapability: invalidateWebPushCapabilityLocally,
        dispatch: dispatchWebPushObject
      });
    }

    if (publishToDiscovery) {
      const socket = signallingSocketRef.current;
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          await publishObject(postObject, socket);
          addLog('Published canonical object to discovery');
        } catch (err: any) {
          addLog(`Discovery publish failed: ${err.message}`);
          if (requireDiscoveryPublish) {
            throw new Error('Mycelium could not publish this post right now. Your draft is still here; please try again.');
          }
        }
      } else {
        addLog('Discovery publish skipped: not connected to signalling server');
        if (requireDiscoveryPublish) {
          throw new Error('The connection was lost before your post could be published. Your draft is still here; please try again.');
        }
      }
    }
  }

  const blockedPeerSet = useMemo(() => new Set(myProfile.blockedPeers), [myProfile.blockedPeers]);
  const isBlockedPost = (post: LocalPostView) => blockedPeerSet.has(post.object.author) || blockedPeerSet.has(post.authorFingerprint);
  const isHiddenPost = (post: LocalPostView) => hiddenPostIds.has(post.object.object_id) || hiddenDiscoveryIds.has(post.object.object_id) || post.hidden === true;
  const visibleDiscoveryPosts = discoveryPosts.filter((post) => !isHiddenPost(post) && !isBlockedPost(post));
  const discoveryOnboardingVisiblePosts = discoveryOnboardingPosts.filter((post) => !isHiddenPost(post) && !isBlockedPost(post));

  const visibleContacts = useMemo(
    () => contacts.filter((contact) => {
      if (!contact.fingerprint) return false;
      if (identity && (contact.fingerprint === identity.id || contact.publicKey === identity.publicKey)) return false;
      return !blockedPeerSet.has(contact.fingerprint);
    }),
    [contacts, blockedPeerSet, identity]
  );

  const discoverFeedPosts = useMemo(() => {
    return [...visibleDiscoveryPosts].sort((a, b) => new Date(b.object.created_at).getTime() - new Date(a.object.created_at).getTime());
  }, [visibleDiscoveryPosts]);

  const allCachedPosts = mergeLocalPostViews(postViews, discoveryPosts);
  const visibleConversationPosts = allCachedPosts.filter((post) => !isHiddenPost(post) && !isBlockedPost(post));
  const locallyKnownReplyCounts = useMemo(() => {
    const cachedPosts = mergeLocalPostViews(mergeLocalPostViews(postViews, discoveryPosts), discoveryReplyPosts);
    const visiblePosts = cachedPosts.filter((post) => !isHiddenPost(post) && !isBlockedPost(post));
    return buildLocalDirectReplyCounts(visiblePosts);
  }, [postViews, discoveryPosts, discoveryReplyPosts, blockedPeerSet, hiddenPostIds, hiddenDiscoveryIds]);
  const activeConversationPost = conversationPostId
    ? allCachedPosts.find((post) => post.object.object_id === conversationPostId)
    : undefined;

  useEffect(() => {
    if (!conversationPostId || !activeConversationPost || !identity) return;
    let cancelled = false;
    setConversationAncestry({ postId: conversationPostId, loading: true });

    const resolveParentPost = async (parentId: string): Promise<LocalPostView | null> => {
      const cachedView = allCachedPosts.find((candidate) => candidate.object.object_id === parentId);
      if (cachedView) return cachedView;

      const store = objectStoreRef.current;
      if (!store) throw new Error('Object store is unavailable');
      let object = await store.get(parentId);
      if (!object) {
        const transport = objectTransportRef.current;
        const peers = transport?.connectedPeers().slice(0, 4) ?? [];
        let retrievalError: unknown;
        for (const peerId of peers) {
          if (!transport) break;
          try {
            object = await findObject(
              identity.id,
              peerId,
              parentId,
              transport,
              store,
              2,
              (request) => handleAcceptedDeleteRequest(request, false),
              (supplierPeerId, validatedObject) => observeValidatedObjectSupply(supplierPeerId, validatedObject, addLog, peerObservationIdentity)
            );
          } catch (error) {
            retrievalError = error;
            addLog(`Parent FIND via ${peerId} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (object) break;
        }
        if (!object && retrievalError) throw retrievalError;
      }
      if (!object || object.object_type !== 'mycelium.post') return null;

      const metadataStore = localPostMetadataStoreRef.current;
      const metadata = await metadataStore?.get(parentId);
      const authorFingerprint = metadata?.authorFingerprint ?? await resolvePostAuthorFingerprint(object.author);
      const parentView = createLocalPostView(object as PostObject, authorFingerprint, {
        ...(metadata?.source ? { source: metadata.source } : { source: 'peer' as const }),
        ...(metadata?.notInterested === undefined ? {} : { notInterested: metadata.notInterested }),
        ...(metadata?.hidden === undefined ? {} : { hidden: metadata.hidden })
      });
      if (metadataStore) await metadataStore.put(localPostMetadata(parentView));
      setPostViews((previous) => filterDeletedPostViews(upsertLocalPostView(previous, parentView), deletedPostIdsRef.current));
      return parentView;
    };

    void loadPostAncestry(activeConversationPost, allCachedPosts, resolveParentPost).then((result) => {
      if (!cancelled) setConversationAncestry({ postId: conversationPostId, loading: false, result });
    }).catch((error: unknown) => {
      if (cancelled) return;
      setConversationAncestry({ postId: conversationPostId, loading: false, error: true });
      addLog(`Conversation ancestry retrieval failed: ${error instanceof Error ? error.message : String(error)}`);
    });

    return () => {
      cancelled = true;
    };
  }, [conversationPostId, activeConversationPost?.object.object_id, identity?.id]);

  const visibleHomePosts = useMemo(() => {
    const followedContacts = contacts.filter((contact) => contact.followed);
    const followedAuthorKeys = new Set(
      followedContacts.flatMap((contact) => [contact.fingerprint, contact.publicKey])
    );
    const followedKeyDiagnostics = [...new Set(followedContacts.map((contact) => contact.publicKey).filter(Boolean))]
      .slice(0, 3)
      .map((publicKey) => `${publicKey.slice(0, 12)}…:${followedAuthorKeys.has(publicKey)}`);
    addLog(`Home feed followed keys: contacts=${followedContacts.length} sample=${followedKeyDiagnostics.join(',') || 'none'}`);
    const authoredByFollowed = (post: LocalPostView) =>
      followedAuthorKeys.has(post.object.author) || followedAuthorKeys.has(post.authorFingerprint);
    const followedPostCount = postViews.filter(authoredByFollowed).length;
    const visiblePostPool = mergeLocalPostViews(postViews, discoveryPosts)
      .filter((post) => !isHiddenPost(post) && !isBlockedPost(post));
    const afterFilterCount = postViews.filter((post) =>
      authoredByFollowed(post) && !isHiddenPost(post) && !isBlockedPost(post)
    ).length;
    const now = homeFeedClock;
    const ownAuthorKeys = new Set(
      [identity?.publicKey, identity?.id].filter((key): key is string => Boolean(key))
    );
    const ownAuthorMatches = visiblePostPool.filter((post) =>
      ownAuthorKeys.has(post.authorFingerprint) || ownAuthorKeys.has(post.object.author)
    );
    if (visiblePostPool.length > 0) {
      const firstPost = visiblePostPool[0];
      addLog(`Home feed own-author check: identity=${identity?.id?.slice(0, 12) ?? 'none'} `
        + `publicKey=${identity?.publicKey?.slice(0, 12) ?? 'none'} `
        + `ownMatches=${ownAuthorMatches.length}/${visiblePostPool.length} `
        + `firstAuthorFingerprint=${firstPost.authorFingerprint.slice(0, 12)} `
        + `firstAuthorKey=${firstPost.object.author.slice(0, 12)}`);
    }
    const baseline = selectHomeFeedBaselinePosts(visiblePostPool, followedAuthorKeys, ownAuthorKeys);
    const followedBaseline = selectFollowedPosts(visiblePostPool, followedAuthorKeys);
    const followedPostsInLastHour = countRecentFollowedPosts(followedBaseline, now);
    const followedPostIds = new Set(baseline.map((post) => post.object.object_id));
    followedPostsInLastHourRef.current = followedPostsInLastHour;
    followedPostIdsRef.current = followedPostIds;

    const alreadyInjectedIds = new Set(
      homeFeedInjectionSchedulerRef.current?.getState().injections.map((injection) => injection.postId) ?? []
    );
    const recommendationCandidates = selectRecommendationCandidates(
      visiblePostPool,
      getRecommendationSummary,
      {
        capacity: Math.max(0, homeFeedTargetPerHour - followedPostsInLastHour),
        localIdentity: identity?.publicKey ?? '',
        feedDay: new Date(now).toISOString().slice(0, 13),
        followedAuthorKeys,
        alreadySelectedIds: new Set([...followedPostIds, ...alreadyInjectedIds]),
        isHidden: isHiddenPost,
        isBlocked: isBlockedPost
      }
    ).sort((left, right) =>
      Date.parse(right.object.created_at) - Date.parse(left.object.created_at)
      || left.object.object_id.localeCompare(right.object.object_id)
    );
    const selectedIds = new Set([
      ...followedPostIds,
      ...recommendationCandidates.map((post) => post.object.object_id),
      ...alreadyInjectedIds
    ]);
    const discoveryCandidates = diversifyHomeFeedPosts(
      [...visibleDiscoveryPosts].filter((post) => !selectedIds.has(post.object.object_id)),
      `${identity?.id ?? 'anonymous'}:${Math.floor(now / (60 * 60 * 1000))}`
    );
    homeFeedInjectionCandidatesRef.current = {
      recommendations: recommendationCandidates,
      discovery: discoveryCandidates
    };
    const computedHomePosts = composeHomeFeed({
      baseline,
      recommendations: recommendationCandidates,
      discovery: visibleDiscoveryPosts,
      injections: homeFeedInjectionSchedulerRef.current?.getState().injections ?? [],
      getRecommendationSummary,
      replyCounts: locallyKnownReplyCounts
    });
    if (computedHomePosts.length > 0) {
      addLog(`Selector computed: final=${computedHomePosts.length} first-injectedAt=${computedHomePosts[0].injectedAt} first-created=${computedHomePosts[0].object.created_at.slice(0, 19)}`);
    }
    addLog(`Home feed selector: total posts=${postViews.length} followed=${followedPostCount} after-filter=${afterFilterCount} final=${computedHomePosts.length}`);
    return computedHomePosts;
  }, [postViews, discoveryPosts, contacts, identity, blockedPeerSet, hiddenPostIds, hiddenDiscoveryIds, recommendationRevision, homeFeedInjectionRevision, homeFeedTargetPerHour, homeFeedClock, locallyKnownReplyCounts]);

  const homeFeedInjectionCandidateRevision = [
    String(followedPostsInLastHourRef.current),
    ...[...followedPostIdsRef.current].sort(),
    '::',
    ...homeFeedInjectionCandidatesRef.current.recommendations.map((post) => post.object.object_id),
    '::',
    ...homeFeedInjectionCandidatesRef.current.discovery.map((post) => post.object.object_id)
  ].join('|');
  useEffect(() => {
    reconcileHomeFeedInjections();
  }, [homeFeedInjectionCandidateRevision, identity?.id, homeFeedTargetPerHour, reconcileHomeFeedInjections]);

  useEffect(() => {
    if (!identity?.id) return;
    const interval = window.setInterval(() => setHomeFeedClock(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, [identity?.id]);

  const localPeerPopularity = useMemo(() => {
    const localPackages = postViews.map((post) => {
      const payload = post.object.payload && typeof post.object.payload === 'object' && !Array.isArray(post.object.payload)
        ? post.object.payload as Record<string, unknown>
        : {};
      const replyAuthor = typeof payload.reply_to_author === 'string' ? payload.reply_to_author : undefined;
      const replyContact = replyAuthor
        ? contacts.find((contact) => contact.fingerprint === replyAuthor || contact.publicKey === replyAuthor)
        : undefined;
      const replyPeerId = replyContact?.fingerprint
        ?? (replyAuthor && isPeerFingerprint(replyAuthor) ? replyAuthor.toLowerCase() : undefined);
      return {
        object_id: post.object.object_id,
        author_peer_id: post.authorFingerprint,
        ...(replyPeerId ? { reply_to_author_peer_id: replyPeerId } : {})
      };
    });
    return estimateLocalPeerPopularity(
      peerPopularityObservations,
      Date.now(),
      localPackages,
      identity?.id ? new Set([identity.id]) : new Set()
    );
  }, [peerPopularityObservations, postViews, contacts, identity?.id]);

  const combinedPopularPeers = useMemo(() => {
    const combinedScores = combinePeerPopularityScores(popularPeers, localPeerPopularity);
    return combinedScores
      .filter((peer) => peer.peer_id !== identity?.id && !blockedPeerSet.has(peer.peer_id))
      .map((peer) => {
        const serverPeer = popularPeers.find((candidate) => candidate.peer_id === peer.peer_id);
        const knownContact = contacts.find((candidate) => (
          candidate.fingerprint === peer.peer_id || candidate.publicKey === peer.peer_id
        ));
        return {
          ...peer,
          ...(serverPeer?.identity_profile
            ? { identity_profile: serverPeer.identity_profile }
            : knownContact?.identityObject
              ? { identity_profile: knownContact.identityObject }
              : {})
        };
      });
  }, [popularPeers, localPeerPopularity, contacts, identity?.id, blockedPeerSet]);

  const suggestedPeoplePeerIds = useMemo(() => {
    const peerIds = new Set([
      ...possiblePeerIds,
      ...localPeerPopularity.map((peer) => peer.peer_id)
    ]);
    return [...peerIds].filter((peerId) => (
      peerId !== identity?.id && !blockedPeerSet.has(peerId)
    ));
  }, [possiblePeerIds, localPeerPopularity, identity?.id, blockedPeerSet]);

  const profileContact = profileContactId ? contactsRef.current.find((contact) => contact.fingerprint === profileContactId || contact.publicKey === profileContactId) : undefined;
  const profileAuthorIds = new Set([profileContactId, profileContact?.fingerprint, profileContact?.publicKey].filter((value): value is string => Boolean(value)));
  const profilePosts = profileContactId
    ? postViews
      // post.author is the raw public key, not the fingerprint - match on authorFingerprint too
      .filter((post) => profileAuthorIds.has(post.authorFingerprint) || profileAuthorIds.has(post.object.author))
      .filter((post) => !isHiddenPost(post))
      .filter((post) => !isBlockedPost(post))
      .sort((a, b) => new Date(b.object.created_at).getTime() - new Date(a.object.created_at).getTime())
    : [];

  const likedProfilePosts = profileContactId
    ? postViews.filter((post) => {
      const summary = getRecommendationSummary(post.object.object_id);
      return summary.active_recommenders.includes(profileContact?.publicKey ?? profileContactId) && !isHiddenPost(post) && !isBlockedPost(post);
    }).sort((a, b) => new Date(b.object.created_at).getTime() - new Date(a.object.created_at).getTime())
    : [];

  function currentNavigationState(): AppNavigationState {
    const storedState = readAppNavigationState(window.history.state);
    return {
      ...storedState,
      page,
      conversationPostId,
      focusedReplyId: conversationFocusPostId,
      profileContactId,
      relationshipOwnerId,
      relationshipTab,
      chatContactId,
      conversationReturnScrollTop: conversationPostId
        ? conversationReturnScrollTopRef.current
        : storedState.conversationReturnScrollTop
    };
  }

  function commitNavigation(target: AppNavigationState, mode: 'push' | 'replace' = 'push') {
    const pageContainer = document.getElementById('page-content');
    const current = currentNavigationState();
    const currentScrollTop = pageContainer?.scrollTop ?? current.scrollTop;
    const savedCurrent = { ...current, scrollTop: currentScrollTop };
    window.history.replaceState(
      withAppNavigationState(window.history.state, savedCurrent),
      '',
      window.location.href
    );

    if (mode === 'push') {
      const sameDestination = target.page === current.page
        && target.conversationPostId === current.conversationPostId
        && target.focusedReplyId === current.focusedReplyId
        && target.profileContactId === current.profileContactId
        && target.relationshipOwnerId === current.relationshipOwnerId
        && target.chatContactId === current.chatContactId;
      if (sameDestination) return;
      window.history.pushState(
        withAppNavigationState(window.history.state, target),
        '',
        window.location.href
      );
    } else {
      window.history.replaceState(
        withAppNavigationState(window.history.state, target),
        '',
        window.location.href
      );
    }

    setPage(target.page);
    setConversationPostId(target.conversationPostId);
    setConversationFocusPostId(target.focusedReplyId);
    setProfileContactId(target.profileContactId);
    profileContactIdRef.current = target.profileContactId;
    setRelationshipOwnerId(target.relationshipOwnerId);
    setRelationshipTab(target.relationshipTab);
    setChatContactId(target.chatContactId);
    if (target.chatContactId) setSelectedContactId(target.chatContactId);
    conversationReturnScrollTopRef.current = target.conversationReturnScrollTop ?? 0;
    pendingScrollRestoreRef.current = target.scrollTop;
    setNavigationRevision((revision) => revision + 1);
  }

  function handlePageChange(nextPage: PageKey) {
    const pageContainer = document.getElementById('page-content');
    const currentScrollTop = pageContainer?.scrollTop ?? 0;
    setPageScrollPositions((previous) => ({ ...previous, [page]: currentScrollTop }));
    commitNavigation({
      page: nextPage,
      conversationPostId: null,
      focusedReplyId: null,
      profileContactId: null,
      relationshipOwnerId: null,
      relationshipTab,
      chatContactId: null,
      scrollTop: pageScrollPositions[nextPage] ?? 0,
      conversationReturnScrollTop: null
    });
  }

  function handleBackToMessages() {
    commitNavigation({
      ...currentNavigationState(),
      page: 'messages',
      conversationPostId: null,
      focusedReplyId: null,
      profileContactId: null,
      relationshipOwnerId: null,
      chatContactId: null,
      scrollTop: pageScrollPositions.messages ?? 0,
      conversationReturnScrollTop: null
    }, 'replace');
  }

  function handleOpenRelationships(ownerId: string, tab: RelationshipTab) {
    commitNavigation({
      ...currentNavigationState(),
      page: 'relationships',
      conversationPostId: null,
      focusedReplyId: null,
      profileContactId: null,
      relationshipOwnerId: ownerId,
      relationshipTab: tab,
      chatContactId: null,
      scrollTop: pageScrollPositions.relationships ?? 0,
      conversationReturnScrollTop: null
    });
  }

  function handleRelationshipTabChange(tab: RelationshipTab) {
    if (tab === relationshipTab) return;
    commitNavigation({
      ...currentNavigationState(),
      relationshipTab: tab
    }, 'replace');
  }

  function handleOpenConversation(postId: string, focusedReplyId?: string) {
    const current = currentNavigationState();
    const returnScrollTop = current.conversationPostId
      ? conversationReturnScrollTopRef.current
      : document.getElementById('page-content')?.scrollTop ?? 0;
    commitNavigation({
      ...current,
      conversationPostId: postId,
      focusedReplyId: focusedReplyId ?? null,
      scrollTop: 0,
      conversationReturnScrollTop: returnScrollTop
    });
  }

  function handleLeaveConversation() {
    if (!conversationPostId) return;
    const current = currentNavigationState();
    commitNavigation({
      ...current,
      conversationPostId: null,
      focusedReplyId: null,
      scrollTop: conversationReturnScrollTopRef.current,
      conversationReturnScrollTop: null
    });
  }

  function handleOpenParentConversation(parentPostId: string, currentPostId: string) {
    handleOpenConversation(parentPostId, currentPostId);
  }

  const handleToggleHeader = () => {
    setCollapsedHeader((prev) => !prev);
  };

  const handleHidePeer = (peerId: string) => {
    if (!peerId) return;
    setMyProfile((prev) => {
      const nextHidden = Array.from(new Set([...prev.hiddenPeers, peerId]));
      const nextProfile = { ...prev, hiddenPeers: nextHidden };
      localStorage.setItem('myProfile', JSON.stringify(nextProfile));
      return nextProfile;
    });
  };

  const handleBlockPeer = (peerId: string) => {
    if (!peerId) return;
    const manager = peerManagersRef.current[peerId];
    if (manager) {
      manager.closeConnection();
      delete peerManagersRef.current[peerId];
    }
    setMyProfile((prev) => {
      const nextBlocked = Array.from(new Set([...prev.blockedPeers, peerId]));
      const nextHidden = Array.from(new Set([...prev.hiddenPeers, peerId]));
      const nextProfile = { ...prev, blockedPeers: nextBlocked, hiddenPeers: nextHidden };
      localStorage.setItem('myProfile', JSON.stringify(nextProfile));
      return nextProfile;
    });
    setContacts((prev) => prev.filter((candidate) => candidate.fingerprint !== peerId));
    setPostViews((prev) => prev.filter((post) => post.authorFingerprint !== peerId && post.object.author !== peerId));
    setDiscoveryPosts((prev) => prev.filter((post) => post.object.author !== peerId && post.authorFingerprint !== peerId));
    setSelectedContactId((current) => (current === peerId ? null : current));
    setChatContactId((current) => (current === peerId ? null : current));
    setProfileContactId((current) => (current === peerId ? null : current));
  };

  const handleUnblockPeer = (peerId: string) => {
    if (!peerId) return;
    setMyProfile((prev) => {
      const nextProfile = {
        ...prev,
        blockedPeers: prev.blockedPeers.filter((id) => id !== peerId),
        hiddenPeers: prev.hiddenPeers.filter((id) => id !== peerId)
      };
      localStorage.setItem('myProfile', JSON.stringify(nextProfile));
      return nextProfile;
    });
  };

  const handleSaveProfile = async () => {
    if (!profileHasUnsavedChanges || !identity) return;
    const revision = profileEditRevisionRef.current;
    const persistedProfile = {
      ...myProfile,
      displayName: myProfile.displayName.trim(),
      bio: myProfile.bio.trim(),
      blockedPeers: myProfile.blockedPeers,
      hiddenPeers: myProfile.hiddenPeers
    };
    const snapshot = editableProfileSnapshot(persistedProfile);
    myProfileRef.current = persistedProfile;
    setMyProfile(persistedProfile);
    setSavedProfileSnapshot(snapshot);
    localStorage.setItem('myProfile', JSON.stringify(persistedProfile));
    setProfileSaveStatus('Saving profile…');
    addLog('Profile saved locally');

    try {
      await publishLocalIdentityProfile(identity, persistedProfile);
      if (profileEditRevisionRef.current === revision) setProfileSaveStatus('Profile saved.');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addLog(`Failed to publish signed profile: ${message}`);
      if (profileEditRevisionRef.current === revision) {
        setProfileSaveStatus(`Saved on this device, but could not publish the profile: ${message}`);
      }
    }

    contacts.forEach((contact) => {
      if (!contact.connected) return;
      const manager = peerManagersRef.current[contact.fingerprint];
      if (manager) {
        void sendPeerMetadata(manager, contact.fingerprint)
          .catch((error: unknown) => addLog(`Failed to send profile to ${contact.fingerprint}: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
  };

  useEffect(() => {
    const pageContainer = document.getElementById('page-content');
    if (!pageContainer) return;
    if (conversationPostId && conversationFocusPostId) {
      pendingScrollRestoreRef.current = null;
      return;
    }
    const pendingScrollTop = pendingScrollRestoreRef.current;
    pageContainer.scrollTop = pendingScrollTop ?? pageScrollPositions[page] ?? 0;
    pendingScrollRestoreRef.current = null;
  }, [identity, page, conversationPostId, conversationFocusPostId, navigationRevision, pageScrollPositions]);

  async function handleRefreshHomeFeed() {
    if (!identity) return;

    const socket = signallingSocketRef.current;
    const followedPeers = contactsRef.current.filter((contact) => contact.followed && contact.fingerprint !== identity.id);

    if (followedPeers.length === 0) return;

    for (const contact of followedPeers) {
      const manager = peerManagersRef.current[contact.fingerprint];
      if (socket?.readyState === WebSocket.OPEN
        && (!manager || !manager.isDataChannelOpen())
        && contact.online) {
        const channelState = manager?.getDataChannelState() ?? 'missing';
        if (channelState === 'closed' || channelState === 'missing') {
          requestPeerOffer(contact.fingerprint, manager, socket);
          addLog(`Reconnecting to ${contact.fingerprint} to fetch home updates`);
        }
      }
    }

    const connectedFollowedPeers = followedPeers
      .filter((contact) => peerManagersRef.current[contact.fingerprint]?.isDataChannelOpen())
      .map((contact) => contact.fingerprint);
    let nextPeerIndex = 0;
    const workers = Array.from({ length: Math.min(3, connectedFollowedPeers.length) }, async () => {
      while (nextPeerIndex < connectedFollowedPeers.length) {
        const index = nextPeerIndex++;
        await syncFeedPeer(connectedFollowedPeers[index]);
      }
    });
    await Promise.all(workers);

    localStorage.setItem('myceliumLastHomeSync', new Date().toISOString());
  }

  async function handleFetchDiscovery() {
    const requestId = ++discoveryOnboardingRequestRef.current;
    const socket = signallingSocketRef.current;
    const p2pOnly = import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED === 'true';
    if (!p2pOnly && (!socket || socket.readyState !== WebSocket.OPEN)) {
      setDiscoveryOnboardingStatus('unavailable');
      addLog('Discovery fetch skipped: neither P2P discovery nor signalling is available');
      return;
    }
    setDiscoveryOnboardingStatus('loading');
    addLog('Refreshing discovery posts');
    try {
      let items: DistributedObject[];
      if (p2pOnly) {
        const store = objectStoreRef.current;
        const objectTransport = objectTransportRef.current;
        if (!store) throw new Error('Local object storage is unavailable');
        const [cachedPosts, cachedRecommendations] = await Promise.all([
          store.query({ object_type: 'mycelium.post' }),
          store.query({ object_type: 'mycelium.recommendation' })
        ]);
        const peers = objectTransport?.connectedPeers() ?? [];
        let peerObjects: DistributedObject[] = [];
        if (objectTransport && peers.length > 0 && identityRef.current) {
          const findTransport = wrapFindTransport({
            objectTransport,
            signPacket: (packet) => signString(identityRef.current!.privateKey, canonicalize(packet))
          });
          const createdAfter = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
          const [postsResult, recommendationsResult] = await Promise.all([
            collectFindResults({
              transport: findTransport,
              sender: identityRef.current.id,
              criteria: { object_type: 'mycelium.post', created_after: createdAfter, limit: 200, order: 'created_at_desc' },
              onValidatedObject: (peerId, object) => observeValidatedObjectSupply(peerId, object, addLog, peerObservationIdentity),
              fanout: 4,
              timeoutMs: 7000,
              graceMs: 1000
            }),
            collectFindResults({
              transport: findTransport,
              sender: identityRef.current.id,
              criteria: { object_type: 'mycelium.recommendation', created_after: createdAfter, limit: 200, order: 'created_at_desc' },
              onValidatedObject: (peerId, object) => observeValidatedObjectSupply(peerId, object, addLog, peerObservationIdentity),
              fanout: 4,
              timeoutMs: 7000,
              graceMs: 1000
            })
          ]);
          peerObjects = [...postsResult.objects, ...recommendationsResult.objects];
          addLog('P2P Discover queried ' + peers.length + ' connected peers; received ' + peerObjects.length + ' objects');
        }
        items = [...cachedPosts, ...cachedRecommendations, ...peerObjects];
      } else {
        items = await fetchDiscovery(socket!, 20);
      }
      const validated = await validateDiscoveryObjects(items);
      const createView = async (object: PostObject): Promise<LocalPostView> => {
        const knownContact = contactsRef.current.find((contact) =>
          contact.fingerprint === object.author || contact.publicKey === object.author
        );
        const authorFingerprint = knownContact?.fingerprint || (isValidPeerFingerprint(object.author) ? object.author : await deriveFingerprint(object.author).catch(() => object.author));
        return createLocalPostView(object, authorFingerprint, {
          source: 'discovery'
        });
      };
      const [verifiedPosts, verifiedReplies] = await Promise.all([
        Promise.all(validated.posts.map(createView)),
        Promise.all(validated.replies.map(createView))
      ]);
      const displayedPosts = p2pOnly
        ? selectP2PDiscoverySample([...verifiedPosts, ...verifiedReplies], validated.recommendations, 20)
        : verifiedPosts;
      const recommendationChanges = recommendationIndexRef.current.addAll(validated.recommendations);
      if (recommendationChanges > 0) setRecommendationRevision((revision) => revision + 1);
      const discoveryStore = objectStoreRef.current;
      if (discoveryStore) {
        const knownPostIds = new Set((await Promise.all(
          verifiedPosts.map(async (view) => await discoveryStore.get(view.object.object_id) ? view.object.object_id : null)
        )).filter((postId): postId is string => postId !== null));
        for (const recommendation of validated.recommendations) {
          try {
            await discoveryStore.put(recommendation);
          } catch (error) {
            addLog(`Discovery recommendation storage failed for ${recommendation.object_id}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const expanded = await expandObjectsWithPostChains(
          verifiedPosts.map((view) => view.object),
          discoveryStore,
          resolvePostParentFromPeers
        );
        const newlyCachedPostIds = new Set(expanded.chains.flatMap((chain) => chain.newlyCachedObjectIds));
        expanded.chains.forEach((chain) => {
          if (!chain.complete || chain.storageFailures.length > 0) {
            logPostChainResult(chain.objects[chain.objects.length - 1]?.object_id ?? 'unknown', chain);
          }
        });
        verifiedPosts
          .filter((view) => newlyCachedPostIds.has(view.object.object_id))
          .forEach((view) => void notifyNewlyAcceptedObject(view.object));
        recordNewEligibleHomePosts(verifiedPosts.filter((view) => !knownPostIds.has(view.object.object_id)));
      }
      void replyUnread.discover([...verifiedPosts, ...verifiedReplies].map((post) => post.object));
      setDiscoveryReplyPosts((previous) => filterDeletedPostViews(mergeLocalPostViews(previous, verifiedReplies), deletedPostIdsRef.current));
      setDiscoveryPosts((prev) => {
        const merged = mergeLocalPostViews(prev, displayedPosts);
        return filterDeletedPostViews(merged, deletedPostIdsRef.current)
          .sort((a, b) => new Date(b.object.created_at).getTime() - new Date(a.object.created_at).getTime());
      });
      if (requestId === discoveryOnboardingRequestRef.current) {
        setDiscoveryOnboardingPosts(filterDeletedPostViews(displayedPosts, deletedPostIdsRef.current).slice(0, 20));
        setDiscoveryOnboardingStatus('ready');
      }
      addLog(`Discovery result: received=${items.length} posts=${verifiedPosts.length} replies=${verifiedReplies.length} recommendations=${validated.recommendations.length} unsupported=${validated.unsupportedCount} invalid=${validated.invalidCount}`);
    } catch (err: any) {
      const message = err?.message || String(err);
      if (requestId === discoveryOnboardingRequestRef.current) setDiscoveryOnboardingStatus('unavailable');
      addLog(`Discovery fetch failed (${signalEndpoint}): ${message}`);
    }
  }

  async function handleCreateIdentity() {
    await ensureTurnIceServers();
    const identityRecord = await createLocalIdentityRecord();
    const identityId = identityRecord.id;
    await saveIdentity(identityRecord);
    await publishLocalIdentityProfile({ ...identityRecord, id: identityId }, myProfileRef.current);
    setIdentity(identityRecord);
  }

  async function handleCompleteWelcome(displayName: string, nextStep: 'discover' | 'home') {
    const nextProfile = {
      ...myProfileRef.current,
      displayName: displayName.trim()
    };
    localStorage.setItem('myProfile', JSON.stringify(nextProfile));
    if (nextStep === 'home') {
      completeWelcomeOnboarding(localStorage);
    }
    myProfileRef.current = nextProfile;
    setMyProfile(nextProfile);
    setSavedProfileSnapshot(editableProfileSnapshot(nextProfile));
    setWelcomeWizardOpen(false);
    handlePageChange('home');
    if (nextStep === 'discover') {
      setDiscoveryOnboardingOpen(true);
    }

    if (identity) {
      void publishLocalIdentityProfile(identity, nextProfile)
        .catch((error: unknown) => addLog(`Failed to publish welcome profile: ${error instanceof Error ? error.message : String(error)}`));
      contactsRef.current.forEach((contact) => {
        if (!contact.connected) return;
        const manager = peerManagersRef.current[contact.fingerprint];
        if (manager) {
          void sendPeerMetadata(manager, contact.fingerprint)
            .catch((error: unknown) => addLog(`Failed to send welcome profile to ${contact.fingerprint}: ${error instanceof Error ? error.message : String(error)}`));
        }
      });
    }
  }

  async function handleExportIdentity(passphrase: string) {
    if (!identity) return;

    const backupPayload = await createIdentityBackupPayload(identity);
    let encryptedPayload: VaultBlob | undefined;
    if (passphrase.length > 0) {
      try {
        encryptedPayload = await encryptJsonPayload(backupPayload, passphrase);
      } catch (error) {
        addLog(`Identity backup encryption failed: ${error instanceof Error ? error.message : String(error)}`);
        throw new Error('Could not encrypt the identity backup.');
      }
    }

    const exportPayload = {
      ...(encryptedPayload
        ? { format: 'mycelium-encrypted-identity-backup', encryptedPayload }
        : backupPayload)
    };

    const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'mycelium-identity-backup.json';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  async function handleExportLocalObservations() {
    const observations = await exportLocalObservations();
    const blob = new Blob([JSON.stringify(observations, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'mycelium-local-observations.json';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  useEffect(() => {
    if (!import.meta.env.DEV || import.meta.env.VITE_E2E_TEST_API !== 'true' || !identity) return;
    const findObjectsByQuery = async (
      peerId: string,
      objectType: string,
      authorConnected?: boolean,
      ttl = 1
    ) => {
      const localIdentity = identityRef.current;
      const transport = objectTransportRef.current;
      if (!localIdentity || !transport || !transport.connectedPeers().includes(peerId)) {
        throw new Error(`FIND target ${peerId} is not connected`);
      }
      const requestId = createPacketId();
      const packet = await buildFindPacket(
        localIdentity.id,
        peerId,
        [],
        undefined,
        requestId,
        ttl,
        localIdentity.id,
        new Date(Date.now() + 15_000).toISOString(),
        {
          object_type: objectType,
          ...(authorConnected === undefined ? {} : { author_connected: authorConnected }),
          limit: 50
        }
      );
      const findTransport = wrapFindTransport({
        objectTransport: transport,
        signPacket: (unsignedPacket) => signString(localIdentity.privateKey, canonicalize(unsignedPacket))
      });
      const response = await new Promise<{ peerId: string; packet: FindResponsePacket }>((resolve, reject) => {
        let settled = false;
        let timeout = 0;
        const unsubscribe = transport.onPacket((sourcePeerId, responsePacket) => {
          if (settled || sourcePeerId !== peerId || responsePacket.type !== 'FIND_RESPONSE'
            || responsePacket.payload.requestId !== requestId) return;
          settled = true;
          window.clearTimeout(timeout);
          unsubscribe();
          resolve({ peerId: sourcePeerId, packet: responsePacket as FindResponsePacket });
        });
        timeout = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          unsubscribe();
          reject(new Error(`FIND request ${requestId} timed out at ${peerId}`));
        }, 15_000);
        void findTransport.send(peerId, packet).catch((error: unknown) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timeout);
          unsubscribe();
          reject(error);
        });
      });
      const candidates = Array.isArray(response.packet.payload.objects)
        ? response.packet.payload.objects
        : response.packet.payload.object ? [response.packet.payload.object] : [];
      return {
        responderPeerId: response.peerId,
        requestId,
        authors: candidates.map((object) => object.author)
      };
    };
    window.__MYCELIUM_E2E__ = {
      state: () => ({
        identityId: identityRef.current?.id ?? '',
        connectedPeers: objectTransportRef.current?.connectedPeers() ?? [],
        signallingStatus: signallingStatusRef.current,
        serverUseMode: serverUseModeRef.current,
        activePeerAttemptIds: [...activePeerAttemptsRef.current],
        followingPeerIds: contactsRef.current.filter((contact) => contact.followed).map((contact) => contact.fingerprint),
        contacts: contactsRef.current.map((contact) => ({
          peerId: contact.fingerprint,
          followed: contact.followed,
          follower: contact.follower === true,
          dmEncryptionKeyAvailable: Boolean(contact.encryptionPublicKey)
        })),
        discoveryPostIds: discoveryPostIdsRef.current,
        localBootstrapBindingAvailable: Boolean(browserLibp2pTransportRef.current?.getLocalBinding()),
        bootstrapCoordinatorReady: Boolean(bootstrapCoordinatorRef.current),
        bootstrapCandidateIds: bootstrapCandidateIdsRef.current,
        localTransportPeerId: browserLibp2pTransportRef.current?.localPeerId ?? null,
        logs: logsRef.current.map((entry) => entry.text)
      }),
      connectPeer: async (peerId) => {
        const socket = signallingSocketRef.current;
        if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Signalling is not connected');
        requestPeerOffer(peerId, peerManagersRef.current[peerId], socket, true);
      },
      disconnectPeer: (peerId) => closeAndRemoveAuthenticatedPeerManager(peerId),
      getLocalBootstrapBinding: () => browserLibp2pTransportRef.current?.getLocalBinding() ?? null,
      importBootstrapBinding: async (record) => {
        const { importManualBootstrapBinding } = await import('./services/manual-bootstrap-bindings');
        const imported = await importManualBootstrapBinding(JSON.stringify(record), {
          namespace: import.meta.env.VITE_LIBP2P_NETWORK_NAMESPACE?.trim() || 'mycelium:mainnet',
          configuredRelayMultiaddr: import.meta.env.VITE_LIBP2P_RELAY_MULTIADDR
        });
        for (let attempt = 0; attempt < 50 && !bootstrapCoordinatorRef.current; attempt += 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 100));
        }
        if (!bootstrapCoordinatorRef.current) throw new Error('Bootstrap coordinator did not start');
        await bootstrapCoordinatorRef.current.refresh();
        return imported.binding.mycelium_fingerprint;
      },
      refreshBootstrap: async () => {
        for (let attempt = 0; attempt < 50 && !bootstrapCoordinatorRef.current; attempt += 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 100));
        }
        if (!bootstrapCoordinatorRef.current) throw new Error('Bootstrap coordinator did not start');
        await bootstrapCoordinatorRef.current.refresh();
      },
      fetchP2PDiscovery: async () => {
        if (import.meta.env.VITE_LIBP2P_RUNTIME_ENABLED !== 'true') {
          throw new Error('P2P discovery is not enabled in this test app');
        }
        await handleFetchDiscovery();
      },
      sendAuthenticatedProfile: async (peerId) => {
        const manager = peerManagersRef.current[peerId];
        if (!manager?.isDataChannelOpen()) throw new Error(`Peer ${peerId} is not connected`);
        await sendPeerMetadata(manager, peerId);
      },
      sendDirectMessage: async (peerId, plaintext) => {
        const contact = contactsRef.current.find((candidate) => candidate.fingerprint === peerId);
        const service = dmServiceRef.current;
        if (!contact || !service) throw new Error('Direct-message contact or service is unavailable');
        return service.sendMessage(contact.publicKey, plaintext);
      },
      readConversation: async (peerId) => {
        const localIdentity = identityRef.current;
        const store = objectStoreRef.current;
        const contact = contactsRef.current.find((candidate) => candidate.fingerprint === peerId);
        if (!localIdentity || !store || !contact) throw new Error('Conversation identity, storage, or contact is unavailable');
        const outbox = outboxStoreRef.current;
        return loadConversation({
          store,
          identity: {
            id: localIdentity.id ?? localIdentity.key,
            publicKey: localIdentity.publicKey,
            privateKey: localIdentity.privateKey,
            encryptionPublicKey: localIdentity.encryptionPublicKey,
            encryptionPrivateKey: localIdentity.encryptionPrivateKey
          },
          counterparty: contact.publicKey,
          resolveSenderEncryptionKey: (publicKey) => {
            const sender = contactsRef.current.find((candidate) => candidate.publicKey === publicKey);
            return sender ? getContactEncryptionKey(sender) : null;
          },
          getOutboxEntry: (objectId) => outbox?.get(objectId) ?? Promise.resolve(null)
        });
      },
      discoverConnectedPeerProfiles: async () => {
        const discoveredPeerIds = await discoverConnectedPeerProfiles();
        return {
          discoveredPeerIds,
          connectedPeerIds: objectTransportRef.current?.connectedPeers() ?? [],
          activeAttemptPeerIds: [...activePeerAttemptsRef.current]
        };
      },
      followPeer: async (peerId, followed) => {
        const contact = contactsRef.current.find((candidate) => (
          candidate.fingerprint === peerId || candidate.publicKey === peerId
        ));
        if (Boolean(contact?.followed) !== followed) await handleToggleFollow(peerId);
      },
      refreshHomeFeed: async () => handleRefreshHomeFeed(),
      identityProfiles: async () => {
        const store = objectStoreRef.current;
        if (!store) throw new Error('Object store is not ready');
        return Promise.all((await getLatestIdentityObjects(store)).map(async (profile) => ({
          peerId: await deriveFingerprint(profile.author),
          author: profile.author,
          objectId: profile.object_id
        })));
      },
      identityProfile: async (peerId) => {
        const store = objectStoreRef.current;
        const localIdentity = identityRef.current;
        if (!store || !localIdentity) throw new Error('Object store is not ready');
        const profile = await getLatestIdentityObject(store, localIdentity.publicKey);
        if (!profile || await deriveFingerprint(profile.author) !== peerId) {
          throw new Error(`Identity profile is unavailable for ${peerId}`);
        }
        return profile;
      },
      cacheIdentityProfile: async (profile, peerId) => {
        const store = objectStoreRef.current;
        if (!store) throw new Error('Object store is not ready');
        if (!await storeRequestedIdentityProfile(store, profile, peerId)) {
          throw new Error(`Identity profile validation failed for ${peerId}`);
        }
      },
      findIdentityProfiles: (peerId, authorConnected, ttl = 1) =>
        findObjectsByQuery(peerId, IDENTITY_OBJECT_TYPE, authorConnected, ttl),
      findObjectsByQuery,
      findObject: async (objectId, peerId) => {
        const localIdentity = identityRef.current;
        const store = objectStoreRef.current;
        const transport = objectTransportRef.current;
        if (!localIdentity || !store || !transport) throw new Error('Object transport is not ready');
        let requestId = '';
        const found = await findObject(
          localIdentity.id,
          peerId,
          objectId,
          transport,
          store,
          2,
          undefined,
          (supplierPeerId, object) => observeValidatedObjectSupply(supplierPeerId, object, addLog, peerObservationIdentity),
          (startedRequestId) => { requestId = startedRequestId; }
        );
        return found
          ? { found: true, objectId: found.object_id, requestId }
          : { found: false, requestId };
      },
      createLocalTestPost: async (content) => {
        const localIdentity = identityRef.current;
        const store = objectStoreRef.current;
        if (!localIdentity || !store) throw new Error('Identity or object store is not ready');
        const object = await createSignedObject({
          object_type: 'mycelium.post',
          created_at: new Date().toISOString(),
          payload: createPostObjectPayload(content, []),
          replication_policy: {}
        }, createObjectIdentity(localIdentity)) as PostObject;
        await store.put(object);
        return object.object_id;
      },
      objectIdForPost: async (content) => {
        const objects = await objectStoreRef.current?.query();
        return objects?.find((object) => {
          if (object.object_type !== 'mycelium.post' || !object.payload
            || typeof object.payload !== 'object' || Array.isArray(object.payload)) return false;
          return object.payload.content === content;
        })?.object_id ?? null;
      },
      deleteObject: async (objectId) => {
        const store = objectStoreRef.current;
        if (!store) throw new Error('Object store is not ready');
        await store.delete(objectId);
      },
      sendObject: async (objectId, peerId) => {
        const localIdentity = identityRef.current;
        const store = objectStoreRef.current;
        const transport = objectTransportRef.current;
        if (!localIdentity || !store || !transport) throw new Error('Object transport is not ready');
        const object = await store.get(objectId);
        if (!object) throw new Error(`Object ${objectId} is not stored locally`);
        const signer: PacketSigner = (packet) => signString(localIdentity.privateKey, canonicalize(packet));
        await transport.send(peerId, await buildObjectStorePacket(localIdentity.id, peerId, object, signer));
      },
      sendInvalidObject: async (objectId, peerId) => {
        const localIdentity = identityRef.current;
        const store = objectStoreRef.current;
        const transport = objectTransportRef.current;
        if (!localIdentity || !store || !transport) throw new Error('Object transport is not ready');
        const object = await store.get(objectId);
        if (!object) throw new Error(`Object ${objectId} is not stored locally`);
        const signer: PacketSigner = (packet) => signString(localIdentity.privateKey, canonicalize(packet));
        const packet = await buildObjectStorePacket(localIdentity.id, peerId, {
          ...object,
          signature: `${object.signature}invalid`
        }, signer);
        await transport.send(peerId, packet);
      }
    };
    return () => {
      delete window.__MYCELIUM_E2E__;
    };
  }, [identity?.id]);

  async function createIdentityBackupPayload(identityRecord: IdentityRecord) {
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      identity: await loadCurrentIdentityBackupFields(identityRecord.publicKey, identityRecord.id),
      profile: {
        displayName: myProfile.displayName.trim() || fingerprintToHumanName(identityRecord.id),
        bio: myProfile.bio.trim(),
        feedMix: myProfile.feedMix,
        blockedPeers: myProfile.blockedPeers,
        hiddenPeers: myProfile.hiddenPeers,
        ...(myProfile.profilePicture === undefined ? {} : { profilePicture: myProfile.profilePicture })
      },
      contacts: contacts.map((contact) => ({
        publicKey: contact.publicKey,
        fingerprint: contact.fingerprint,
        displayName: contact.displayName?.trim() || undefined,
        followed: Boolean(contact.followed),
        follower: Boolean(contact.follower),
        online: Boolean(contact.online),
        connected: Boolean(contact.connected),
        addedAt: contact.addedAt,
        lastConnectionStatus: contact.lastConnectionStatus,
        lastSeen: contact.lastSeen,
        lastReadAt: contact.lastReadAt,
        profile: contact.profile
          ? {
              ...contact.profile,
              displayName: contact.profile.displayName?.trim() || undefined,
              bio: contact.profile.bio?.trim() || undefined
            }
          : undefined
      }))
    };
  }

  async function handleImportIdentity(file: File, passphrase: string) {
    try {
      let imported = JSON.parse(await file.text());
      if (imported?.format === 'mycelium-encrypted-identity-backup') {
        try {
          imported = await decryptJsonPayload(imported.encryptedPayload as VaultBlob, passphrase);
        } catch {
          throw new Error('Unable to unlock the encrypted backup. Check the passphrase or backup file.');
        }
      }
      const importedIdentity = imported?.identity ?? imported;

      if (importedIdentity?.publicKey && importedIdentity?.privateKey && importedIdentity?.id) {
        const importedMetadataSequence = parseIdentityMetadataSequence(importedIdentity.metadataSequence);
        const previouslyStoredIdentity = await loadIdentity();
        const hasMatchingSequenceState = previouslyStoredIdentity !== null
          && previouslyStoredIdentity.publicKey === importedIdentity.publicKey
          && Number.isSafeInteger(previouslyStoredIdentity.metadataSequence)
          && (previouslyStoredIdentity.metadataSequence ?? -1) >= 0;
        await ensureTurnIceServers();
        const nextIdentity = await ensureIdentityEncryptionKeyPair({
            key: importedIdentity.key ?? 'local',
            publicKey: importedIdentity.publicKey,
            privateKey: importedIdentity.privateKey,
            id: importedIdentity.id,
            encryptionPublicKey: typeof importedIdentity.encryptionPublicKey === 'string' ? importedIdentity.encryptionPublicKey : undefined,
            encryptionPrivateKey: typeof importedIdentity.encryptionPrivateKey === 'string' ? importedIdentity.encryptionPrivateKey : undefined,
            ...(importedMetadataSequence === undefined
              ? {}
              : { metadataSequence: importedMetadataSequence })
          });

          await saveIdentity(nextIdentity);
          setIdentity(nextIdentity as IdentityRecord);

          const profileData = imported?.profile ?? {};
          const safeFeedMix = typeof profileData.feedMix === 'object' && profileData.feedMix !== null
            ? {
                followedAuthors: Number(profileData.feedMix.followedAuthors ?? DEFAULT_FEED_MIX.followedAuthors),
                followedLikes: Number(profileData.feedMix.followedLikes ?? DEFAULT_FEED_MIX.followedLikes),
                discoveryRandom: Number(profileData.feedMix.discoveryRandom ?? DEFAULT_FEED_MIX.discoveryRandom)
              }
            : { ...DEFAULT_FEED_MIX };

          const nextProfile = {
            displayName: typeof profileData.displayName === 'string' ? profileData.displayName : '',
            bio: typeof profileData.bio === 'string' ? profileData.bio : '',
            feedMix: {
              followedAuthors: Math.max(0, Math.min(100, Number(safeFeedMix.followedAuthors) || DEFAULT_FEED_MIX.followedAuthors)),
              followedLikes: Math.max(0, Math.min(100, Number(safeFeedMix.followedLikes) || DEFAULT_FEED_MIX.followedLikes)),
              discoveryRandom: Math.max(0, Math.min(100, Number(safeFeedMix.discoveryRandom) || DEFAULT_FEED_MIX.discoveryRandom))
            },
            blockedPeers: Array.isArray(profileData.blockedPeers)
              ? profileData.blockedPeers.filter((value: unknown): value is string => typeof value === 'string')
              : [],
            hiddenPeers: Array.isArray(profileData.hiddenPeers)
              ? profileData.hiddenPeers.filter((value: unknown): value is string => typeof value === 'string')
              : [],
            ...(profileData.profilePicture === null
              ? { profilePicture: null }
              : isIdentityProfilePicture(profileData.profilePicture)
                ? { profilePicture: profileData.profilePicture }
                : {})
          };

          setMyProfile(nextProfile);
          setSavedProfileSnapshot(editableProfileSnapshot(nextProfile));
          localStorage.setItem('myProfile', JSON.stringify(nextProfile));
          await publishLocalIdentityProfile({
            ...nextIdentity,
            id: typeof nextIdentity.id === 'string' ? nextIdentity.id : await deriveFingerprint(nextIdentity.publicKey)
          }, nextProfile);

          const importedContacts: Contact[] = Array.isArray(imported?.contacts)
            ? imported.contacts.map((contact: any): Contact => ({
                publicKey: contact.publicKey ?? contact.fingerprint ?? '',
                fingerprint: contact.fingerprint ?? contact.publicKey ?? '',
                displayName: typeof contact.displayName === 'string' ? contact.displayName : undefined,
                profile: contact.profile ?? undefined,
                addedAt: typeof contact.addedAt === 'string' ? contact.addedAt : new Date().toISOString(),
                followed: Boolean(contact.followed),
                follower: Boolean(contact.follower),
                online: Boolean(contact.online),
                connected: Boolean(contact.connected),
                lastConnectionStatus: typeof contact.lastConnectionStatus === 'string' ? contact.lastConnectionStatus : undefined,
                lastSeen: typeof contact.lastSeen === 'string' ? contact.lastSeen : undefined,
                lastReadAt: typeof contact.lastReadAt === 'string' && Number.isFinite(Date.parse(contact.lastReadAt))
                  ? contact.lastReadAt
                  : undefined,
              })).filter((contact: Contact) => Boolean(contact.fingerprint && contact.publicKey))
            : [];

          const restoredContacts = dedupeContactsByFingerprint(importedContacts);
          setContacts(restoredContacts);
          await Promise.all(restoredContacts.map(async (contact) => saveContact(contact)));

        if (importedMetadataSequence === undefined && !hasMatchingSequenceState) {
          addLog('Imported a legacy identity backup without a metadata sequence; profile metadata sending is disabled until sequence state is restored.');
        }
        addLog('Identity imported successfully');
      } else {
        throw new Error('Invalid identity backup file format.');
      }
    } catch (error) {
      addLog(`Identity import failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  async function handleClearIdentity() {
    const confirmed = window.confirm(
      'Warning: clearing this identity logs you out on this browser. Export your identity backup first, or you may lose access permanently. Continue?'
    );
    if (!confirmed) return;

    // Close any live sockets/managers first so stale RTC sessions disappear immediately.
    signallingSocketRef.current?.close();
    Object.values(peerManagersRef.current).forEach((manager) => manager.closeConnection());
    peerManagersRef.current = {};
    signallingSocketRef.current = null;

    // Remove every persisted app record tied to this identity/browser session.
    await deleteIdentity();
    await clearAllLocalData();
    const emptyProfile = createDefaultProfileSettings();
    myProfileRef.current = emptyProfile;
    setMyProfile(emptyProfile);
    setSavedProfileSnapshot(editableProfileSnapshot(emptyProfile));
    setProfileSaveStatus('');
    localStorage.removeItem('myProfile');
    localStorage.removeItem('hiddenPosts');
    localStorage.removeItem('hiddenDiscovery');
    setIdentity(null);
    setWelcomeWizardOpen(false);
    dmServiceRef.current = null;
    if (dmOutboxIntervalRef.current !== null) {
      window.clearInterval(dmOutboxIntervalRef.current);
      dmOutboxIntervalRef.current = null;
    }
    setContacts([]);
    acceptedPeerMetadataSequencesRef.current.clear();
    setPostViews([]);
    setDiscoveryPosts([]);
    setPopularPeers([]);
    setPossiblePeerIds([]);
    peerPoolRequestedRef.current = false;
    popularPeersRequestedRef.current = false;
    setDiscoveryOnboardingPosts([]);
    setDiscoveryOnboardingStatus('unavailable');
    discoveryOnboardingRequestRef.current += 1;
    setDiscoveryOnboardingOpen(false);
    setFirstPostOnboardingOpen(false);
    setGuidedTourCompletesOnboarding(false);
    setSelectedContactId(null);
    setChatContactId(null);
    setActivePeerId(null);
    setConnectionStatus('idle');
    setIdentityBootstrapError('');
    setIdentityBootstrapAttempt((attempt) => attempt + 1);
    setSignallingStatus('idle');
    commitNavigation({
      page: 'home',
      conversationPostId: null,
      focusedReplyId: null,
      profileContactId: null,
      relationshipOwnerId: null,
      relationshipTab: 'following',
      chatContactId: null,
      scrollTop: 0,
      conversationReturnScrollTop: null
    }, 'replace');
  }

  function handleStartCall() {
    const socket = signallingSocketRef.current;
    const normalizedRemoteId = remoteId.trim();
    if (!socket || !normalizedRemoteId) return;
    setRemoteId(normalizedRemoteId);
    setSelectedContactId(normalizedRemoteId);
    setChatContactId(normalizedRemoteId);
    addLog(`Starting call to ${normalizedRemoteId}`);
    requestPeerOffer(normalizedRemoteId, peerManagersRef.current[normalizedRemoteId], socket);
  }

  async function handleSelectContact(peerId: string) {
    const knownContact = contactsRef.current.find((contact) => (
      contact.fingerprint === peerId || contact.publicKey === peerId
    ));
    const chatId = knownContact?.fingerprint ?? peerId;
    setSelectedContactId(chatId);
    const current = currentNavigationState();
    commitNavigation({
      ...current,
      page: 'chat',
      conversationPostId: null,
      focusedReplyId: null,
      profileContactId: null,
      relationshipOwnerId: null,
      chatContactId: chatId,
      scrollTop: pageScrollPositions.chat ?? 0,
      conversationReturnScrollTop: null
    });
    addLog(`Selected contact ${chatId}`);
    const socket = signallingSocketRef.current;
    const targetContact = knownContact;
    if (!targetContact?.connected) {
      if (socket && socket.readyState === WebSocket.OPEN) {
        requestPeerOffer(chatId, peerManagersRef.current[chatId], socket);
        addLog(`Opening encrypted conversation and connecting to ${chatId}`);
      } else if (serverUseModeRef.current === 'peer-only') {
        pendingLibp2pPeerIdsRef.current.add(chatId);
        const refreshBindings = libp2pRefreshContactsRef.current;
        if (refreshBindings) {
          void refreshBindings().catch((error: unknown) => {
            addLog(`Peer-only conversation connection lookup failed for ${chatId}: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        addLog(`Opening encrypted conversation; checking cached and introduced signed bindings for ${chatId} without signalling`);
      }
    }
  }

  async function handleOpenPeerProfile(peerId: string) {
    if (!peerId) return;

    if (peerId === identity?.id) {
      const current = currentNavigationState();
      commitNavigation({
        ...current,
        page: 'myProfile',
        conversationPostId: null,
        focusedReplyId: null,
        profileContactId: null,
        relationshipOwnerId: null,
        chatContactId: null,
        scrollTop: pageScrollPositions.myProfile ?? 0,
        conversationReturnScrollTop: null
      });
      setProfileNotice(null);
      return;
    }

    let contact = contactsRef.current.find((candidate) => candidate.fingerprint === peerId || candidate.publicKey === peerId);
    let resolvedContact = contact;
    if (!resolvedContact) {
      resolvedContact = {
        publicKey: peerId,
        fingerprint: peerId,
        addedAt: new Date().toISOString(),
        followed: false,
        online: false,
        connected: false,
      };
      await saveContact(resolvedContact);
      setContacts((prev) => dedupeContactsByFingerprint([...prev, resolvedContact!]));
    }

    const cachedProfile = await loadProfile(peerId);
    if (cachedProfile && !resolvedContact.profile && !resolvedContact.identityObject) {
      resolvedContact = { ...resolvedContact, displayName: cachedProfile.displayName ?? resolvedContact.displayName, profile: cachedProfile };
      await saveContact(resolvedContact);
      setContacts((prev) => prev.map((item) => (item.fingerprint === peerId ? resolvedContact! : item)));
    }

    const current = currentNavigationState();
    commitNavigation({
      ...current,
      page: 'profile',
      conversationPostId: null,
      focusedReplyId: null,
      profileContactId: peerId,
      relationshipOwnerId: null,
      chatContactId: null,
      scrollTop: pageScrollPositions.profile ?? 0,
      conversationReturnScrollTop: null
    });
    setProfileNotice(null);

    const socket = signallingSocketRef.current;
    const manager = peerManagersRef.current[peerId];
    const canRequestProfile = Boolean(
      socket &&
      socket.readyState === WebSocket.OPEN &&
      manager &&
      (resolvedContact.online || resolvedContact.connected || manager.getDataChannelState() === 'connecting' || manager.getDataChannelState() === 'open')
    );

    if (canRequestProfile && manager) {
      if (!resolvedContact.connected && !manager.isDataChannelOpen() && socket) {
        requestPeerOffer(peerId, manager, socket);
      }
      manager.requestProfile();
      if (manager.isDataChannelOpen()) void syncFeedPeer(peerId);
      return;
    }

    if (socket && socket.readyState === WebSocket.OPEN && !resolvedContact.connected) {
      requestPeerOffer(peerId, manager, socket);
      setProfileNotice(`Profile information for ${peerId.slice(0, 12)} is unavailable at the moment.`);
      return;
    }

    setProfileNotice(`Profile information for ${peerId.slice(0, 12)} is unavailable at the moment.`);
  }

  useEffect(() => {
    if (!identity || !contactsLoaded || addPeerInviteHandledRef.current) return;
    addPeerInviteHandledRef.current = true;

    const invite = parseAddPeerInvitePath(window.location.pathname);
    if (!invite) return;
    if (!invite.peerId) {
      addLog(`Invalid follow link for peer "${invite.handle}".`);
      window.history.replaceState(window.history.state, '', '/');
      return;
    }
    if (blockedPeersRef.current.has(invite.peerId)) {
      addLog(`Refusing follow link for blocked peer ${invite.peerId}.`);
      window.history.replaceState(window.history.state, '', '/');
      return;
    }

    void handleOpenPeerProfile(invite.peerId).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      addLog(`Could not open profile from follow link ${invite.handle}: ${message}`);
      window.history.replaceState(window.history.state, '', '/');
    });
  }, [identity, contactsLoaded]);

  useEffect(() => {
    const handleShutdown = () => {
      Object.values(peerManagersRef.current).forEach((manager) => manager.closeConnection());
    };

    window.addEventListener('beforeunload', handleShutdown);
    window.addEventListener('pagehide', handleShutdown);

    return () => {
      window.removeEventListener('beforeunload', handleShutdown);
      window.removeEventListener('pagehide', handleShutdown);
      handleShutdown();
    };
  }, []);

  async function handleSendObjectTest() {
    if (!identity || !objectTestPeerId) return;
    try {
      const store = objectStoreRef.current;
      if (!store) throw new Error('Object store is unavailable');
      const objectIdentity = createObjectIdentity(identity);
      const object = await createSignedObject({
        object_type: 'mycelium.browser-test',
        created_at: new Date().toISOString(),
        payload: { message: 'Stage 2 browser transport test', sent_at: new Date().toISOString() },
        replication_policy: {}
      }, objectIdentity);
      await store.put(object);
      lastObjectTestRef.current = object;
      setObjectTestLastId(object.object_id);
      await refreshObjectStore();
      const packetSigner: PacketSigner = (packet) => signString(identity.privateKey, canonicalize(packet));
      const packet = await buildObjectStorePacket(identity.id, objectTestPeerId, object, packetSigner);
      await objectTransportRef.current?.send(objectTestPeerId, packet);
      setObjectTestStatus(`Created, stored locally, and sent ${object.object_id} to ${objectTestPeerId}`);
      addLog(`Created and stored generic browser test object ${object.object_id}`);
      addLog(`Sent generic browser test object ${object.object_id} to ${objectTestPeerId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setObjectTestStatus(`Object test failed: ${message}`);
      addLog(`Generic object test failed: ${message}`);
    }
  }

  async function handlePlaceObjectTestOnly() {
    if (!identity || !objectTestStoragePeerId) return;
    try {
      const store = objectStoreRef.current;
      if (!store) throw new Error('Object store is unavailable');
      const objectIdentity = createObjectIdentity(identity);
      const object = await createSignedObject({
        object_type: 'mycelium.browser-test',
        created_at: new Date().toISOString(),
        payload: { message: 'Phase 5 recursive FIND browser test', sent_at: new Date().toISOString() },
        replication_policy: {}
      }, objectIdentity);
      const packetSigner: PacketSigner = (packet) => signString(identity.privateKey, canonicalize(packet));
      const packet = await buildObjectStorePacket(identity.id, objectTestStoragePeerId, object, packetSigner);
      await objectTransportRef.current?.send(objectTestStoragePeerId, packet);
      lastObjectTestRef.current = object;
      setObjectTestLastId(object.object_id);
      await store.delete(object.object_id);
      await refreshObjectStore();
      setObjectTestStatus(`Created ${object.object_id}; stored only on ${objectTestStoragePeerId}`);
      addLog(`OBJECT TEST placed object ${object.object_id} on ${objectTestStoragePeerId}; removed local copy`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setObjectTestStatus(`Object placement failed: ${message}`);
      addLog(`OBJECT TEST placement failed: ${message}`);
    }
  }

  async function sendDeveloperFindPacket(packet: ObjectPacket, label: string) {
    if (!objectTestPeerId || !objectTransportRef.current) return;
    try {
      await objectTransportRef.current.send(objectTestPeerId, packet);
      setObjectTestStatus(`${label} sent to ${objectTestPeerId}`);
      const requestId = packet.type === 'FIND' || packet.type === 'FIND_RESPONSE' ? packet.payload.requestId : 'n/a';
      addLog(`OBJECT DEV TEST ${label} sent: requestId=${requestId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setObjectTestStatus(`${label} failed: ${message}`);
      addLog(`OBJECT DEV TEST ${label} failed: ${message}`);
    }
  }

  async function handleSendTtlZeroTest() {
    if (!identity || !objectTestPeerId || !objectTestLastId) return;
    await sendDeveloperFindPacket(await buildFindPacket(identity.id, objectTestPeerId, objectTestLastId, undefined, `dev-ttl-zero-${Date.now()}`, 0, identity.id), 'FIND TTL 0');
  }

  async function handleSendDuplicateTest() {
    if (!identity || !objectTestPeerId || !objectTestLastId) return;
    const packet = await buildFindPacket(identity.id, objectTestPeerId, objectTestLastId, undefined, `dev-duplicate-${Date.now()}`, 2, identity.id);
    await sendDeveloperFindPacket(packet, 'FIND duplicate first copy');
    await sendDeveloperFindPacket(packet, 'FIND duplicate second copy');
  }

  async function handleSendExpiredTest() {
    if (!identity || !objectTestPeerId || !objectTestLastId) return;
    await sendDeveloperFindPacket(await buildFindPacket(identity.id, objectTestPeerId, objectTestLastId, undefined, `dev-expired-${Date.now()}`, 2, identity.id, new Date(Date.now() - 1000).toISOString()), 'FIND expired');
  }

  async function handleSendUnknownResponseTest() {
    if (!identity || !objectTestPeerId || !objectTestLastId) return;
    await sendDeveloperFindPacket(await buildFindResponsePacket(identity.id, objectTestPeerId, objectTestLastId, `dev-unknown-${Date.now()}`, undefined, undefined, identity.id), 'unknown FIND_RESPONSE');
  }

  async function handleResendObjectTest() {
    const object = lastObjectTestRef.current;
    if (!identity || !object || !objectTestPeerId) return;
    try {
      const packetSigner: PacketSigner = (packet) => signString(identity.privateKey, canonicalize(packet));
      const packet = await buildObjectStorePacket(identity.id, objectTestPeerId, object, packetSigner);
      await objectTransportRef.current?.send(objectTestPeerId, packet);
      await refreshObjectStore();
      setObjectTestStatus(`Resent the same object ${object.object_id} to ${objectTestPeerId}`);
      addLog(`Resent the same generic browser test object ${object.object_id} to ${objectTestPeerId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setObjectTestStatus(`Object resend failed: ${message}`);
      addLog(`Generic object resend failed: ${message}`);
    }
  }

  async function handleFindObjectTest() {
    const objectId = objectTestLastId;
    const peerId = objectTestPeerId;
    const store = objectStoreRef.current;
    const transport = objectTransportRef.current;
    if (!identity || !objectId || !peerId || !store || !transport) return;
    try {
      await store.delete(objectId);
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
      await refreshObjectStore();
      addLog(`FIND TEST: removed local copy ${objectId}; querying ${peerId}`);
      const found = await findObject(
        identity.id,
        peerId,
        objectId,
        transport,
        store,
        2,
        (request) => handleAcceptedDeleteRequest(request, false),
        (supplierPeerId, object) => observeValidatedObjectSupply(supplierPeerId, object, addLog, peerObservationIdentity)
      );
      if (!found) {
        setObjectTestStatus(`FIND TEST: FAIL - peer returned no object for ${objectId}`);
        addLog(`FIND TEST: FAIL - no object returned for ${objectId}`);
        return;
      }
      await refreshObjectStore();
      setObjectTestStatus(`FIND TEST: PASS - retrieved and stored ${found.object_id} from ${peerId}`);
      addLog(`OBJECT FIND requester validation/storage: validated and stored ${found.object_id} after response from ${peerId}`);
      addLog(`FIND TEST: PASS - validated and stored ${found.object_id} from ${peerId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setObjectTestStatus(`FIND TEST: FAIL - ${message}`);
      addLog(`FIND TEST: FAIL - ${message}`);
    }
  }

  async function handleFindMissingObjectTest() {
    const peerId = objectTestPeerId;
    const store = objectStoreRef.current;
    const transport = objectTransportRef.current;
    if (!identity || !peerId || !store || !transport) return;
    const missingObjectId = await sha256(`mycelium.find-missing-test:${identity.id}:${Date.now()}:${Math.random()}`);
    try {
      const found = await findObject(
        identity.id,
        peerId,
        missingObjectId,
        transport,
        store,
        2,
        (request) => handleAcceptedDeleteRequest(request, false),
        (supplierPeerId, object) => observeValidatedObjectSupply(supplierPeerId, object, addLog, peerObservationIdentity)
      );
      const localCopy = await store.get(missingObjectId);
      if (found || localCopy) {
        setObjectTestStatus(`FIND MISSING TEST: FAIL - unexpected object returned for ${missingObjectId}`);
        addLog(`FIND MISSING TEST: FAIL - unexpected object returned for ${missingObjectId}`);
        return;
      }
      setObjectTestStatus(`FIND MISSING TEST: PASS - peer returned no object for ${missingObjectId}`);
      addLog(`FIND MISSING TEST: PASS - no object stored for ${missingObjectId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setObjectTestStatus(`FIND MISSING TEST: FAIL - ${message}`);
      addLog(`FIND MISSING TEST: FAIL - ${message}`);
    }
  }

  function getPhase6ObjectIds() {
    return [...new Set(objectTestIds.split(/\s+/).map((objectId) => objectId.trim()).filter(Boolean))];
  }

  function selectPhase6ObjectIds(start: number, end: number) {
    const ids = getPhase6ObjectIds();
    setObjectTestIds(ids.slice(start, end).join('\n'));
  }

  async function handleCreatePhase6Set() {
    if (!identity) return;
    try {
      const store = objectStoreRef.current;
      if (!store) throw new Error('Object store is unavailable');
      const objectIdentity = createObjectIdentity(identity);
      const objects = await Promise.all(Array.from({ length: 5 }, (_, index) => createSignedObject({
        object_type: 'mycelium.phase6-browser-test',
        created_at: new Date().toISOString(),
        payload: { object_number: index + 1, test: 'phase6-aggregation' },
        replication_policy: {}
      }, objectIdentity)));
      for (const object of objects) await store.put(object);
      setObjectTestIds(objects.map((object) => object.object_id).join('\n'));
      await refreshObjectStore();
      setObjectTestStatus('Created five signed objects locally. Select a branch set and send it to the connected peer.');
      addLog(`PHASE 6 created five signed objects: ${objects.map((object) => object.object_id).join(',')}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setObjectTestStatus(`Phase 6 setup failed: ${message}`);
      addLog(`PHASE 6 setup failed: ${message}`);
    }
  }

  async function handleCreatePhase7Set() {
    if (!identity) return;
    try {
      const store = objectStoreRef.current;
      if (!store) throw new Error('Object store is unavailable');
      const objectIdentity = createObjectIdentity(identity);
      const timestamps = ['2026-08-25T10:00:00.000Z', '2026-08-25T10:05:00.000Z', '2026-08-25T10:10:00.000Z'];
      const objects = await Promise.all(timestamps.map(async (createdAt, index) => createSignedObject({
        object_type: 'mycelium.phase7-browser-test',
        created_at: createdAt,
        payload: { object_number: index + 1, test: 'phase7-time-range-query' },
        replication_policy: {}
      }, objectIdentity)));
      for (const object of objects) await store.put(object);
      setObjectTestIds(objects.map((object) => object.object_id).join('\n'));
      setPhase7Author(objects[0]?.author ?? '');
      setPhase7StartTime('10:03');
      setPhase7EndTime('10:09');
      setPhase7SelectedObjectId(objects[0]?.object_id ?? '');
      setPhase7Results(objects.map((object) => ({ object_id: object.object_id, created_at: object.created_at, author: object.author })));
      await refreshObjectStore();
      setPhase7QueryStatus('Created the three Phase 7 signed objects for peer B. Use the existing send controls to distribute them across peers A/B/C.');
      addLog(`PHASE7 CREATE requestId=manual-batch author=${identity.id} objects=${objects.map((object) => `${object.object_id}@${object.created_at}`).join(', ')}`);
      setObjectTestStatus('Created three Phase 7 test objects for peer B.');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setPhase7QueryStatus(`Phase 7 setup failed: ${message}`);
      addLog(`PHASE7 CREATE failed: ${message}`);
    }
  }

  async function handleRunPhase7Query(mode: 'narrow' | 'broad') {
    if (!identity || !objectTestPeerId) {
      setPhase7QueryStatus('Select a peer before running the Phase 7 query.');
      return;
    }
    const author = phase7Author || identity.publicKey;
    const lowerBound = mode === 'narrow' ? '2026-08-25T10:03:00.000Z' : '2026-08-25T10:00:00.000Z';
    const upperBound = mode === 'narrow' ? '2026-08-25T10:09:00.000Z' : '2026-08-25T10:11:00.000Z';
    const requestId = `phase7-query-${Date.now()}`;
    const transport = objectTransportRef.current;
    if (!transport) {
      setPhase7QueryStatus('Object transport is unavailable.');
      return;
    }
    const observed = new Map<string, { object_id: string; created_at: string; author: string }>();
    const unsubscribe = transport.onPacket((peerId, packet) => {
      if (packet.type !== 'FIND_RESPONSE' || packet.payload.requestId !== requestId) return;
      const objects = Array.isArray(packet.payload.objects) ? packet.payload.objects : packet.payload.object ? [packet.payload.object] : [];
      for (const object of objects) {
        if (!object || typeof object !== 'object') continue;
        const candidate = object as { object_id: string; created_at: string; author: string };
        if (candidate.object_id) observed.set(candidate.object_id, candidate);
      }
    });

    setPhase7RequestId(requestId);
    setPhase7QueryStatus(`Running Phase 7 query... requestId=${requestId}`);
    addLog(`PHASE7 QUERY START requestId=${requestId} author=${author} peer=${objectTestPeerId} start=${lowerBound} end=${upperBound}`);
    const packet = await buildTimeRangeFindPacket(identity.id, objectTestPeerId, author, lowerBound, upperBound, undefined, requestId, 2, identity.id, new Date(Date.now() + 5000).toISOString());
    await transport.send(objectTestPeerId, packet);
    await new Promise((resolve) => window.setTimeout(resolve, 1200));
    unsubscribe();
    const results = [...observed.values()].filter((object) => object.author === author && new Date(object.created_at) >= new Date(lowerBound) && new Date(object.created_at) <= new Date(upperBound));
    const uniqueResults = [...new Map(results.map((object) => [object.object_id, object])).values()];
    setPhase7Results(uniqueResults);
    setPhase7QueryStatus(`Phase 7 result: ${uniqueResults.length} object(s) returned for ${author} ${lowerBound} -> ${upperBound}: ${uniqueResults.map((object) => object.object_id).join(', ') || 'none'}`);
    addLog(`PHASE7 QUERY DONE requestId=${requestId} author=${author} peer=${objectTestPeerId} lower=${lowerBound} upper=${upperBound} returned=${uniqueResults.length} ids=${uniqueResults.map((object) => object.object_id).join(', ') || 'none'}`);
    if (uniqueResults.length > 0) {
      addLog(`PHASE7 FINAL RETURN requestId=${requestId} ids=${uniqueResults.map((object) => object.object_id).join(', ')}`);
    }
  }

  async function handleFindPhase7SingleObject() {
    const transport = objectTransportRef.current;
    const store = objectStoreRef.current;
    const objectId = phase7SelectedObjectId || objectTestLastId || objectTestIds.split(/\s+/).filter(Boolean)[0];
    if (!identity || !objectTestPeerId || !transport || !store || !objectId) {
      setPhase7QueryStatus('Select a peer and a valid object ID before running the single-object FIND.');
      return;
    }
    try {
      const found = await findObject(
        identity.id,
        objectTestPeerId,
        objectId,
        transport,
        store,
        2,
        (request) => handleAcceptedDeleteRequest(request, false),
        (supplierPeerId, object) => observeValidatedObjectSupply(supplierPeerId, object, addLog, peerObservationIdentity)
      );
      const status = found ? `Single-object FIND returned ${found.object_id}` : `Single-object FIND returned no object for ${objectId}`;
      setPhase7QueryStatus(status);
      addLog(`PHASE7 SINGLE FIND requestId=single-${Date.now()} peer=${objectTestPeerId} object=${objectId} result=${found ? found.object_id : 'none'}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setPhase7QueryStatus(`Single-object FIND failed: ${message}`);
      addLog(`PHASE7 SINGLE FIND failed: ${message}`);
    }
  }

  async function handleSendPhase6Listed() {
    if (!identity || !objectTestPeerId) return;
    const objectIds = getPhase6ObjectIds();
    const store = objectStoreRef.current;
    if (!store || objectIds.length === 0) return;
    try {
      const packetSigner: PacketSigner = (packet) => signString(identity.privateKey, canonicalize(packet));
      let sent = 0;
      for (const objectId of objectIds) {
        const object = await store.get(objectId);
        if (!object) continue;
        await objectTransportRef.current?.send(objectTestPeerId, await buildObjectStorePacket(identity.id, objectTestPeerId, object, packetSigner));
        sent += 1;
      }
      setObjectTestStatus(`Sent ${sent} listed objects to ${objectTestPeerId}`);
      addLog(`PHASE 6 seeded ${sent} objects to ${objectTestPeerId}: ${objectIds.join(',')}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setObjectTestStatus(`Phase 6 seed failed: ${message}`);
      addLog(`PHASE 6 seed failed: ${message}`);
    }
  }

  async function handleRemovePhase6Listed() {
    const store = objectStoreRef.current;
    if (!store) return;
    const objectIds = getPhase6ObjectIds();
    for (const objectId of objectIds) await store.delete(objectId);
    await refreshObjectStore();
    setObjectTestStatus(`Removed ${objectIds.length} listed objects locally`);
    addLog(`PHASE 6 removed listed objects locally: ${objectIds.join(',')}`);
  }

  async function handleClearObjectStore() {
    const store = objectStoreRef.current;
    if (!store) return;
    const objects = await store.query();
    for (const object of objects) await store.delete(object.object_id);
    await refreshObjectStore();
    setObjectTestStatus(`Cleared ${objects.length} objects from the local object store`);
    addLog(`OBJECT STORE cleared locally: ${objects.length} objects removed`);
  }

  async function handleFindPhase6Listed() {
    if (!identity || !objectTestPeerId) return;
    const objectIds = getPhase6ObjectIds();
    const store = objectStoreRef.current;
    const transport = objectTransportRef.current;
    if (!store || objectIds.length < 2 || !transport) return;
    try {
      addLog(`PHASE 6 FIND started via ${objectTestPeerId}: requested=${objectIds.join(',')}`);
      const found = await findObjects(
        identity.id,
        objectTestPeerId,
        objectIds,
        transport,
        store,
        2,
        1000,
        (request) => handleAcceptedDeleteRequest(request, false)
      );
      await refreshObjectStore();
      setObjectTestStatus(`FIND returned ${found.length}/${objectIds.length} distinct objects`);
      addLog(`PHASE 6 FIND completed via ${objectTestPeerId}: returned=${found.map((object) => object.object_id).join(',')} distinct=${new Set(found.map((object) => object.object_id)).size}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setObjectTestStatus(`Phase 6 FIND failed: ${message}`);
      addLog(`PHASE 6 FIND failed: ${message}`);
    }
  }

  async function handleSendPostToPeer(post: LocalPostView) {
    if (!selectedContactId) return;
    const manager = peerManagersRef.current[selectedContactId];
    if (!manager || selectedContactId !== activePeerId) return;
    const object = await objectStoreRef.current?.get(post.object.object_id);
    if (!object) return;
    manager.sendObject(object);
    addLog(`Sent canonical object ${object.object_id} to peer ${selectedContactId}`);
  }

  const connectedPeersCount = connectedPeerIds.length;
  const syncStatus = signallingStatus === 'connected' ? 'synced' : signallingStatus;
  const activeProfileContact = profileContactId ? contacts.find((c) => c.fingerprint === profileContactId) : undefined;
  const myProfileContact = useMemo<Contact | undefined>(() => {
    if (!identity) return undefined;
    const displayName = myProfile.displayName.trim() || fingerprintToHumanName(identity.id);
    return {
      publicKey: identity.publicKey,
      fingerprint: identity.id,
      displayName,
      addedAt: new Date().toISOString(),
      followed: false,
      online: false,
      connected: false,
      profilePicture: myProfile.profilePicture ?? undefined,
      profile: {
        protocol: 'mycelium',
        version: 1,
        type: 'profile',
        id: identity.id,
        author: identity.id,
        timestamp: new Date().toISOString(),
        displayName,
        bio: myProfile.bio.trim(),
        tags: [],
        signature: ''
      } as any
    };
  }, [identity, myProfile.displayName, myProfile.bio, myProfile.profilePicture]);
  const activeChatContact = chatContactId
    ? contacts.find((contact) => contact.fingerprint === chatContactId || contact.publicKey === chatContactId)
      ?? {
        publicKey: chatContactId,
        fingerprint: chatContactId,
        addedAt: '',
        followed: false
      }
    : undefined;
  const getDmIdentity = useCallback(() => identity ? ({
    id: identity.id,
    publicKey: identity.publicKey,
    privateKey: identity.privateKey,
    encryptionPublicKey: identity.encryptionPublicKey,
    encryptionPrivateKey: identity.encryptionPrivateKey
  }) : null, [identity]);
  const resolveDmSenderEncryptionKey = useCallback((publicKey: string) => {
    const contact = contactsRef.current.find((candidate) => candidate.publicKey === publicKey);
    return contact ? getContactEncryptionKey(contact) : null;
  }, []);
  const isDmContactKnown = useCallback((publicKey: string) => (
    contactsRef.current.some((contact) => contact.publicKey === publicKey)
  ), []);

  useEffect(() => {
    if (!identity || page !== 'messages' || !objectStoreRef.current) {
      setConversationListLoading(false);
      return;
    }

    let active = true;
    let requestRevision = 0;
    const store = objectStoreRef.current;
    const myPublicKey = identity.publicKey;
    const refresh = async () => {
      const revision = ++requestRevision;
      setConversationListLoading(true);
      try {
        const summaries = await listConversations({ store, myPublicKey });
        if (!active || revision !== requestRevision) return;
        setConversationSummaries(summaries);
        setConversationPreviews({});
        setConversationListError(null);
        setConversationPreviewError(null);

        const dmIdentity = getDmIdentity();
        const outbox = outboxStoreRef.current;
        if (!dmIdentity || !outbox) {
          setConversationPreviewError('Message previews are unavailable for this identity.');
          return;
        }

        const previewResults = await Promise.all(summaries.map(async (summary) => {
          try {
            const message = await previewConversation({
              store,
              identity: dmIdentity,
              counterparty: summary.counterparty,
              resolveSenderEncryptionKey: resolveDmSenderEncryptionKey,
              getOutboxEntry: (objectId) => outbox.get(objectId)
            });
            return {
              counterparty: summary.counterparty,
              text: message?.deleted
                ? '[Deleted message]'
                : message?.status === 'ok' ? message.text : null,
              error: null as string | null
            };
          } catch (error) {
            return {
              counterparty: summary.counterparty,
              text: null,
              error: error instanceof Error ? error.message : String(error)
            };
          }
        }));
        if (!active || revision !== requestRevision) return;
        setConversationPreviews(Object.fromEntries(
          previewResults.flatMap((result) => result.text === null
            ? []
            : [[result.counterparty, result.text] as const])
        ));
        const failedPreview = previewResults.find((result) => result.error !== null);
        setConversationPreviewError(failedPreview
          ? `Could not load a message preview for ${failedPreview.counterparty}: ${failedPreview.error}`
          : null);
      } catch (error) {
        if (!active || revision !== requestRevision) return;
        setConversationListError(error instanceof Error ? error.message : String(error));
      } finally {
        if (active && revision === requestRevision) setConversationListLoading(false);
      }
    };

    void refresh();
    const unsubscribe = dmEventsRef.current.onDmArrived((object) => {
      if (object.object_type === 'mycelium.dm' && object.recipient === myPublicKey) void refresh();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [identity?.publicKey, page, navigationRevision]);

  if (identityBootstrapStatus === 'loading') {
    return (
      <main className="identity-bootstrap-state" role="status">
        <p>Preparing your Mycelium identity…</p>
      </main>
    );
  }

  if (identityBootstrapStatus === 'error') {
    return (
      <main className="identity-bootstrap-state">
        <div role="alert">
          <p>Mycelium could not load or create your identity.</p>
          <p>{identityBootstrapError}</p>
        </div>
        <button
          className="btn"
          type="button"
          onClick={() => setIdentityBootstrapAttempt((attempt) => attempt + 1)}
        >
          Try again
        </button>
      </main>
    );
  }

  if (!identity) {
    return (
      <>
        <LandingPage
          onCreateIdentity={handleCreateIdentity}
          onImportIdentity={handleImportIdentity}
          onOpenHelp={openHelpCenter}
        />
        {helpCenterOpen ? (
          <HelpCenter onClose={closeHelpCenter} onStartTour={startGuidedTour} showTour={false} />
        ) : null}
      </>
    );
  }

  return (
    <DmUnreadProvider
      store={objectStoreRef.current}
      myPublicKey={identity.publicKey}
      contacts={contacts}
      events={dmEventsRef.current}
      saveContact={saveContact}
      updateContact={(updatedContact) => {
        const nextContacts = contactsRef.current.map((contact) => (
          contact.publicKey === updatedContact.publicKey ? updatedContact : contact
        ));
        contactsRef.current = nextContacts;
        setContacts((previous) => previous.map((contact) => (
          contact.publicKey === updatedContact.publicKey ? updatedContact : contact
        )));
      }}
    >
    <ExternalImageLimitContext.Provider value={externalImageLimitMb}>
    <div className="app-shell">
      <aside className="app-sidebar">
        <TabBar
          active={
            page === 'relationships'
              ? 'myProfile'
              : page === 'chat'
                ? 'messages'
                : page === 'messages' || page === 'discover' || page === 'myProfile' || page === 'settings'
              ? page
              : 'home'
          }
          onChange={handlePageChange}
          replyUnreadCount={replyUnread.unreadCount}
        />
      </aside>

      <div className="app-main-column">
        <AppHeader
          collapsed={collapsedHeader}
          onToggleCollapse={handleToggleHeader}
          connectionStatus={connectionStatus}
          signallingStatus={signallingStatus}
          connectedPeers={connectedPeersCount}
          relayConnected={relayConnected}
          connectedPeerIds={connectedPeerIds}
          contacts={contacts}
          syncStatus={syncStatus}
          myFingerprint={identity?.id}
          onPeerProfileClick={handleOpenPeerProfile}
          onHomeClick={() => handlePageChange('home')}
          onHelpClick={openHelpCenter}
        />

        <main id="page-content" className={`page-content${page === 'chat' ? ' chat-active' : ''}`}>
        {conversationPostId ? (
          activeConversationPost ? (
            <ConversationPage
              post={activeConversationPost}
              posts={visibleConversationPosts}
              replyCounts={locallyKnownReplyCounts}
              contacts={contacts}
              myPeerId={identity.id}
              myPublicKey={identity.publicKey}
              myProfilePicture={myProfile.profilePicture}
              focusedPostId={conversationFocusPostId}
              deletionTombstones={deletionTombstones}
              ancestry={conversationAncestry?.postId === conversationPostId
                ? conversationAncestry
                : { postId: conversationPostId, loading: true }}
              onLeave={handleLeaveConversation}
              onOpenPost={handleOpenConversation}
              onOpenParent={handleOpenParentConversation}
              onAuthorClick={handleOpenPeerProfile}
              onLike={handleLikePost}
              onDislike={handleDislikePost}
              onHide={page === 'discover' ? handleHideDiscoveryPost : handleHidePost}
              onDelete={handleDeletePost}
              onReply={(postId, content, publishToDiscovery) => {
                if (content && content.trim()) {
                  void handleCreatePost(Boolean(publishToDiscovery), postId, content);
                }
              }}
              publishToDiscovery={publishToDiscovery}
              getRecommendationSummary={getRecommendationSummary}
            />
          ) : (
            <section className="page-view conversation-page">
              <header className="conversation-header">
                <button className="btn secondary conversation-back" type="button" onClick={handleLeaveConversation} aria-label="Return to previous view">
                  <span aria-hidden="true">←</span>
                  <span>Return</span>
                </button>
                <h2>Post</h2>
              </header>
              <p className="note">This post is no longer available in the posts loaded on this device.</p>
            </section>
          )
        ) : (
          <>
        {page === 'home' && (
          <HomePage
            posts={visibleHomePosts}
            onDiagnosticLog={addLog}
            replyCounts={locallyKnownReplyCounts}
            contacts={contacts}
            mentionContacts={visibleContacts}
            myPublicKey={identity.publicKey}
            postText={newPostContent}
            onPostTextChange={setNewPostContent}
            onSubmitPost={(publishToDiscovery, mentions) => {
              void handleCreatePost(publishToDiscovery, undefined, undefined, mentions);
            }}
            publishToDiscovery={publishToDiscovery}
            canCreatePost={Boolean(identity)}
            onAuthorClick={handleOpenPeerProfile}
            myPeerId={identity.id}
            myDisplayName={myProfile.displayName}
            myProfilePicture={myProfile.profilePicture}
            onOpenPost={handleOpenConversation}
            onLike={handleLikePost}
            onDislike={handleDislikePost}
            onReply={(postId, content, publishToDiscovery) => {
              if (content && content.trim()) {
                void handleCreatePost(Boolean(publishToDiscovery), postId, content);
              }
            }}
            onHide={handleHidePost}
            onDelete={handleDeletePost}
          />
        )}

        {page === 'messages' && (
          <MessagesPage
            contacts={visibleContacts}
            myPublicKey={identity.publicKey}
            myPeerId={identity.id}
            myProfilePicture={myProfile.profilePicture}
            conversations={conversationSummaries}
            previews={conversationPreviews}
            loading={conversationListLoading}
            error={conversationListError}
            previewError={conversationPreviewError}
            onOpenChat={handleSelectContact}
            onViewProfile={handleOpenPeerProfile}
            replies={replyUnread.replies}
            onOpenReply={(parentPostId, replyPostId) => handleOpenConversation(
              parentPostId,
              replyPostId && allCachedPosts.some((post) => post.object.object_id === replyPostId)
                ? replyPostId
                : undefined
            )}
            onMarkReplyRead={replyUnread.markRead}
            onMarkAllRepliesRead={replyUnread.markAllRead}
          />
        )}

        {page === 'relationships' && relationshipOwnerId && (
          <RelationshipsPage
            ownerId={relationshipOwnerId}
            myPeerId={identity.id}
            initialTab={relationshipTab}
            contacts={visibleContacts}
            onTabChange={handleRelationshipTabChange}
            onViewProfile={handleOpenPeerProfile}
            onToggleFollow={handleToggleFollow}
          />
        )}

        {page === 'discover' && (
          <DiscoverPage
            discoveryPosts={discoverFeedPosts}
            replyCounts={locallyKnownReplyCounts}
            contacts={visibleContacts}
            suggestedPeerIds={suggestedPeoplePeerIds}
            popularPeers={combinedPopularPeers}
            myPeerId={identity.id}
            myPublicKey={identity.publicKey}
            myDisplayName={myProfile.displayName}
            myProfilePicture={myProfile.profilePicture}
            onAuthorClick={handleOpenPeerProfile}
            onOpenPost={handleOpenConversation}
            onFollow={handleToggleFollow}
            onLike={handleLikePost}
            onDislike={handleDislikePost}
            onHide={handleHideDiscoveryPost}
            onDelete={handleDeletePost}
            onBlock={handleBlockPeer}
            getRecommendationSummary={getRecommendationSummary}
          />
        )}

        {page === 'profile' && activeProfileContact && (
          <ProfilePage
            contact={activeProfileContact}
            posts={profilePosts}
            likedPosts={likedProfilePosts}
            contacts={visibleContacts}
            replyCounts={locallyKnownReplyCounts}
            myPeerId={identity.id}
            onOpenRelationships={(tab) => handleOpenRelationships(activeProfileContact.fingerprint, tab)}
            notice={profileNotice}
            onFollowToggle={() => handleToggleFollow(activeProfileContact.publicKey)}
            onBlock={() => handleBlockPeer(activeProfileContact.fingerprint)}
            onMessage={() => handleSelectContact(activeProfileContact.fingerprint)}
            onAuthorClick={handleOpenPeerProfile}
            onOpenPost={handleOpenConversation}
            onLike={handleLikePost}
            onDislike={handleDislikePost}
            onHide={handleHidePost}
            onDelete={handleDeletePost}
            getRecommendationSummary={getRecommendationSummary}
          />
        )}

        {page === 'myProfile' && myProfileContact && (
          <ProfilePage
            contact={myProfileContact}
            posts={postViews.filter((post) => (post.authorFingerprint === identity?.id || post.object.author === identity?.publicKey) && !isHiddenPost(post)).sort((a, b) => new Date(b.object.created_at).getTime() - new Date(a.object.created_at).getTime())}
            likedPosts={postViews.filter((post) => getRecommendationSummary(post.object.object_id).recommended_by_me && post.object.author !== identity?.publicKey && !isHiddenPost(post)).sort((a, b) => new Date(b.object.created_at).getTime() - new Date(a.object.created_at).getTime())}
            contacts={visibleContacts}
            replyCounts={locallyKnownReplyCounts}
            followingCount={visibleContacts.filter((contact) => contact.followed).length}
            followerCount={visibleContacts.filter((contact) => contact.follower).length}
            onOpenRelationships={(tab) => handleOpenRelationships(identity.id, tab)}
            onAuthorClick={handleOpenPeerProfile}
            onLike={handleLikePost}
            onDislike={handleDislikePost}
            onHide={handleHidePost}
            onDelete={handleDeletePost}
            onOpenPost={handleOpenConversation}
            getRecommendationSummary={getRecommendationSummary}
            isOwnProfile
            profileSettings={
              <div className="profile-edit-card">
                <div className="profile-display-field">
                  <span>Generated handle</span>
                  <span className="monospace break-word">@{fingerprintToHumanName(identity.id)}</span>
                </div>
                <ProfilePictureEditor
                  seed={identity.id}
                  picture={myProfile.profilePicture}
                  onChange={(picture) => {
                    profileEditRevisionRef.current += 1;
                    setProfileSaveStatus('');
                    setMyProfile((previous) => ({ ...previous, profilePicture: picture }));
                  }}
                />
                <label>
                  Display Name
                  <input
                    value={myProfile.displayName}
                    onChange={(e) => {
                      profileEditRevisionRef.current += 1;
                      setProfileSaveStatus('');
                      setMyProfile((prev) => ({ ...prev, displayName: e.target.value }));
                    }}
                    placeholder="Optional"
                  />
                </label>
                <label>
                  Bio
                  <textarea
                    value={myProfile.bio}
                    onChange={(e) => {
                      profileEditRevisionRef.current += 1;
                      setProfileSaveStatus('');
                      setMyProfile((prev) => ({ ...prev, bio: e.target.value }));
                    }}
                    placeholder="Write a short bio"
                  />
                </label>
                <div className="row">
                  <button
                    className="btn"
                    type="button"
                    onClick={() => void handleSaveProfile()}
                    disabled={!profileHasUnsavedChanges || profileSaveStatus === 'Saving profile…'}
                  >
                    Save Profile
                  </button>
                  {profileSaveStatus ? <span className="note" role="status" aria-live="polite">{profileSaveStatus}</span> : null}
                </div>
                <div className="blocked-peers-settings">
                  <CollapsibleSection
                    title="Blocked Peers"
                    summary={`${myProfile.blockedPeers.length}`}
                    isOpen={blockedPeersOpen}
                    onToggle={() => setBlockedPeersOpen((open) => !open)}
                  >
                    <BlockedPeerList
                      peerIds={myProfile.blockedPeers}
                      contacts={contacts}
                      onUnblock={handleUnblockPeer}
                      onViewProfile={handleOpenPeerProfile}
                    />
                  </CollapsibleSection>
                  <CollapsibleSection
                    title="Hidden Posts"
                    summary={`${postViews.filter((post) => isHiddenPost(post)).length}`}
                    isOpen={hiddenPostsOpen}
                    onToggle={() => setHiddenPostsOpen((open) => !open)}
                  >
                    <HiddenPostList posts={postViews.filter((post) => isHiddenPost(post))} contacts={contacts} onUnhide={handleUnhidePost} />
                  </CollapsibleSection>
                </div>
              </div>
            }
          />
        )}

        {page === 'chat' && activeChatContact && identity && objectStoreRef.current && outboxStoreRef.current && (
          <DmChatPage
            contact={activeChatContact}
            counterparty={activeChatContact.publicKey}
            getIdentity={getDmIdentity}
            store={objectStoreRef.current}
            outbox={outboxStoreRef.current}
            resolveSenderEncryptionKey={resolveDmSenderEncryptionKey}
            dmService={dmServiceRef.current}
            events={dmEventsRef.current}
            isContactKnown={isDmContactKnown}
            connectionText={activeChatContact.connected ? 'Connected' : activeChatContact.online ? 'Online' : 'Offline'}
            myPeerId={identity.id}
            myProfilePicture={myProfile.profilePicture}
            onViewProfile={handleOpenPeerProfile}
            onBackToMessages={handleBackToMessages}
            onDeleteMessage={handleDeleteMessage}
          />
        )}

        {page === 'settings' && (
          <SettingsPage
            identityId={identity?.id ?? ''}
            publicKey={identity?.publicKey ?? ''}
            logs={logs}
            onClearLogs={() => setLogs([])}
            signalEndpoint={signalEndpoint}
            discoveryEndpoint={discoveryEndpoint}
            connectionStatus={connectionStatus}
            signallingStatus={signallingStatus}
            serverUseMode={serverUseMode}
            onSaveServerUseMode={handleSaveServerUseMode}
            connectedPeers={connectedPeersCount}
            syncStatus={syncStatus}
            targetPerHour={homeFeedTargetPerHour}
            onSaveHomeFeedTarget={handleSaveHomeFeedTarget}
            publishToDiscovery={publishToDiscovery}
            onSavePublishToDiscovery={handleSavePublishToDiscovery}
            objectStorageLimitMb={objectStorageLimitMb}
            objectStorageUsedBytes={objectStorageUsedBytes}
            onSaveObjectStorageLimit={handleSaveObjectStorageLimit}
            externalImageLimitMb={externalImageLimitMb}
            onSaveExternalImageLimit={handleSaveExternalImageLimit}
            webPushNotificationPreferences={webPushNotificationPreferences}
            onSaveWebPushNotificationPreference={handleSaveWebPushNotificationPreference}
            onWebPushChanged={refreshConnectedPeerProfiles}
            onExportIdentity={handleExportIdentity}
            onExportLocalObservations={handleExportLocalObservations}
            onImportIdentity={handleImportIdentity}
            onImportManualBinding={async (json) => {
              const { importManualBootstrapBinding } = await import('./services/manual-bootstrap-bindings');
              await importManualBootstrapBinding(json, {
                namespace: import.meta.env.VITE_LIBP2P_NETWORK_NAMESPACE?.trim() || 'mycelium:mainnet',
                configuredRelayMultiaddr: import.meta.env.VITE_LIBP2P_RELAY_MULTIADDR
              });
              const coordinator = bootstrapCoordinatorRef.current;
              if (coordinator) {
                try {
                  await coordinator.refresh();
                  return 'Signed binding imported and the bootstrap coordinator was refreshed.';
                } catch (error) {
                  return `Signed binding saved locally, but coordinator refresh failed: ${error instanceof Error ? error.message : String(error)}`;
                }
              }
              return 'Signed binding saved locally; it will be used when the opt-in libp2p runtime is enabled.';
            }}
            onExportManualBinding={async () => {
              const record = browserLibp2pTransportRef.current?.getLocalBinding();
              if (!record) throw new Error('No active published signed transport binding is available to export.');
              const json = JSON.stringify(record, null, 2);
              if (new TextEncoder().encode(json).byteLength > MAX_MANUAL_BINDING_BYTES) {
                throw new Error('The signed transport binding exceeds the 16 KiB export limit.');
              }
              return json;
            }}
            onCreateIdentity={handleCreateIdentity}
            onClearIdentity={handleClearIdentity}
            onAddPeerAddress={handleAddPeerByAddress}
            onResetApp={() => {
              setHiddenPostIds(new Set());
              setHiddenDiscoveryIds(new Set());
              setCollapsedHeader(true);
              localStorage.removeItem('hiddenPosts');
              localStorage.removeItem('hiddenDiscovery');
            }}
          />
        )}
          </>
        )}
        </main>
      </div>
    </div>
    </ExternalImageLimitContext.Provider>
    {welcomeWizardOpen && identity ? (
      <WelcomeWizard
        handle={fingerprintToHumanName(identity.id)}
        initialDisplayName={myProfile.displayName}
        onComplete={handleCompleteWelcome}
      />
    ) : null}
    {helpCenterOpen ? (
      <HelpCenter onClose={closeHelpCenter} onStartTour={startGuidedTour} />
    ) : null}
    {guidedTourOpen ? (
      <GuidedTour
        onExit={exitGuidedTour}
        onSkip={finishGuidedTour}
        onFinish={finishGuidedTour}
      />
    ) : null}
    {discoveryOnboardingOpen && identity ? (
      <ExternalImageLimitContext.Provider value={externalImageLimitMb}>
        <PopularPostsOnboarding
          posts={discoveryOnboardingVisiblePosts}
          contacts={contacts}
          status={discoveryOnboardingStatus}
          myPeerId={identity.id}
          myPublicKey={identity.publicKey}
          displayName={myProfile.displayName}
          handle={fingerprintToHumanName(identity.id)}
          onToggleFollow={handleToggleFollow}
          onFinish={finishDiscoveryOnboarding}
        />
      </ExternalImageLimitContext.Provider>
    ) : null}
    {firstPostOnboardingOpen && identity ? (
      <FirstPostOnboarding
        displayName={myProfile.displayName}
        handle={fingerprintToHumanName(identity.id)}
        onPublish={(content) => handleCreatePost(true, undefined, undefined, [], content, true)}
        onFinish={finishFirstPostOnboarding}
      />
    ) : null}
    </DmUnreadProvider>
  );
}

export default App;
