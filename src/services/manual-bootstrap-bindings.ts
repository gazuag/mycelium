import { peerIdFromString } from '@libp2p/peer-id';
import {
  TransportBindingError,
  verifyTransportBinding,
  type SignedTransportBinding
} from '../crypto/transport-binding';
import { parseTransportAddress } from '../crypto/transport-address-policy';
import { parseSecureRelayAddress } from '../p2p/libp2p-relay-address';
import { addTransportBindingSourceObservation } from '../storage/transport-binding-revisions';
import { TransportBindingCache } from './transport-binding-discovery';
import { MAX_MANUAL_BINDING_BYTES } from './manual-bootstrap-binding-constants';

export { MAX_MANUAL_BINDING_BYTES } from './manual-bootstrap-binding-constants';
const MANUAL_IMPORT_SOURCE = 'manual-import';

export interface ManualBootstrapBindingOptions {
  namespace: string;
  configuredRelayMultiaddr?: string;
  now?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateManualAddressPolicy(
  record: SignedTransportBinding,
  configuredRelayMultiaddr: string | undefined,
  now: number
): void {
  const peerId = record.binding.peer_id;
  const relayPrefix = configuredRelayMultiaddr?.trim()
    ? `${parseSecureRelayAddress(configuredRelayMultiaddr).address.toString()}/p2p-circuit/webrtc/`
    : undefined;
  const activeLeases = record.binding.address_leases.filter((lease) => (
    lease.type === 'multiaddr' && Date.parse(lease.expires_at) > now
  ));
  const validatedActiveLeases = activeLeases.map((lease) => {
    const parsed = parseTransportAddress(lease.address, peerId);
    const isPublicWebRtcDirect = parsed.type === 'webrtc-direct' && parsed.scope === 'public';
    const isConfiguredRelay = parsed.type === 'relay-webrtc'
      && relayPrefix !== undefined
      && lease.address.startsWith(relayPrefix)
      && (parsed.scope === 'public' || parsed.scope === 'unknown');
    return { isAllowed: isPublicWebRtcDirect || isConfiguredRelay };
  });
  const hasSupportedLease = validatedActiveLeases.some((lease) => lease.isAllowed);
  const allLeasesAllowed = validatedActiveLeases.length > 0
    && validatedActiveLeases.every((lease) => lease.isAllowed);
  if (!hasSupportedLease || !allLeasesAllowed) {
    throw new TransportBindingError(
      'ADDRESS_POLICY',
      'Binding contains an unsupported address or has no active public WebRTC Direct or exact configured relay lease'
    );
  }
}

export async function importManualBootstrapBinding(
  json: string,
  options: ManualBootstrapBindingOptions
): Promise<SignedTransportBinding> {
  if (typeof json !== 'string' || new TextEncoder().encode(json).byteLength > MAX_MANUAL_BINDING_BYTES) {
    throw new TransportBindingError('RECORD_TOO_LARGE', 'Manual binding JSON exceeds 16 KiB');
  }
  if (typeof options.namespace !== 'string' || options.namespace.length === 0) {
    throw new TransportBindingError('INVALID_CONFIG', 'A binding namespace is required');
  }

  let candidate: unknown;
  try {
    candidate = JSON.parse(json) as unknown;
  } catch {
    throw new TransportBindingError('INVALID_JSON', 'Manual binding must be valid JSON');
  }
  if (!isObject(candidate) || !isObject(candidate.binding)
    || typeof candidate.binding.mycelium_fingerprint !== 'string'
    || typeof candidate.binding.peer_id !== 'string') {
    throw new TransportBindingError('INVALID_RECORD', 'Manual binding must contain a signed binding record');
  }

  const now = options.now ?? Date.now();
  const verified = await verifyTransportBinding(candidate, {
    namespace: options.namespace,
    highestSeenRevision: -1,
    now
  });
  if (verified.binding.transport_key_type !== 'libp2p-ed25519') {
    throw new TransportBindingError('INVALID_BINDING', 'Manual binding uses an unsupported transport key type');
  }
  if (verified.binding.revoked) {
    throw new TransportBindingError('REVOKED_BINDING', 'Manual binding has been revoked');
  }
  try {
    if (peerIdFromString(verified.binding.peer_id).toString() !== verified.binding.peer_id) {
      throw new Error('Non-canonical Peer ID');
    }
  } catch {
    throw new TransportBindingError('INVALID_PEER_ID', 'Manual binding has an invalid terminal Peer ID');
  }
  validateManualAddressPolicy(verified, options.configuredRelayMultiaddr, now);

  const cache = new TransportBindingCache(
    options.namespace,
    verified.binding.mycelium_fingerprint
  );
  await cache.apply([verified], now);
  const observedAt = new Date(now).toISOString();
  await addTransportBindingSourceObservation(
    options.namespace,
    verified.binding.mycelium_fingerprint,
    verified.binding.peer_id,
    { source: MANUAL_IMPORT_SOURCE, observedAt },
    now
  );
  return structuredClone(verified);
}
