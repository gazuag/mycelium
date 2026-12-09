/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_E2E_TEST_API?: string;
  readonly VITE_BOOTSTRAP_ENDPOINTS?: string;
  readonly VITE_BOOTSTRAP_SEED_MIRRORS?: string;
  readonly VITE_BOOTSTRAP_RELEASE_KEY_MANIFEST?: string;
  readonly VITE_BOOTSTRAP_MINIMUM_RELEASE_MANIFEST_SEQUENCE?: string;
  readonly VITE_BOOTSTRAP_MINIMUM_SEQUENCE?: string;
  readonly VITE_BOOTSTRAP_PEER_INTRODUCTIONS_ENABLED?: string;
  readonly VITE_LIBP2P_RELAY_MULTIADDR?: string;
  readonly VITE_LIBP2P_NETWORK_NAMESPACE?: string;
  readonly VITE_LIBP2P_RUNTIME_ENABLED?: string;
  readonly VITE_LIBP2P_TEST_ADDRESS_POLICY?: 'local' | 'public';
}

interface MyceliumE2ETestAPI {
  state(): {
    identityId: string;
    connectedPeers: string[];
    signallingStatus: string;
    serverUseMode: 'server-assisted' | 'peer-only';
    activePeerAttemptIds: string[];
    followingPeerIds: string[];
    contacts: Array<{ peerId: string; followed: boolean; follower: boolean; dmEncryptionKeyAvailable: boolean }>;
    discoveryPostIds: string[];
    localBootstrapBindingAvailable: boolean;
    bootstrapCoordinatorReady: boolean;
    bootstrapCandidateIds: string[];
    localTransportPeerId: string | null;
    logs: string[];
  };
  connectPeer(peerId: string): Promise<void>;
  disconnectPeer(peerId: string): boolean;
  getLocalBootstrapBinding(): unknown | null;
  importBootstrapBinding(record: unknown): Promise<string>;
  refreshBootstrap(): Promise<void>;
  fetchP2PDiscovery(): Promise<void>;
  sendAuthenticatedProfile(peerId: string): Promise<void>;
  sendDirectMessage(peerId: string, plaintext: string): Promise<{ status: string; queued: boolean; keyChanged: boolean }>;
  readConversation(peerId: string): Promise<Array<{ status: string; text: string | null }>>;
  discoverConnectedPeerProfiles(): Promise<{
    discoveredPeerIds: string[];
    connectedPeerIds: string[];
    activeAttemptPeerIds: string[];
  }>;
  followPeer(peerId: string, followed: boolean): Promise<void>;
  refreshHomeFeed(): Promise<void>;
  identityProfiles(): Promise<Array<{ peerId: string; author: string; objectId: string }>>;
  identityProfile(peerId: string): Promise<unknown>;
  cacheIdentityProfile(profile: unknown, peerId: string): Promise<void>;
  findIdentityProfiles(peerId: string, authorConnected?: boolean, ttl?: number): Promise<{
    responderPeerId: string;
    requestId: string;
    authors: string[];
  }>;
  findObjectsByQuery(peerId: string, objectType: string, authorConnected?: boolean, ttl?: number): Promise<{
    responderPeerId: string;
    requestId: string;
    authors: string[];
  }>;
  findObject(objectId: string, peerId: string): Promise<{ found: boolean; objectId?: string; requestId: string }>;
  createLocalTestPost(content: string): Promise<string>;
  objectIdForPost(content: string): Promise<string | null>;
  deleteObject(objectId: string): Promise<void>;
  sendObject(objectId: string, peerId: string): Promise<void>;
  sendInvalidObject(objectId: string, peerId: string): Promise<void>;
}

interface Window {
  __MYCELIUM_E2E__?: MyceliumE2ETestAPI;
}

declare module 'virtual:mycelium-username-vocabulary' {
  export const adjectives: readonly string[];
  export const singularNouns: readonly string[];
  export const pluralNouns: readonly string[];
  export const verbs: readonly string[];
}
