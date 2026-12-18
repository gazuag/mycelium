import { webcrypto } from 'node:crypto';
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  exportPublicKey,
  generateIdentityKeyPair,
  signStringWithKey
} from '../crypto/identity';
import {
  signTransportBinding,
  transportBindingFingerprint,
  type SignedTransportBinding,
  type TransportBinding
} from '../crypto/transport-binding';
import type { BootstrapSourcesResult } from '../services/bootstrap-sources';
import { loadTransportBindingRecords } from '../storage/transport-binding-revisions';
import { buildPacket, canonicalize, type MyceliumPacket } from './protocol';
import {
  createPeerIntroductionsRequestPayload,
  isInitialContactIntroductionPeer,
  PeerIntroductionsGuard,
  selectShareableBootstrapIntroductions,
  selectShareablePeerIntroductions,
  type PeerIntroductionsAuth
} from './peer-introductions';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

let fixtureIndex = 0;

function freshNamespace(): string {
  fixtureIndex += 1;
  return `mycelium:introductions:${fixtureIndex}`;
}

function timestamp(milliseconds: number): string {
  return new Date(Math.floor(milliseconds / 1000) * 1000).toISOString().slice(0, 19) + 'Z';
}

async function makeIdentity() {
  const pair = await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(pair.publicKey);
  return {
    pair,
    publicKey,
    fingerprint: await transportBindingFingerprint(publicKey)
  };
}

async function makeBinding(
  namespace: string,
  peerId: string,
  options: {
    pair?: CryptoKeyPair;
    revision?: number;
    address?: string;
    leaseExpiry?: number;
  } = {}
): Promise<{ record: SignedTransportBinding; pair: CryptoKeyPair }> {
  const pair = options.pair ?? await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(pair.publicKey);
  const now = Date.now();
  const expiresAt = now + 10 * 60_000;
  const stamp = timestamp;
  const record: TransportBinding = {
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: namespace,
    mycelium_public_key: publicKey,
    mycelium_fingerprint: await transportBindingFingerprint(publicKey),
    peer_id: peerId,
    transport_key_type: 'libp2p-ed25519',
    revision: options.revision ?? 0,
    issued_at: stamp(now - 1000),
    expires_at: stamp(expiresAt),
    revoked: false,
    address_leases: [{
      type: 'multiaddr',
      address: options.address
        ?? `/ip4/8.8.8.8/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${peerId}`,
      expires_at: stamp(options.leaseExpiry ?? expiresAt - 1000)
    }]
  };
  return { record: await signTransportBinding(record, pair.privateKey), pair };
}

async function signedPacket(
  identity: Awaited<ReturnType<typeof makeIdentity>>,
  localFingerprint: string,
  type: 'PEER_INTRODUCTIONS_REQUEST' | 'PEER_INTRODUCTIONS_RESPONSE',
  payload: Record<string, unknown>,
  sender = identity.fingerprint,
  recipient = localFingerprint
): Promise<MyceliumPacket> {
  return buildPacket(sender, recipient, type, payload, (unsigned) => (
    signStringWithKey(identity.pair.privateKey, canonicalize(unsigned))
  ));
}

async function makeAuth(
  peer?: Awaited<ReturnType<typeof makeIdentity>>,
  local?: Awaited<ReturnType<typeof makeIdentity>>
): Promise<{ auth: PeerIntroductionsAuth; peer: Awaited<ReturnType<typeof makeIdentity>>; local: Awaited<ReturnType<typeof makeIdentity>> }> {
  const peerIdentity = peer ?? await makeIdentity();
  const localIdentity = local ?? await makeIdentity();
  return {
    peer: peerIdentity,
    local: localIdentity,
    auth: {
      peerFingerprint: peerIdentity.fingerprint,
      localFingerprint: localIdentity.fingerprint,
      authenticatedPublicKey: peerIdentity.publicKey,
      expectedRemotePublicKey: peerIdentity.publicKey
    }
  };
}

function requestPayload(requestId = crypto.randomUUID().replace(/-/g, ''), now = Date.now()) {
  return {
    ...createPeerIntroductionsRequestPayload(),
    request_id: requestId,
    expires_at: new Date(now + 60_000).toISOString()
  };
}

function responsePayload(
  requestId: string,
  records: unknown[],
  expiresAt = new Date(Date.now() + 30_000).toISOString()
) {
  return {
    schema_version: 1,
    request_id: requestId,
    expires_at: expiresAt,
    records
  };
}

async function expectIntroductionError(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

describe('signed peer introductions', () => {
  it('requires the authenticated binding key, sender, recipient, and a valid signed request', async () => {
    const { auth, peer, local } = await makeAuth();
    const payload = requestPayload();
    const packet = await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', payload);
    const guard = new PeerIntroductionsGuard();
    await expect(guard.acceptRequest(packet, auth)).resolves.toMatchObject({ request_id: payload.request_id });

    await expectIntroductionError(
      new PeerIntroductionsGuard().acceptRequest(
        await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', requestPayload(), '00:00:00:00:00:00:00:00'),
        auth
      ),
      'IDENTITY_MISMATCH'
    );
    await expectIntroductionError(
      new PeerIntroductionsGuard().acceptRequest(
        await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', requestPayload(), peer.fingerprint, '00:00:00:00:00:00:00:00'),
        auth
      ),
      'IDENTITY_MISMATCH'
    );
    await expectIntroductionError(
      new PeerIntroductionsGuard().acceptRequest(packet, {
        ...auth,
        expectedRemotePublicKey: (await makeIdentity()).publicKey
      }),
      'UNAUTHENTICATED_SESSION'
    );
    await expectIntroductionError(
      new PeerIntroductionsGuard().acceptRequest({
        ...packet,
        payload: { ...packet.payload, request_id: 'b'.repeat(32) }
      }, auth),
      'INVALID_SIGNATURE'
    );
    const unsigned = await buildPacket(peer.fingerprint, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', requestPayload());
    await expectIntroductionError(new PeerIntroductionsGuard().acceptRequest(unsigned, auth), 'UNSIGNED_PACKET');
  });

  it('does not charge invalid signed requests against the accepted request quota', async () => {
    const { auth, peer, local } = await makeAuth();
    const guard = new PeerIntroductionsGuard();
    for (let index = 0; index < 4; index += 1) {
      const requestId = index.toString(16).padStart(32, '0');
      const invalid = await signedPacket(
        peer,
        local.fingerprint,
        'PEER_INTRODUCTIONS_REQUEST',
        requestPayload(requestId)
      );
      await expectIntroductionError(
        guard.acceptRequest({
          ...invalid,
          payload: { ...invalid.payload, request_id: 'b'.repeat(32) }
        }, auth),
        'INVALID_SIGNATURE'
      );
    }

    await expect(guard.acceptRequest(
      await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', requestPayload('a'.repeat(32))),
      auth
    )).resolves.toMatchObject({ request_id: 'a'.repeat(32) });
  });

  it('rejects expired, stale, and replayed packets and correlates responses to an outstanding request', async () => {
    const { auth, peer, local } = await makeAuth();
    const payload = requestPayload();
    const packet = await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', payload);
    const guard = new PeerIntroductionsGuard();
    await guard.acceptRequest(packet, auth);
    await expectIntroductionError(guard.acceptRequest(packet, auth), 'REPLAYED_MESSAGE');

    const expired = await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', {
      ...requestPayload(),
      expires_at: new Date(Date.now() - 1000).toISOString()
    });
    await expectIntroductionError(new PeerIntroductionsGuard().acceptRequest(expired, auth), 'EXPIRED_MESSAGE');

    const namespace = freshNamespace();
    const response = await signedPacket(
      peer,
      local.fingerprint,
      'PEER_INTRODUCTIONS_RESPONSE',
      responsePayload('a'.repeat(32), [])
    );
    await expectIntroductionError(
      new PeerIntroductionsGuard().acceptResponse(response, auth, 'b'.repeat(32), namespace),
      'REQUEST_MISMATCH'
    );
    expect(createPeerIntroductionsRequestPayload().request_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('validates namespace, direct public leases, revision heads, and same-revision equivocation before persistence', async () => {
    const { auth, peer, local } = await makeAuth();
    const namespace = freshNamespace();
    const guard = new PeerIntroductionsGuard();
    const first = await makeBinding(namespace, 'peerTransport123', { revision: 3 });
    const firstRequest = 'c'.repeat(32);
    const accepted = await guard.acceptResponse(
      await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_RESPONSE', responsePayload(firstRequest, [first.record])),
      auth,
      firstRequest,
      namespace
    );
    expect(accepted).toEqual([first.record]);
    expect(JSON.stringify(accepted[0])).toBe(JSON.stringify(first.record));
    const rows = await loadTransportBindingRecords(namespace, first.record.binding.mycelium_fingerprint);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.record).toEqual(first.record);
    expect(rows[0]?.sourceObservations).toContainEqual({
      source: `peer-intro:${peer.fingerprint}`,
      observedAt: expect.any(String)
    });

    const stale = await makeBinding(namespace, first.record.binding.peer_id, {
      pair: first.pair,
      revision: 2
    });
    await expectIntroductionError(
      guard.acceptResponse(
        await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_RESPONSE', responsePayload('d'.repeat(32), [stale.record])),
        auth,
        'd'.repeat(32),
        namespace
      ),
      'STALE_REVISION'
    );

    const equivocationBinding = {
      ...first.record.binding,
      address_leases: first.record.binding.address_leases.map((lease) => ({
        ...lease,
        address: lease.address.replace('/ip4/8.8.8.8/', '/ip4/1.1.1.1/')
      }))
    };
    const equivocation = await signTransportBinding(equivocationBinding, first.pair.privateKey);
    await expectIntroductionError(
      guard.acceptResponse(
        await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_RESPONSE', responsePayload('e'.repeat(32), [equivocation])),
        auth,
        'e'.repeat(32),
        namespace
      ),
      'STALE_REVISION'
    );

    const wrongNamespace = await makeBinding(`${namespace}:wrong`, 'peerTransportOther');
    await expectIntroductionError(
      guard.acceptResponse(
        await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_RESPONSE', responsePayload('f'.repeat(32), [wrongNamespace.record])),
        auth,
        'f'.repeat(32),
        namespace
      ),
      'WRONG_NAMESPACE'
    );
  });

  it('accepts public relay leases but rejects private and expired leases', async () => {
    const { auth, peer, local } = await makeAuth();
    const namespace = freshNamespace();
    const guard = new PeerIntroductionsGuard(() => Date.now() + 10_000);
    const privateRecord = await makeBinding(namespace, 'peerPrivate123', {
      address: '/ip4/10.0.0.2/udp/41000/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/peerPrivate123'
    });
    const relayRecord = await makeBinding(namespace, 'peerRelay123', {
      address: '/ip4/8.8.8.8/tcp/41000/tls/ws/p2p/relayPeer123/p2p-circuit/webrtc/p2p/peerRelay123'
    });
    const expiredLease = await makeBinding(namespace, 'peerExpired123', {
      leaseExpiry: Date.now() + 1000
    });
    const relayRequest = 'b'.repeat(32);
    const acceptedRelay = await new PeerIntroductionsGuard().acceptResponse(
      await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_RESPONSE', responsePayload(relayRequest, [relayRecord.record])),
      auth,
      relayRequest,
      namespace
    );
    expect(acceptedRelay).toEqual([relayRecord.record]);

    const invalidRecords: Array<[SignedTransportBinding, string]> = [
      [privateRecord.record, 'INVALID_RECORD'],
      [expiredLease.record, 'EXPIRED_ADDRESS_LEASE']
    ];
    for (const [index, [record, errorCode]] of invalidRecords.entries()) {
      await expectIntroductionError(
        guard.acceptResponse(
          await signedPacket(
            peer,
            local.fingerprint,
            'PEER_INTRODUCTIONS_RESPONSE',
            responsePayload(`${(index + 10).toString(16).padStart(32, '0')}`, [record])
          ),
          auth,
          `${(index + 10).toString(16).padStart(32, '0')}`,
          namespace
        ),
        errorCode
      );
    }
  });

  it('enforces response record and byte caps before signature verification', async () => {
    const { auth, peer, local } = await makeAuth();
    const namespace = freshNamespace();
    const guard = new PeerIntroductionsGuard();
    const oversized = {
      binding: {},
      signature: 'x'.repeat(17 * 1024)
    } as SignedTransportBinding;
    const tooMany = await signedPacket(
      peer,
      local.fingerprint,
      'PEER_INTRODUCTIONS_RESPONSE',
      responsePayload('1'.repeat(32), Array.from({ length: 9 }, () => oversized))
    );
    await expectIntroductionError(
      guard.acceptResponse(tooMany, auth, '1'.repeat(32), namespace),
      'RECORD_LIMIT'
    );
    const oversizedRecord = await signedPacket(
      peer,
      local.fingerprint,
      'PEER_INTRODUCTIONS_RESPONSE',
      responsePayload('2'.repeat(32), [oversized])
    );
    await expectIntroductionError(
      guard.acceptResponse(oversizedRecord, auth, '2'.repeat(32), namespace),
      'RECORD_SIZE_LIMIT'
    );
    const largeRecords = Array.from({ length: 8 }, () => ({
      binding: {},
      signature: 'x'.repeat(4_100)
    } as SignedTransportBinding));
    const tooLargeTotal = await signedPacket(
      peer,
      local.fingerprint,
      'PEER_INTRODUCTIONS_RESPONSE',
      responsePayload('3'.repeat(32), largeRecords)
    );
    await expectIntroductionError(
      guard.acceptResponse(tooLargeTotal, auth, '3'.repeat(32), namespace),
      'RESPONSE_SIZE_LIMIT'
    );
  });

  it('limits request rates per peer and globally and bounds concurrent response validation', async () => {
    const { auth, peer, local } = await makeAuth();
    const now = Date.now();
    const guard = new PeerIntroductionsGuard(() => now);
    for (let index = 0; index < 4; index += 1) {
      const payload = requestPayload(index.toString(16).padStart(32, '0'), now);
      await guard.acceptRequest(
        await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', payload),
        auth
      );
    }
    await expectIntroductionError(
      guard.acceptRequest(
        await signedPacket(peer, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', requestPayload('9'.repeat(32), now)),
        auth
      ),
      'RATE_LIMIT'
    );

    const globalGuard = new PeerIntroductionsGuard(() => now);
    const identities = await Promise.all(Array.from({ length: 16 }, () => makeIdentity()));
    let counter = 0;
    for (const identity of identities) {
      const peerAuth: PeerIntroductionsAuth = {
        peerFingerprint: identity.fingerprint,
        localFingerprint: local.fingerprint,
        authenticatedPublicKey: identity.publicKey,
        expectedRemotePublicKey: identity.publicKey
      };
      for (let index = 0; index < 4; index += 1) {
        counter += 1;
        const payload = requestPayload(counter.toString(16).padStart(32, '0'), now);
        await globalGuard.acceptRequest(
          await signedPacket(identity, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', payload),
          peerAuth
        );
      }
    }
    const extraIdentity = await makeIdentity();
    const extraAuth: PeerIntroductionsAuth = {
      peerFingerprint: extraIdentity.fingerprint,
      localFingerprint: local.fingerprint,
      authenticatedPublicKey: extraIdentity.publicKey,
      expectedRemotePublicKey: extraIdentity.publicKey
    };
    await expectIntroductionError(
      globalGuard.acceptRequest(
        await signedPacket(extraIdentity, local.fingerprint, 'PEER_INTRODUCTIONS_REQUEST', requestPayload('a'.repeat(32), now)),
        extraAuth
      ),
      'RATE_LIMIT'
    );

    const responseGuard = new PeerIntroductionsGuard();
    const pending = ['4', '5', '6'].map((digit) => digit.repeat(32));
    const responsePackets = await Promise.all(pending.map((requestId) => signedPacket(
      peer,
      local.fingerprint,
      'PEER_INTRODUCTIONS_RESPONSE',
      responsePayload(requestId, [])
    )));
    const calls = responsePackets.map((packet, index) => responseGuard.acceptResponse(
      packet,
      auth,
      pending[index]!,
      freshNamespace()
    ));
    await expectIntroductionError(calls[2]!, 'VALIDATION_LIMIT');
    await Promise.all(calls.slice(0, 2));
  });

  it('selects only bounded source-published routable records and only initial contacts may be queried', async () => {
    const namespace = freshNamespace();
    const records = await Promise.all(Array.from({ length: 9 }, (_, index) => (
      makeBinding(namespace, `peerShare${index}`)
    )));
    const sourceResult: BootstrapSourcesResult = {
      fetched: [records[0]!.record, ...records.slice(1, 8).map(({ record }) => record)],
      seed: [records[8]!.record],
      cached: [records[8]!.record],
      sourceFailures: [],
      seedFailures: []
    };
    const shareable = selectShareableBootstrapIntroductions(sourceResult);
    expect(shareable).toHaveLength(8);
    expect(shareable).not.toContainEqual(records[8]!.record);
    expect(selectShareablePeerIntroductions(records.map(({ record }) => record))).toHaveLength(8);
    expect(selectShareableBootstrapIntroductions({
      fetched: [],
      seed: []
    })).toEqual([]);

    const contactsAtStart = new Set(['initial-contact']);
    expect(isInitialContactIntroductionPeer('initial-contact', contactsAtStart)).toBe(true);
    expect(isInitialContactIntroductionPeer('introduced-peer', contactsAtStart)).toBe(false);
  });
});
