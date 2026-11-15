import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createEncryptionKeyBinding,
  deriveDmKey,
  exportEncryptionPrivateKey,
  exportEncryptionPublicKey,
  generateEncryptionKeyPair,
  importEncryptionPrivateKey,
  importEncryptionPublicKey
} from './dm-crypto';
import {
  deriveFingerprint,
  exportPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair,
  signString
} from './identity';
import {
  canonicalizePeerSignalAssociatedData,
  canonicalizePeerSignalEnvelope,
  createPeerSignalEnvelope,
  createPeerSignalKdfInfo,
  MAX_PEER_SIGNAL_ENVELOPE_BYTES,
  MAX_PEER_SIGNAL_PAYLOAD_BYTES,
  openPeerSignalEnvelope,
  PeerSignalReplayGuard,
  type PeerSignalIdentity,
  type PeerSignalPublicIdentity,
  type UnsignedPeerSignalEnvelope
} from './peer-signalling';
import { createObjectIdentity } from '../object-layer/identity';
import { createSignedIdentityObject } from '../object-layer/identity-object';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

interface TestPeer {
  readonly identity: PeerSignalIdentity;
  readonly publicIdentity: PeerSignalPublicIdentity;
  readonly fingerprint: string;
}

const negotiationId = 'peer-signal-negotiation-01';
const now = Date.parse('2026-11-14T12:00:00.000Z');

async function createPeer(displayName: string): Promise<TestPeer> {
  const [signingPair, encryptionPair] = await Promise.all([
    generateIdentityKeyPair(),
    generateEncryptionKeyPair()
  ]);
  const publicKey = await exportPublicKey(signingPair.publicKey);
  const signingPrivateKey = await exportPrivateKey(signingPair.privateKey);
  const encryptionPublicKey = await exportEncryptionPublicKey(encryptionPair.publicKey);
  const encryptionPrivateKey = await exportEncryptionPrivateKey(encryptionPair.privateKey);
  const objectIdentity = createObjectIdentity({ id: publicKey, publicKey, privateKey: signingPrivateKey });
  const identityObject = await createSignedIdentityObject({
    display_name: displayName,
    bio: '',
    encryption_public_key: encryptionPublicKey,
    encryption_key_binding: await createEncryptionKeyBinding({
      publicKey,
      privateKey: signingPrivateKey,
      encryptionPublicKey
    })
  }, objectIdentity);
  const fingerprint = await deriveFingerprint(publicKey);
  const publicIdentity = { identityObject };
  return {
    identity: { identityObject, signingPrivateKey, encryptionPrivateKey },
    publicIdentity,
    fingerprint
  };
}

async function createOfferEnvelope(
  sender: TestPeer,
  recipient: TestPeer,
  id = negotiationId,
  sdp = 'v=0\r\na=ice-ufrag:secret\r\n'
) {
  return createPeerSignalEnvelope(
    sender.identity,
    recipient.publicIdentity,
    id,
    'offer',
    { type: 'offer', sdp, negotiationId: id },
    { now }
  );
}

function flipBase64Byte(value: string): string {
  const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  bytes[0] ^= 1;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function resignEnvelope(
  unsigned: UnsignedPeerSignalEnvelope,
  sender: TestPeer
) {
  return {
    ...unsigned,
    signature: await signString(
      sender.identity.signingPrivateKey,
      canonicalizePeerSignalEnvelope(unsigned)
    )
  };
}

describe('peer-assisted signaling envelopes', () => {
  it('encrypts and decrypts signaling between validated identity objects', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const envelope = await createOfferEnvelope(alice, bob);

    expect(envelope).not.toHaveProperty('sdp');
    expect(JSON.stringify(envelope)).not.toContain('secret');
    await expect(openPeerSignalEnvelope(envelope, bob.identity, alice.publicIdentity, {
      negotiationId,
      signalType: 'offer',
      replayGuard: new PeerSignalReplayGuard(),
      now
    })).resolves.toEqual({
      type: 'offer',
      from: alice.fingerprint,
      to: bob.fingerprint,
      payload: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:secret\r\n', negotiationId }
    });
  });

  it('rejects invalid signatures before accepting plaintext', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const envelope = await createOfferEnvelope(alice, bob);

    await expect(openPeerSignalEnvelope(
      { ...envelope, signature: flipBase64Byte(envelope.signature) },
      bob.identity,
      alice.publicIdentity,
      { negotiationId, signalType: 'offer', replayGuard: new PeerSignalReplayGuard(), now }
    )).rejects.toThrow('signature is invalid');
  });

  it('rejects a message whose origin differs from the expected sender identity', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const mallory = await createPeer('Mallory');
    const envelope = await createOfferEnvelope(alice, bob);

    await expect(openPeerSignalEnvelope(
      envelope,
      bob.identity,
      mallory.publicIdentity,
      { negotiationId, signalType: 'offer', replayGuard: new PeerSignalReplayGuard(), now }
    )).rejects.toThrow('sender does not match');
  });

  it('rejects a message addressed to another recipient', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const mallory = await createPeer('Mallory');
    const envelope = await createOfferEnvelope(alice, bob);

    await expect(openPeerSignalEnvelope(
      envelope,
      mallory.identity,
      alice.publicIdentity,
      { negotiationId, signalType: 'offer', replayGuard: new PeerSignalReplayGuard(), now }
    )).rejects.toThrow('addressed to another identity');
  });

  it('rejects decryption with the wrong local ECDH private key', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const mallory = await createPeer('Mallory');
    const envelope = await createOfferEnvelope(alice, bob);

    await expect(openPeerSignalEnvelope(
      envelope,
      { ...bob.identity, encryptionPrivateKey: mallory.identity.encryptionPrivateKey },
      alice.publicIdentity,
      { negotiationId, signalType: 'offer', replayGuard: new PeerSignalReplayGuard(), now }
    )).rejects.toThrow('Local peer signal encryption key does not match identity');
  });

  it('rejects a local ECDH private key that does not match the signed identity', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const mismatchedPair = await generateEncryptionKeyPair();
    const mismatchedIdentity = {
      ...alice.identity,
      encryptionPrivateKey: await exportEncryptionPrivateKey(mismatchedPair.privateKey)
    };

    await expect(createPeerSignalEnvelope(
      mismatchedIdentity,
      bob.publicIdentity,
      negotiationId,
      'offer',
      { type: 'offer', sdp: 'v=0', negotiationId },
      { now }
    )).rejects.toThrow('Local peer signal encryption key does not match identity');
  });

  it('rejects modified ciphertext and metadata', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const envelope = await createOfferEnvelope(alice, bob);

    await expect(openPeerSignalEnvelope(
      { ...envelope, ciphertext: flipBase64Byte(envelope.ciphertext) },
      bob.identity,
      alice.publicIdentity,
      { negotiationId, signalType: 'offer', replayGuard: new PeerSignalReplayGuard(), now }
    )).rejects.toThrow('signature is invalid');

    const { signature: _signature, ...unsigned } = envelope;
    const modifiedUnsigned = {
      ...unsigned,
      expiresAt: new Date(Date.parse(unsigned.expiresAt) + 1_000).toISOString()
    };
    const modifiedAndResigned = await resignEnvelope(modifiedUnsigned, alice);
    await expect(openPeerSignalEnvelope(
      modifiedAndResigned,
      bob.identity,
      alice.publicIdentity,
      { negotiationId, signalType: 'offer', replayGuard: new PeerSignalReplayGuard(), now }
    )).rejects.toThrow('authentication failed');
  });

  it('rejects expired envelopes and unexpected negotiation IDs', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const envelope = await createOfferEnvelope(alice, bob);
    const replayGuard = new PeerSignalReplayGuard();

    await expect(openPeerSignalEnvelope(
      envelope,
      bob.identity,
      alice.publicIdentity,
      { negotiationId, signalType: 'offer', replayGuard, now: now + 61_000 }
    )).rejects.toThrow('expired');
    await expect(openPeerSignalEnvelope(
      envelope,
      bob.identity,
      alice.publicIdentity,
      { negotiationId: 'another-negotiation', signalType: 'offer', replayGuard, now }
    )).rejects.toThrow('negotiation ID mismatch');
  });

  it('rejects invalid signal types and wrong expected signal types', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');

    await expect(createPeerSignalEnvelope(
      alice.identity,
      bob.publicIdentity,
      negotiationId,
      'message' as unknown as 'offer',
      { type: 'message', data: 'not signaling', negotiationId },
      { now }
    )).rejects.toThrow('Invalid peer signal metadata');

    const envelope = await createOfferEnvelope(alice, bob);
    await expect(openPeerSignalEnvelope(
      envelope,
      bob.identity,
      alice.publicIdentity,
      { negotiationId, signalType: 'answer', replayGuard: new PeerSignalReplayGuard(), now }
    )).rejects.toThrow('type mismatch');
  });

  it('rejects duplicate message IDs and replay attempts', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const envelope = await createOfferEnvelope(alice, bob);
    const replayGuard = new PeerSignalReplayGuard();

    await openPeerSignalEnvelope(envelope, bob.identity, alice.publicIdentity, {
      negotiationId, signalType: 'offer', replayGuard, now
    });
    await expect(openPeerSignalEnvelope(envelope, bob.identity, alice.publicIdentity, {
      negotiationId, signalType: 'offer', replayGuard, now
    })).rejects.toThrow('replayed');
    expect(replayGuard.size).toBe(1);
  });

  it('bounds replay state and removes entries at expiry', () => {
    const replayGuard = new PeerSignalReplayGuard(1, 1);
    replayGuard.consume('aa:aa:aa:aa:aa:aa:aa:aa', 'a'.repeat(32), now + 1_000, now);
    expect(() => replayGuard.consume(
      'bb:bb:bb:bb:bb:bb:bb:bb',
      'b'.repeat(32),
      now + 2_000,
      now
    )).toThrow('at capacity');

    replayGuard.consume('bb:bb:bb:bb:bb:bb:bb:bb', 'b'.repeat(32), now + 2_000, now + 1_000);
    expect(replayGuard.size).toBe(1);
  });

  it('rejects oversized payloads and serialized envelopes', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    await expect(createOfferEnvelope(alice, bob, negotiationId, 's'.repeat(MAX_PEER_SIGNAL_PAYLOAD_BYTES + 1)))
      .rejects.toThrow('payload exceeds size limit');
    await expect(createOfferEnvelope(alice, bob, negotiationId, 'é'.repeat(50_001)))
      .rejects.toThrow('payload exceeds size limit');

    const envelope = await createOfferEnvelope(alice, bob);
    await expect(openPeerSignalEnvelope(
      { ...envelope, ciphertext: 'A'.repeat(MAX_PEER_SIGNAL_ENVELOPE_BYTES + 1) },
      bob.identity,
      alice.publicIdentity,
      { negotiationId, signalType: 'offer', replayGuard: new PeerSignalReplayGuard(), now }
    )).rejects.toThrow('oversized');
  });

  it('uses deterministic canonical serialization independent of property insertion order', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const envelope = await createOfferEnvelope(alice, bob);
    const reordered = Object.fromEntries(Object.entries(envelope).reverse()) as typeof envelope;
    const { signature: _signature, ...unsigned } = reordered;

    expect(canonicalizePeerSignalEnvelope(unsigned)).toBe(
      canonicalizePeerSignalEnvelope(Object.fromEntries(Object.entries(unsigned).reverse()) as UnsignedPeerSignalEnvelope)
    );
    await expect(openPeerSignalEnvelope(reordered, bob.identity, alice.publicIdentity, {
      negotiationId, signalType: 'offer', replayGuard: new PeerSignalReplayGuard(), now
    })).resolves.toMatchObject({ type: 'offer' });
  });

  it('derives keys in a domain separate from direct-message encryption', async () => {
    const alice = await createPeer('Alice');
    const bob = await createPeer('Bob');
    const envelope = await createOfferEnvelope(alice, bob);
    const alicePrivateKey = await importEncryptionPrivateKey(alice.identity.encryptionPrivateKey);
    const bobPublicKey = await importEncryptionPublicKey(bob.identity.identityObject.payload.encryption_public_key);
    const dmKey = await deriveDmKey(
      alicePrivateKey,
      bobPublicKey,
      new Uint8Array(createPeerSignalKdfInfo(alice.fingerprint, bob.fingerprint, negotiationId))
    );

    await expect(crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: Uint8Array.from(atob(envelope.nonce), (character) => character.charCodeAt(0)),
        additionalData: new TextEncoder().encode(canonicalizePeerSignalAssociatedData(envelope)),
        tagLength: 128
      },
      dmKey,
      Uint8Array.from(atob(envelope.ciphertext), (character) => character.charCodeAt(0))
    )).rejects.toThrow();
  });
});
