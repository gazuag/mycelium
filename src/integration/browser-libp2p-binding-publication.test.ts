import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { expect, test as playwrightTest } from '@playwright/test';

playwrightTest.use({ ignoreHTTPSErrors: true });

const relayMultiaddr = process.env.MYCELIUM_TEST_RELAY_MULTIADDR?.trim() ?? '';
const pythonExecutable = process.env.MYCELIUM_TEST_PYTHON
  ? resolve(process.env.MYCELIUM_TEST_PYTHON)
  : resolve('mycelium-server/.venv/bin/python');

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a local discovery port');
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => error ? reject(error) : resolveClose());
  });
  return address.port;
}

async function startLocalDiscoveryServer() {
  const directory = await mkdtemp(join(tmpdir(), 'mycelium-binding-e2e-'));
  const certPath = join(directory, 'cert.pem');
  const keyPath = join(directory, 'key.pem');
  const databasePath = join(directory, 'discovery.db');
  const port = await findFreePort();

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath,
    '-out', certPath,
    '-days', '1',
    '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'
  ], { stdio: 'ignore' });

  const serverDirectory = resolve('mycelium-server');
  const process = spawn(pythonExecutable, [join(serverDirectory, 'server.py')], {
    cwd: serverDirectory,
    env: {
      ...globalThis.process.env,
      SIGNAL_HOST: '127.0.0.1',
      SIGNAL_PORT: String(port),
      TLS_CERT_PATH: certPath,
      TLS_KEY_PATH: keyPath,
      DISCOVERY_DB_PATH: databasePath
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let output = '';
  let errors = '';
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timeout = setTimeout(() => rejectReady(new Error(
        'Local discovery server did not become ready. stdout=' + output + ' stderr=' + errors
      )), 20_000);
      const fail = (error: Error) => {
        clearTimeout(timeout);
        rejectReady(new Error(error.message + '; stdout=' + output + '; stderr=' + errors));
      };
      const checkReady = () => {
        if (output.includes('Secure server started on wss://')
          || errors.includes('Secure server started on wss://')) {
          clearTimeout(timeout);
          resolveReady();
        }
      };
      process.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        checkReady();
      });
      process.stderr?.on('data', (chunk: Buffer) => {
        errors += chunk.toString();
        checkReady();
      });
      process.once('error', fail);
      process.once('exit', (code) => {
        fail(new Error('Local discovery server exited before ready with code ' + code));
      });
    });
  } catch (error) {
    process.kill('SIGTERM');
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  return {
    url: 'wss://localhost:' + port,
    async stop() {
      if (process.exitCode == null) {
        process.kill('SIGTERM');
        await new Promise<void>((resolveExit) => {
          process.once('exit', () => resolveExit());
          setTimeout(resolveExit, 5_000).unref();
        });
      }
      await rm(directory, { recursive: true, force: true });
    }
  };
}

async function startBrowserIdentity(page: any, discoveryUrl: string) {
  return page.evaluate(async ({ relay, discovery }: { relay: string; discovery: string }) => {
    const runtimeUrl = new URL('/src/p2p/browser-libp2p-transport.ts', location.origin).href;
    const identityUrl = new URL('/src/crypto/identity.ts', location.origin).href;
    const discoveryModuleUrl = new URL('/src/services/transport-binding-discovery.ts', location.origin).href;
    const { BrowserLibp2pTransport, MYCELIUM_MAINNET_NAMESPACE } = await import(/* @vite-ignore */ runtimeUrl);
    const { exportPrivateKey, exportPublicKey, generateIdentityKeyPair } = await import(/* @vite-ignore */ identityUrl);
    const { handleTransportBindingResult } = await import(/* @vite-ignore */ discoveryModuleUrl);

    const socket = new WebSocket(discovery);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      socket.addEventListener('open', () => resolveOpen(), { once: true });
      socket.addEventListener('error', () => rejectOpen(new Error('Discovery WebSocket failed to open')), { once: true });
    });
    socket.addEventListener('message', (event) => {
      try {
        handleTransportBindingResult(JSON.parse(String(event.data)));
      } catch {
        // Ignore unrelated signalling and peer-list messages.
      }
    });

    const keys = await generateIdentityKeyPair();
    const publicKey = await exportPublicKey(keys.publicKey);
    const identity = {
      publicKey,
      privateKey: await exportPrivateKey(keys.privateKey)
    };
    const { transportBindingFingerprint } = await import(/* @vite-ignore */ new URL('/src/crypto/transport-binding.ts', location.origin).href);
    const fingerprint = await transportBindingFingerprint(publicKey);
    const transport = new BrowserLibp2pTransport(identity, { relayMultiaddr: relay });
    const started = await transport.start(socket);
    if (!started.published) throw new Error('Browser transport did not publish its signed binding');

    (window as any).__bindingE2E = {
      socket,
      transport,
      fingerprint,
      peerId: started.peerId,
      namespace: MYCELIUM_MAINNET_NAMESPACE
    };
    return { fingerprint, peerId: started.peerId, published: started.published };
  }, { relay: relayMultiaddr, discovery: discoveryUrl });
}

async function preparePeerSession(
  page: any,
  remoteFingerprint: string,
  remotePeerId: string
) {
  return page.evaluate(async ({ remoteFingerprint, remotePeerId }: { remoteFingerprint: string; remotePeerId: string }) => {
    const state = (window as any).__bindingE2E;
    const discoveryModuleUrl = new URL('/src/services/transport-binding-discovery.ts', location.origin).href;
    const sessionModuleUrl = new URL('/src/p2p/libp2p-peer-session.ts', location.origin).href;
    const webrtcModuleUrl = new URL('/src/p2p/webrtc.ts', location.origin).href;
    const { getTransportBindings } = await import(/* @vite-ignore */ discoveryModuleUrl);
    const { BrowserLibp2pPeerSessionAdapter } = await import(/* @vite-ignore */ sessionModuleUrl);
    const { PeerConnectionManager } = await import(/* @vite-ignore */ webrtcModuleUrl);

    const records = await getTransportBindings(
      state.socket,
      state.namespace,
      remoteFingerprint
    );
    const remoteBinding = records.find((record: any) => record.binding.peer_id === remotePeerId);
    if (!remoteBinding) throw new Error('Could not retrieve the remote peer transport binding');

    const receivedRequests: Array<{ peerId: string; requestId: string }> = [];
    const noop = () => {};
    const manager = new PeerConnectionManager(
      state.fingerprint,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      async () => 'e2e-test-signature',
      ['profiles', 'posts', 'messages'],
      'mycelium-libp2p-e2e',
      undefined,
      (peerId: string, requestId: string) => receivedRequests.push({ peerId, requestId }),
      undefined,
      { externalTransport: true }
    );

    const node = state.transport.getNode();
    const relay = state.transport.getRelayMultiaddr();
    if (!node || !relay) throw new Error('Browser libp2p transport is not running');
    const adapter = new BrowserLibp2pPeerSessionAdapter(node, relay);
    await adapter.start(async (transportPeerId: string, channel: any) => {
      if (transportPeerId !== remotePeerId) {
        throw new Error('Inbound transport Peer ID did not match the signed binding');
      }
      manager.attachExternalDataChannel(remoteFingerprint, channel);
    });

    state.remoteFingerprint = remoteFingerprint;
    state.remotePeerId = remotePeerId;
    state.remoteBinding = remoteBinding;
    state.manager = manager;
    state.sessionAdapter = adapter;
    state.receivedRequests = receivedRequests;

    return {
      remotePeerId,
      bindingFingerprint: remoteBinding.binding.mycelium_fingerprint,
      localTransportPeerId: adapter.localTransportPeerId,
      shouldInitiate: adapter.shouldInitiate(remotePeerId)
    };
  }, { remoteFingerprint, remotePeerId });
}

playwrightTest('browser transport binding publishes to and retrieves from the Python discovery registry', async ({ page }) => {
  playwrightTest.skip(!relayMultiaddr, 'Set MYCELIUM_TEST_RELAY_MULTIADDR to a reachable Circuit Relay v2 address');
  playwrightTest.skip(!existsSync(pythonExecutable), 'Set MYCELIUM_TEST_PYTHON or create mycelium-server/.venv');

  const discovery = await startLocalDiscoveryServer();
  try {
    await page.goto('/src/p2p/browser-libp2p-transport.ts');
    const peer = await startBrowserIdentity(page, discovery.url);
    const result = await page.evaluate(async () => {
      const state = (window as any).__bindingE2E;
      const { getTransportBindings } = await import(/* @vite-ignore */ new URL('/src/services/transport-binding-discovery.ts', location.origin).href);
      const records = await getTransportBindings(state.socket, state.namespace, state.fingerprint);
      return {
        peerId: state.peerId,
        fingerprint: state.fingerprint,
        recordCount: records.length,
        address: records[0]?.binding.address_leases[0]?.address,
        revision: records[0]?.binding.revision
      };
    });

    expect(peer.published).toBe(true);
    expect(result.recordCount).toBe(1);
    expect(result.peerId).toBe(peer.peerId);
    expect(result.address).toContain('/p2p-circuit/webrtc/');
    expect(result.revision).toBe(0);
  } finally {
    await page.evaluate(async () => {
      const state = (window as any).__bindingE2E;
      if (state?.transport) await state.transport.stop();
      state?.socket?.close();
    }).catch(() => {});
    await discovery.stop();
  }
});

playwrightTest('two browser peers carry existing Mycelium packets over direct libp2p WebRTC sessions', async ({ browser }) => {
  playwrightTest.setTimeout(90_000);
  playwrightTest.skip(!relayMultiaddr, 'Set MYCELIUM_TEST_RELAY_MULTIADDR to a reachable Circuit Relay v2 address');
  playwrightTest.skip(!existsSync(pythonExecutable), 'Set MYCELIUM_TEST_PYTHON or create mycelium-server/.venv');

  const discovery = await startLocalDiscoveryServer();
  const contextA = await browser.newContext({ ignoreHTTPSErrors: true });
  const contextB = await browser.newContext({ ignoreHTTPSErrors: true });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();

  try {
    await Promise.all([
      pageA.goto('/src/p2p/browser-libp2p-transport.ts'),
      pageB.goto('/src/p2p/browser-libp2p-transport.ts')
    ]);

    const [peerA, peerB] = await Promise.all([
      startBrowserIdentity(pageA, discovery.url),
      startBrowserIdentity(pageB, discovery.url)
    ]);

    const [sessionA, sessionB] = await Promise.all([
      preparePeerSession(pageA, peerB.fingerprint, peerB.peerId),
      preparePeerSession(pageB, peerA.fingerprint, peerA.peerId)
    ]);

    expect(sessionA.bindingFingerprint).toBe(peerB.fingerprint);
    expect(sessionB.bindingFingerprint).toBe(peerA.fingerprint);
    expect(sessionA.shouldInitiate).not.toBe(sessionB.shouldInitiate);

    const dialerPage = sessionA.shouldInitiate ? pageA : pageB;
    const dialerPeer = sessionA.shouldInitiate ? peerA : peerB;
    const receiverPage = sessionA.shouldInitiate ? pageB : pageA;

    const connected = await dialerPage.evaluate(async () => {
      const state = (window as any).__bindingE2E;
      const channel = await state.sessionAdapter.connect(
        state.remoteBinding,
        state.remoteFingerprint,
        state.manager
      );
      return {
        channelState: channel.readyState,
        activeSessions: state.sessionAdapter.activeSessionCount
      };
    });
    expect(connected.channelState).toBe('open');
    expect(connected.activeSessions).toBe(1);

    await expect.poll(async () => Promise.all([
      pageA.evaluate(() => (window as any).__bindingE2E.manager.isDataChannelOpen()
        && (window as any).__bindingE2E.manager.supportsCapability('profiles')),
      pageB.evaluate(() => (window as any).__bindingE2E.manager.isDataChannelOpen()
        && (window as any).__bindingE2E.manager.supportsCapability('profiles'))
    ]), { timeout: 30_000 }).toEqual([true, true]);

    const requestSent = await dialerPage.evaluate(async () => {
      return (window as any).__bindingE2E.manager.requestIdentityProfile('libp2p-peer-session-e2e');
    });
    expect(requestSent).toBe(true);

    await expect.poll(
      () => receiverPage.evaluate(() => (window as any).__bindingE2E.receivedRequests),
      { timeout: 15_000 }
    ).toEqual([{
      peerId: dialerPeer.fingerprint,
      requestId: 'libp2p-peer-session-e2e'
    }]);

    const connectionInfo = await dialerPage.evaluate(() => {
      const state = (window as any).__bindingE2E;
      const connections = state.transport.getNode().getConnections(state.remotePeerId);
      return {
        direct: connections.some((connection: any) => connection.direct === true),
        directUnlimited: connections.some((connection: any) => connection.direct === true && connection.limits == null),
        remoteAddresses: connections.map((connection: any) => connection.remoteAddr.toString())
      };
    });
    expect(connectionInfo.direct).toBe(true);
    expect(connectionInfo.directUnlimited).toBe(true);
    expect(connectionInfo.remoteAddresses.some((address: string) =>
      address.includes('/webrtc/p2p/')
    )).toBe(true);
  } finally {
    for (const page of [pageA, pageB]) {
      await page.evaluate(async () => {
        const state = (window as any).__bindingE2E;
        state?.manager?.closeConnection();
        await state?.sessionAdapter?.stop();
        await state?.transport?.stop();
        state?.socket?.close();
      }).catch(() => {});
    }
    await Promise.all([contextA.close(), contextB.close()]);
    await discovery.stop();
  }
});
