import { webcrypto } from 'node:crypto';
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exportPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair
} from '../crypto/identity';
import {
  signTransportBinding,
  transportBindingFingerprint,
  verifyTransportBinding,
  type SignedTransportBinding,
  type TransportBinding
} from '../crypto/transport-binding';
import {
  getTransportBindings,
  handleTransportBindingResult,
  publishTransportBinding,
  TransportBindingCache
} from './transport-binding-discovery';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

let fixtureIndex = 0;

async function makeBinding(
  namespace: string,
  peerId: string,
  revision = 0,
  revoked = false,
  pair?: CryptoKeyPair,
  privateKey?: string | CryptoKey
): Promise<{ record: SignedTransportBinding; pair: CryptoKeyPair; fingerprint: string }> {
  const signingPair = pair ?? await generateIdentityKeyPair();
  const publicKey = await exportPublicKey(signingPair.publicKey);
  const fingerprint = await transportBindingFingerprint(publicKey);
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000);
  const expires = new Date(issued.getTime() + 10 * 60 * 1000);
  const timestamp = (value: Date) => value.toISOString().slice(0, 19) + 'Z';
  const binding: TransportBinding = {
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: namespace,
    mycelium_public_key: publicKey,
    mycelium_fingerprint: fingerprint,
    peer_id: peerId,
    transport_key_type: 'libp2p-ed25519',
    revision,
    issued_at: timestamp(issued),
    expires_at: timestamp(expires),
    revoked,
    address_leases: revoked ? [] : [{
      type: 'multiaddr',
      address: `/ip4/192.0.2.1/tcp/4001/p2p/${peerId}`,
      expires_at: timestamp(new Date(expires.getTime() - 1000))
    }]
  };
  return {
    record: await signTransportBinding(binding, privateKey ?? signingPair.privateKey),
    pair: signingPair,
    fingerprint
  };
}

function freshNamespace(): string {
  fixtureIndex += 1;
  return `mycelium:test:${fixtureIndex}`;
}

describe('transport-binding signing and discovery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('signs and verifies contract records using 64-byte P1363 signatures', async () => {
    const namespace = freshNamespace();
    const { record, fingerprint } = await makeBinding(namespace, 'peerDeviceA');
    expect(atob(record.signature)).toHaveLength(64);
    await expect(verifyTransportBinding(record, {
      namespace,
      highestSeenRevision: -1
    })).resolves.toEqual(record);

    await expect(verifyTransportBinding({
      ...record,
      binding: { ...record.binding, revision: 1 }
    }, { namespace, highestSeenRevision: -1 })).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });
    expect(fingerprint).toBe(record.binding.mycelium_fingerprint);
  });

  it('signs with the exported base64 private key', async () => {
    const namespace = freshNamespace();
    const signingPair = await generateIdentityKeyPair();
    const privateKey = await exportPrivateKey(signingPair.privateKey);
    const { record } = await makeBinding(namespace, 'peerDeviceA', 0, false, signingPair, privateKey);

    expect(atob(record.signature)).toHaveLength(64);
    await expect(verifyTransportBinding(record, {
      namespace,
      highestSeenRevision: -1
    })).resolves.toEqual(record);
  });

  it('uses persistent per-peer revisions and revokes only the matching device', async () => {
    const namespace = freshNamespace();
    const first = await makeBinding(namespace, 'peerDeviceA');
    const second = await makeBinding(namespace, 'peerDeviceB', 0, false, first.pair);
    const cache = new TransportBindingCache(namespace, first.fingerprint);
    await cache.apply([first.record, second.record]);
    await cache.apply([first.record]);
    const changedAtSameRevision = await makeBinding(namespace, 'peerDeviceA', 0, false, first.pair);
    await expect(cache.apply([changedAtSameRevision.record])).rejects.toMatchObject({
      code: 'STALE_REVISION'
    });
    expect(cache.dialableRecords.map(({ binding }) => binding.peer_id)).toEqual([
      'peerDeviceA', 'peerDeviceB'
    ]);

    const revoked = await makeBinding(namespace, 'peerDeviceA', 1, true, first.pair);
    await cache.apply([revoked.record]);
    expect(cache.dialableRecords.map(({ binding }) => binding.peer_id)).toEqual(['peerDeviceB']);

    const reloaded = new TransportBindingCache(namespace, first.fingerprint);
    await expect(reloaded.apply([first.record])).rejects.toThrow('not newer than the stored revision');
    await expect(reloaded.apply([second.record])).resolves.toBeUndefined();
    const anotherDeviceRevisionOne = await makeBinding(namespace, 'peerDeviceB', 1, false, first.pair);
    await expect(reloaded.apply([anotherDeviceRevisionOne.record])).resolves.toBeUndefined();
  });

  it('does not advance any revision when one record in a result fails verification', async () => {
    const namespace = freshNamespace();
    const first = await makeBinding(namespace, 'peerDeviceA');
    const second = await makeBinding(namespace, 'peerDeviceB', 0, false, first.pair);
    const invalid = {
      ...second.record,
      signature: first.record.signature
    };
    const cache = new TransportBindingCache(namespace, first.fingerprint);
    await expect(cache.apply([first.record, invalid])).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });
    await expect(cache.apply([first.record])).resolves.toBeUndefined();
  });

  it('correlates GET and PUBLISH result messages and persists successful publication revision', async () => {
    const namespace = freshNamespace();
    const fixture = await makeBinding(namespace, 'peerDeviceA');
    const socket = {
      readyState: 1,
      send: vi.fn()
    } as unknown as WebSocket & { send: ReturnType<typeof vi.fn> };

    const getPromise = getTransportBindings(socket, namespace, fixture.fingerprint);
    const getRequest = JSON.parse(socket.send.mock.calls[0][0]);
    expect(getRequest.type).toBe('TRANSPORT_BINDING_GET');
    expect(handleTransportBindingResult({
      type: 'TRANSPORT_BINDING_RESULT',
      request_id: getRequest.request_id,
      ok: true,
      records: [fixture.record]
    })).toBe(true);
    await expect(getPromise).resolves.toEqual([fixture.record]);

    const publishFixture = await makeBinding(namespace, 'peerDeviceB', 0, false, fixture.pair);
    const publishPromise = publishTransportBinding(socket, publishFixture.record);
    for (let attempt = 0; socket.send.mock.calls.length < 2 && attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(socket.send).toHaveBeenCalledTimes(2);
    const publishRequest = JSON.parse(socket.send.mock.calls[1][0]);
    expect(publishRequest.type).toBe('TRANSPORT_BINDING_PUBLISH');
    expect(handleTransportBindingResult({
      type: 'TRANSPORT_BINDING_RESULT',
      request_id: publishRequest.request_id,
      ok: true,
      revision: 0
    })).toBe(true);
    await expect(publishPromise).resolves.toBe(0);
    await expect(publishTransportBinding(socket, publishFixture.record)).rejects.toMatchObject({
      code: 'STALE_REVISION'
    });
  });
});
