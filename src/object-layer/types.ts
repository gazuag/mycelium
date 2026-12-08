export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface ReplicationPolicy {
  readonly replication_budget?: number;
  readonly expires_at?: string;
}

export interface DistributedObject {
  readonly object_id: string;
  readonly object_type: string;
  readonly author: string;
  readonly recipient?: string;
  readonly created_at: string;
  readonly expires_at?: string;
  readonly sequence?: number;
  readonly payload: JsonValue;
  readonly signature: string;
  readonly replication_policy: ReplicationPolicy;
  readonly object_id_version?: 2 | 3;
  readonly content_hash?: string;
  readonly author_proof?: string;
}

export type PostObject = DistributedObject & { readonly object_type: 'mycelium.post' };

export interface PostMention {
  readonly handle: string;
  readonly peerId: string;
  readonly publicKey: string;
}

export type RecommendationObject = DistributedObject & { readonly object_type: 'mycelium.recommendation' };

export type RecommendationAction = 'recommend' | 'withdraw';

export interface LocalPostView {
  readonly object: PostObject;
  readonly authorFingerprint: string;
  readonly authorDisplayName?: string;
  readonly source?: 'local' | 'peer' | 'discovery';
  readonly notInterested?: boolean;
  readonly hidden?: boolean;
  readonly injectedAt?: number;
}

export interface DeletionTombstone {
  readonly target_object_id: string;
  readonly target_object_type: 'mycelium.post' | 'mycelium.dm';
  readonly target_author: string;
  readonly target_created_at: string;
  readonly target_recipient?: string;
  readonly delete_request_id: string;
  readonly deleted_at: string;
}

export type LocalPostMetadata = Omit<LocalPostView, 'object' | 'authorFingerprint'> & {
  readonly object_id: string;
  readonly authorFingerprint: string;
};

export interface LocalPostMetadataStore {
  put(metadata: LocalPostMetadata): Promise<void>;
  get(objectId: string): Promise<LocalPostMetadata | null>;
  delete(objectId: string): Promise<void>;
  query(): Promise<LocalPostMetadata[]>;
}

export interface RecommendationSequenceStore {
  next(author: string): Promise<number>;
}

export interface RecommendationSummary {
  readonly post_id: string;
  readonly active_recommenders: readonly string[];
  readonly active_recommender_count: number;
  readonly followed_recommenders: readonly string[];
  readonly followed_recommender_count: number;
  readonly recommended_by_me: boolean;
}

export interface ObjectStorePacket {
  readonly protocol: 'mycelium';
  readonly version: 1;
  readonly id: string;
  readonly type: 'OBJECT_STORE';
  readonly timestamp: string;
  readonly sender: string;
  readonly recipient: string | null;
  readonly payload: { readonly object: DistributedObject };
  readonly signature: string;
}

export interface DmDeliveryAckPacket {
  readonly protocol: 'mycelium';
  readonly version: 1;
  readonly id: string;
  readonly type: 'DM_DELIVERY_ACK';
  readonly timestamp: string;
  readonly sender: string;
  readonly recipient: string | null;
  readonly payload: {
    readonly object_id: string;
    readonly dm_author: string;
    readonly dm_recipient: string;
    readonly dm_created_at: string;
  };
  readonly signature: string;
}

export interface ObjectBatchPacket {
  readonly protocol: 'mycelium';
  readonly version: 1;
  readonly id: string;
  readonly type: 'OBJECT_BATCH';
  readonly timestamp: string;
  readonly sender: string;
  readonly recipient: string | null;
  readonly payload: {
    readonly objects: readonly DistributedObject[];
    readonly page?: ObjectBatchPage;
  };
  readonly signature: string;
}

export interface FeedCursor {
  readonly created_at: string;
  readonly object_id: string;
}

export interface FeedPageMetadata {
  readonly request_id: string | null;
  readonly next_cursor: FeedCursor | null;
  readonly has_more: boolean;
}

export interface PostRequestPayload {
  readonly since?: string | null;
  readonly limit?: number;
  readonly after?: FeedCursor | null;
  readonly requestId?: string;
}

export type ObjectBatchPage = FeedPageMetadata;

export interface PostRequestPacket {
  readonly protocol: 'mycelium';
  readonly version: 1;
  readonly id: string;
  readonly type: 'POST_REQUEST';
  readonly timestamp: string;
  readonly sender: string;
  readonly recipient: string | null;
  readonly payload: PostRequestPayload;
  readonly signature: string;
}

export interface FindQueryCriteria {
  readonly object_type?: string;
  readonly author?: string;
  readonly author_connected?: boolean;
  readonly recipient?: string;
  readonly created_after?: string;
  readonly created_before?: string;
  readonly page_before?: { readonly created_at: string; readonly object_id: string };
  readonly since?: string;
  readonly limit?: number;
  readonly order?: 'created_at_desc';
}

export interface FindPacket {
  readonly protocol: 'mycelium';
  readonly version: 1;
  readonly id: string;
  readonly type: 'FIND';
  readonly timestamp: string;
  readonly sender: string;
  readonly recipient: string | null;
  readonly payload: { readonly requested_objects: readonly string[]; readonly object_id: string; readonly requestId: string; readonly ttl: number; readonly expiresAt: string; readonly origin?: string; readonly object_type?: string; readonly author?: string; readonly author_connected?: boolean; readonly recipient?: string; readonly created_after?: string; readonly created_before?: string; readonly page_before?: { readonly created_at: string; readonly object_id: string }; readonly since?: string; readonly limit?: number; readonly order?: 'created_at_desc' };
  readonly signature: string;
}

export interface FindResponsePacket {
  readonly protocol: 'mycelium';
  readonly version: 1;
  readonly id: string;
  readonly type: 'FIND_RESPONSE';
  readonly timestamp: string;
  readonly sender: string;
  readonly recipient: string | null;
  readonly payload: { readonly objects: readonly DistributedObject[]; readonly object_id: string; readonly requestId: string; readonly expiresAt?: string; readonly origin?: string; readonly object?: DistributedObject; readonly complete?: boolean; readonly pagination_supported?: boolean; readonly has_more?: boolean };
  readonly signature: string;
}

export type ObjectPacket = ObjectStorePacket | ObjectBatchPacket | DmDeliveryAckPacket | FindPacket | FindResponsePacket;

export interface ObjectTransport {
  connectedPeers(): string[];
  send(peerId: string, packet: ObjectPacket): Promise<void>;
  onPacket(handler: (peerId: string, packet: ObjectPacket, sourceManager?: object) => void): () => void;
}

export type ObjectContent = Omit<
  DistributedObject,
  'object_id' | 'author' | 'signature' | 'object_id_version' | 'content_hash' | 'author_proof'
>;

export type ObjectCriteria = Partial<Pick<DistributedObject, 'object_id' | 'object_type' | 'author' | 'created_at' | 'expires_at' | 'sequence'>> & {
  readonly recipient?: string;
  readonly created_after?: string;
  readonly created_before?: string;
  readonly since?: string;
  readonly limit?: number;
  readonly order?: 'created_at_desc';
};

export interface ObjectStore {
  put(object: DistributedObject): Promise<boolean>;
  get(objectId: string): Promise<DistributedObject | null>;
  delete(objectId: string): Promise<void>;
  query(criteria?: ObjectCriteria): Promise<DistributedObject[]>;
}

export interface DeletionAwareObjectStore extends ObjectStore {
  getDeletionTombstone(targetObjectId: string): Promise<DeletionTombstone | null>;
  queryDeletionTombstones(): Promise<DeletionTombstone[]>;
  applyDeletionTombstone(tombstone: DeletionTombstone): Promise<boolean>;
}

export type ObjectSignatureVerifier = (author: string, content: string, signature: string) => Promise<boolean>;

export interface ObjectIdentity {
  readonly nodeId: string;
  readonly publicKey: string;
  sign(data: string): Promise<string>;
  verify(publicKey: string, data: string, signature: string): Promise<boolean>;
}