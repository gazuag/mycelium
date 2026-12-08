import { describe, expect, it } from 'vitest';
import {
  deriveFingerprint,
  exportPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair,
  signString
} from '../crypto/identity';
import { canonicalize } from '../p2p/protocol';
import { buildDmDeliveryAckPacket, verifyDmDeliveryAck } from './dm-delivery-ack';
import type { DistributedObject } from './types';

async function identity() {
  const pair = await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(pair.publicKey);
  return {
    publicKey,
    privateKey: await exportPrivateKey(pair.privateKey),
    fingerprint: await deriveFingerprint(publicKey)
  };
}

function dm(author: string, recipient: string): DistributedObject {
  return {
    object_id: 'a'.repeat(64),
    object_type: 'mycelium.dm',
    author,
    recipient,
    created_at: '2026-12-01T10:00:00.000Z',
    expires_at: '2026-12-31T10:00:00.000Z',
    payload: { ciphertext: 'opaque' },
    signature: 'object-signature',
    replication_policy: { replication_budget: 3 }
  };
}

describe('DM delivery acknowledgements', () => {
  it('creates a signed receipt bound to the exact DM and verifies it against the authenticated recipient', async () => {
    const sender = await identity();
    const recipient = await identity();
    const object = dm(sender.publicKey, recipient.publicKey);
    const packet = await buildDmDeliveryAckPacket(
      recipient.fingerprint,
      sender.fingerprint,
      object,
      (unsigned) => signString(recipient.privateKey, canonicalize(unsigned))
    );

    await expect(verifyDmDeliveryAck(packet, {
      peerId: recipient.fingerprint,
      localPeerId: sender.fingerprint,
      remotePublicKey: recipient.publicKey,
      object
    })).resolves.toBe(true);
  });

  it('rejects altered message IDs, wrong packet endpoints, and invalid signatures', async () => {
    const sender = await identity();
    const recipient = await identity();
    const object = dm(sender.publicKey, recipient.publicKey);
    const packet = await buildDmDeliveryAckPacket(
      recipient.fingerprint,
      sender.fingerprint,
      object,
      (unsigned) => signString(recipient.privateKey, canonicalize(unsigned))
    );

    await expect(verifyDmDeliveryAck({
      ...packet,
      payload: { ...packet.payload, object_id: 'b'.repeat(64) }
    }, {
      peerId: recipient.fingerprint,
      localPeerId: sender.fingerprint,
      remotePublicKey: recipient.publicKey,
      object
    })).resolves.toBe(false);

    await expect(verifyDmDeliveryAck({ ...packet, recipient: recipient.fingerprint }, {
      peerId: recipient.fingerprint,
      localPeerId: sender.fingerprint,
      remotePublicKey: recipient.publicKey,
      object
    })).resolves.toBe(false);

    await expect(verifyDmDeliveryAck({ ...packet, signature: 'unsigned-v1' }, {
      peerId: recipient.fingerprint,
      localPeerId: sender.fingerprint,
      remotePublicKey: recipient.publicKey,
      object
    })).resolves.toBe(false);
  });

  it('rejects a receipt from a different identity even if the message ID matches', async () => {
    const sender = await identity();
    const recipient = await identity();
    const impostor = await identity();
    const object = dm(sender.publicKey, recipient.publicKey);
    const packet = await buildDmDeliveryAckPacket(
      impostor.fingerprint,
      sender.fingerprint,
      object,
      (unsigned) => signString(impostor.privateKey, canonicalize(unsigned))
    );

    await expect(verifyDmDeliveryAck(packet, {
      peerId: impostor.fingerprint,
      localPeerId: sender.fingerprint,
      remotePublicKey: impostor.publicKey,
      object
    })).resolves.toBe(false);
  });
});
