import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  unlink,
  writeFile
} from 'node:fs/promises';

import { circuitRelayServer } from '@libp2p/circuit-relay-v2';
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { identify } from '@libp2p/identify';
import { noise } from '@libp2p/noise';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { webSockets } from '@libp2p/websockets';
import { yamux } from '@libp2p/yamux';
import { createLibp2p } from 'libp2p';

const DNS_HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function requiredValue(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(name + ' is required');
  return value;
}

function readPort(value, fallback) {
  const port = Number(value ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('RELAY_PORT must be an integer between 1 and 65535');
  }
  return port;
}

function readBoundedInteger(value, name, fallback, minimum, maximum) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(name + ' must be an integer between ' + minimum + ' and ' + maximum);
  }
  return parsed;
}

export function readRelayConfig(env = process.env) {
  const bindHost = (env.RELAY_BIND_HOST ?? '0.0.0.0').trim();
  if (isIP(bindHost) !== 4) {
    throw new Error('RELAY_BIND_HOST must be an IPv4 address');
  }

  const publicHost = requiredValue(env, 'RELAY_PUBLIC_HOST');
  if (!DNS_HOSTNAME_PATTERN.test(publicHost)) {
    throw new Error('RELAY_PUBLIC_HOST must be a DNS hostname');
  }

  return {
    bindHost,
    port: readPort(env.RELAY_PORT, '9443'),
    publicHost: publicHost.toLowerCase(),
    maxReservations: readBoundedInteger(env.RELAY_MAX_RESERVATIONS, 'RELAY_MAX_RESERVATIONS', 25, 1, 10_000),
    reservationTtlMs: readBoundedInteger(env.RELAY_RESERVATION_TTL_MS, 'RELAY_RESERVATION_TTL_MS', 30 * 60 * 1000, 1_000, 24 * 60 * 60 * 1000),
    tlsCertPath: resolve(requiredValue(env, 'RELAY_TLS_CERT')),
    tlsKeyPath: resolve(requiredValue(env, 'RELAY_TLS_KEY')),
    identityKeyPath: resolve(requiredValue(env, 'RELAY_IDENTITY_KEY_PATH'))
  };
}

async function readExistingRelayPrivateKey(path) {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }

  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error('Relay identity key path must be a regular file, not a symlink');
  }

  const bytes = await readFile(path);
  if (bytes.byteLength < 32 || bytes.byteLength > 4096) {
    throw new Error('Relay identity key file has an invalid size');
  }

  let privateKey;
  try {
    privateKey = privateKeyFromProtobuf(bytes);
  } catch {
    throw new Error('Relay identity key file is corrupt or invalid');
  }

  if (privateKey.type !== 'Ed25519') {
    throw new Error('Relay identity key must be Ed25519');
  }

  await chmod(path, 0o600);
  return privateKey;
}

export async function loadOrCreateRelayPrivateKey(keyPath) {
  const path = resolve(keyPath);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  const existing = await readExistingRelayPrivateKey(path);
  if (existing) return existing;

  const generated = await generateKeyPair('Ed25519');
  const temporaryPath = path + '.' + process.pid + '.' + randomUUID() + '.tmp';
  await writeFile(temporaryPath, privateKeyToProtobuf(generated), {
    flag: 'wx',
    mode: 0o600
  });

  try {
    try {
      await link(temporaryPath, path);
      return generated;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const concurrentlyCreated = await readExistingRelayPrivateKey(path);
      if (!concurrentlyCreated) throw new Error('Relay identity key creation raced unexpectedly');
      return concurrentlyCreated;
    }
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

export function createSecureRelayAddress({ publicHost, port, peerId }) {
  if (typeof publicHost !== 'string' || !DNS_HOSTNAME_PATTERN.test(publicHost)) {
    throw new Error('Relay public host must be a DNS hostname');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Relay port must be an integer between 1 and 65535');
  }
  if (typeof peerId !== 'string' || peerId.length === 0) {
    throw new Error('Relay Peer ID is required');
  }
  peerIdFromString(peerId);
  return multiaddr('/dns4/' + publicHost.toLowerCase() + '/tcp/' + port + '/tls/ws/p2p/' + peerId);
}

export async function startRelay({
  env = process.env,
  createNode = createLibp2p,
  logger = console
} = {}) {
  const config = readRelayConfig(env);
  const privateKey = await loadOrCreateRelayPrivateKey(config.identityKeyPath);
  const cert = readFileSync(config.tlsCertPath);
  const key = readFileSync(config.tlsKeyPath);
  const listenAddress = '/ip4/' + config.bindHost + '/tcp/' + config.port + '/tls/ws';

  const node = await createNode({
    privateKey,
    addresses: { listen: [listenAddress] },
    transports: [webSockets({
      https: {
        cert,
        key,
        minVersion: 'TLSv1.2',
        handshakeTimeout: 10_000
      }
    })],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: {
      identify: identify(),
      relay: circuitRelayServer({
        hopTimeout: 15_000,
        maxInboundHopStreams: 100,
        maxOutboundHopStreams: 100,
        maxOutboundStopStreams: 100,
        reservations: {
          maxReservations: config.maxReservations,
          reservationClearInterval: 60_000,
          reservationTtl: config.reservationTtlMs,
          defaultDurationLimit: 10 * 60_000,
          defaultDataLimit: 1_048_576n
        }
      })
    }
  });

  try {
    await node.start();
    const peerId = node.peerId.toString();
    const actualListenAddress = node.getMultiaddrs()
      .find((address) => address.toString().includes('/tls/ws'));
    if (!actualListenAddress) {
      throw new Error('Relay did not bind its configured secure WebSocket address');
    }

    const dialAddress = createSecureRelayAddress({
      publicHost: config.publicHost,
      port: config.port,
      peerId
    });

    logger.log('RELAY_READY peerId=' + peerId + ' maxReservations=' + config.maxReservations + ' reservationTtlMs=' + config.reservationTtlMs);
    logger.log('RELAY_LISTEN_MULTIADDR=' + actualListenAddress.toString());
    logger.log('RELAY_DIAL_MULTIADDR=' + dialAddress.toString());
    logger.log('Relay exposes Circuit Relay v2 only; no Mycelium application protocol is registered.');

    return {
      node,
      peerId,
      listenAddress: actualListenAddress.toString(),
      dialAddress: dialAddress.toString(),
      stop: () => node.stop()
    };
  } catch (error) {
    await node.stop().catch(() => {});
    throw error;
  }
}

async function main() {
  const relay = await startRelay();
  let stopping = false;

  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    try {
      await relay.stop();
      console.log('RELAY_STOPPED signal=' + signal);
    } catch (error) {
      console.error('RELAY_STOP_FAILED', error);
      process.exitCode = 1;
    }
  };

  process.once('SIGINT', () => void stop('SIGINT'));
  process.once('SIGTERM', () => void stop('SIGTERM'));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main().catch((error) => {
    console.error('RELAY_START_FAILED', error);
    process.exitCode = 1;
  });
}
