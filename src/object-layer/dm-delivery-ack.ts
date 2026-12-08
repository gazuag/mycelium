import { deriveFingerprint, verifySignedString } from '../crypto/identity';
import { buildPacket, canonicalize, isMyceliumPacket, type PacketSigner } from '../p2p/protocol';
import type { DmDeliveryAckPacket, DistributedObject } from './types';

export interface DmDeliveryAckExpectation {
  readonly peerId: string;
  readonly localPeerId: string;
  readonly remotePublicKey: string;
  readonly object: DistributedObject;
}

export async function buildDmDeliveryAckPacket(
  sender: string,
  recipient: string,
  object: DistributedObject,
  signer: PacketSigner
): Promise<DmDeliveryAckPacket> {
  if (object.object_type !== 'mycelium.dm' || !object.recipient) {
    throw new Error('A direct-message object is required for a delivery acknowledgement');
  }
  return await buildPacket(sender, recipient, 'DM_DELIVERY_ACK', {
    object_id: object.object_id,
    dm_author: object.author,
    dm_recipient: object.recipient,
    dm_created_at: object.created_at
  }, signer) as DmDeliveryAckPacket;
}

export async function verifyDmDeliveryAck(
  value: unknown,
  expected: DmDeliveryAckExpectation
): Promise<boolean> {
  if (!isMyceliumPacket(value) || value.type !== 'DM_DELIVERY_ACK') return false;
  const packet = value as DmDeliveryAckPacket;
  if (!Number.isFinite(Date.parse(packet.timestamp)) || new Date(packet.timestamp).toISOString() !== packet.timestamp) return false;
  if (packet.sender !== expected.peerId
    || packet.recipient !== expected.localPeerId
    || packet.payload.object_id !== expected.object.object_id
    || packet.payload.dm_author !== expected.object.author
    || packet.payload.dm_recipient !== expected.object.recipient
    || packet.payload.dm_created_at !== expected.object.created_at
    || expected.object.object_type !== 'mycelium.dm'
    || expected.object.author === expected.object.recipient) return false;

  let fingerprint: string;
  try {
    fingerprint = await deriveFingerprint(expected.remotePublicKey);
  } catch {
    return false;
  }
  if (fingerprint !== expected.peerId || expected.object.recipient !== expected.remotePublicKey) return false;

  if (!decodeSignature(packet.signature)) return false;
  const { signature: _signature, ...unsignedPacket } = packet;
  try {
    return await verifySignedString(expected.remotePublicKey, canonicalize(unsignedPacket), packet.signature);
  } catch {
    return false;
  }
}

function decodeSignature(value: string): Uint8Array | null {
  try {
    const binary = atob(value);
    if (binary.length !== 64) return null;
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}
