import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { privateKeyToProtobuf } from '@libp2p/crypto/keys';

import {
  createSecureRelayAddress,
  loadOrCreateRelayPrivateKey,
  readRelayConfig,
  startRelay
} from './server.mjs';

function validEnv(directory) {
  return {
    RELAY_BIND_HOST: '0.0.0.0',
    RELAY_PORT: '9443',
    RELAY_PUBLIC_HOST: 'discover.unfilter.ing',
    RELAY_TLS_CERT: join(directory, 'cert.pem'),
    RELAY_TLS_KEY: join(directory, 'key.pem'),
    RELAY_IDENTITY_KEY_PATH: join(directory, 'identity', 'relay.key')
  };
}

async function withTempDirectory(callback) {
  const directory = await mkdtemp(join(tmpdir(), 'mycelium-relay-test-'));
  try {
    await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('validates a secure relay configuration and applies the expected defaults', async () => {
  await withTempDirectory(async (directory) => {
    const config = readRelayConfig(validEnv(directory));
    assert.equal(config.bindHost, '0.0.0.0');
    assert.equal(config.port, 9443);
    assert.equal(config.publicHost, 'discover.unfilter.ing');
    assert.equal(config.maxReservations, 25);
    assert.equal(config.reservationTtlMs, 30 * 60 * 1000);
    assert.equal(config.identityKeyPath, join(directory, 'identity', 'relay.key'));

    const constrained = readRelayConfig({
      ...validEnv(directory),
      RELAY_MAX_RESERVATIONS: '1',
      RELAY_RESERVATION_TTL_MS: '10000'
    });
    assert.equal(constrained.maxReservations, 1);
    assert.equal(constrained.reservationTtlMs, 10_000);
  });
});

test('rejects unsafe or malformed relay configuration', async () => {
  await withTempDirectory(async (directory) => {
    const env = validEnv(directory);
    assert.throws(() => readRelayConfig({ ...env, RELAY_BIND_HOST: 'localhost' }), /IPv4/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_PORT: '65536' }), /RELAY_PORT/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_PUBLIC_HOST: 'https://bad.example' }), /DNS hostname/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_TLS_CERT: '' }), /RELAY_TLS_CERT/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_IDENTITY_KEY_PATH: '' }), /RELAY_IDENTITY_KEY_PATH/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_MAX_RESERVATIONS: '0' }), /RELAY_MAX_RESERVATIONS/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_MAX_RESERVATIONS: '10001' }), /RELAY_MAX_RESERVATIONS/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_MAX_RESERVATIONS: 'many' }), /RELAY_MAX_RESERVATIONS/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_RESERVATION_TTL_MS: '999' }), /RELAY_RESERVATION_TTL_MS/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_RESERVATION_TTL_MS: '86400001' }), /RELAY_RESERVATION_TTL_MS/);
    assert.throws(() => readRelayConfig({ ...env, RELAY_RESERVATION_TTL_MS: 'forever' }), /RELAY_RESERVATION_TTL_MS/);
  });
});

test('persists a stable Ed25519 relay identity with restrictive file permissions', async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, 'identity', 'relay.key');
    const first = await loadOrCreateRelayPrivateKey(path);
    const second = await loadOrCreateRelayPrivateKey(path);
    assert.equal(first.type, 'Ed25519');
    assert.equal(peerIdFromPrivateKey(first).toString(), peerIdFromPrivateKey(second).toString());
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(
      Buffer.from(await readFile(path)),
      Buffer.from(privateKeyToProtobuf(first))
    );
  });
});

test('concurrent first starts converge on one persisted relay identity', async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, 'identity', 'relay.key');
    const [first, second] = await Promise.all([
      loadOrCreateRelayPrivateKey(path),
      loadOrCreateRelayPrivateKey(path)
    ]);
    assert.equal(peerIdFromPrivateKey(first).toString(), peerIdFromPrivateKey(second).toString());
  });
});

test('refuses a corrupt relay identity rather than silently rotating it', async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, 'relay.key');
    await writeFile(path, 'not-a-libp2p-private-key', { mode: 0o600 });
    await assert.rejects(loadOrCreateRelayPrivateKey(path), /invalid/);
  });
});

test('builds a valid WSS relay multiaddr using the persistent Peer ID', async () => {
  await withTempDirectory(async (directory) => {
    const key = await loadOrCreateRelayPrivateKey(join(directory, 'relay.key'));
    const peerId = peerIdFromPrivateKey(key).toString();
    const address = createSecureRelayAddress({
      publicHost: 'discover.unfilter.ing',
      port: 9443,
      peerId
    });
    assert.equal(
      address.toString(),
      '/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/' + peerId
    );
    assert.throws(() => createSecureRelayAddress({
      publicHost: 'not a host',
      port: 9443,
      peerId
    }), /DNS hostname/);
    assert.throws(() => createSecureRelayAddress({
      publicHost: 'discover.unfilter.ing',
      port: 9443,
      peerId: 'not-a-peer-id'
    }));
  });
});

test('starts a bounded relay node and returns its externally dialable address', async () => {
  await withTempDirectory(async (directory) => {
    const env = validEnv(directory);
    await writeFile(env.RELAY_TLS_CERT, 'test certificate');
    await writeFile(env.RELAY_TLS_KEY, 'test private key');

    let capturedOptions;
    let stopped = false;
    const key = await loadOrCreateRelayPrivateKey(env.RELAY_IDENTITY_KEY_PATH);
    const peerId = peerIdFromPrivateKey(key);
    const relay = await startRelay({
      env,
      logger: { log() {} },
      createNode: async (options) => {
        capturedOptions = options;
        return {
          peerId,
          start: async () => {},
          stop: async () => { stopped = true; },
          getMultiaddrs: () => [multiaddr('/ip4/0.0.0.0/tcp/9443/tls/ws')]
        };
      }
    });

    assert.equal(capturedOptions.addresses.listen[0], '/ip4/0.0.0.0/tcp/9443/tls/ws');
    assert.equal(capturedOptions.privateKey.type, 'Ed25519');
    assert.ok(capturedOptions.services.relay);
    assert.equal(relay.peerId, peerId.toString());
    assert.equal(
      relay.dialAddress,
      '/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/' + peerId.toString()
    );
    await relay.stop();
    assert.equal(stopped, true);
  });
});
