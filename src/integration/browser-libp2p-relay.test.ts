import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { expect, test as playwrightTest } from '@playwright/test';

playwrightTest.use({ ignoreHTTPSErrors: true });

let relayProcess: ChildProcess | undefined;
let relayAddress = process.env.MYCELIUM_TEST_RELAY_MULTIADDR?.trim() ?? '';
let relayDirectory = '';
const useExternalRelay = relayAddress.length > 0;

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a local relay port');
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => error ? reject(error) : resolveClose());
  });
  return address.port;
}

async function startLocalRelay(): Promise<void> {
  relayDirectory = await mkdtemp(join(tmpdir(), 'mycelium-libp2p-relay-e2e-'));
  const certPath = join(relayDirectory, 'cert.pem');
  const keyPath = join(relayDirectory, 'key.pem');
  const identityPath = join(relayDirectory, 'identity', 'relay.key');
  const port = await findFreePort();

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath,
    '-out', certPath,
    '-days', '1',
    '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'
  ], { stdio: 'ignore' });

  const serviceDirectory = resolve('services/libp2p-relay');
  relayProcess = spawn(process.execPath, [join(serviceDirectory, 'server.mjs')], {
    cwd: serviceDirectory,
    env: {
      ...process.env,
      RELAY_BIND_HOST: '127.0.0.1',
      RELAY_PORT: String(port),
      RELAY_PUBLIC_HOST: 'localhost',
      RELAY_TLS_CERT: certPath,
      RELAY_TLS_KEY: keyPath,
      RELAY_IDENTITY_KEY_PATH: identityPath
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let output = '';
  let errors = '';
  await new Promise<void>((resolveReady, rejectReady) => {
    const timeout = setTimeout(() => rejectReady(new Error(
      'Local relay did not become ready. stdout=' + output + ' stderr=' + errors
    )), 30_000);
    const fail = (error: Error) => {
      clearTimeout(timeout);
      rejectReady(new Error(error.message + '; stdout=' + output + '; stderr=' + errors));
    };
    relayProcess?.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/^RELAY_DIAL_MULTIADDR=(.+)$/m);
      if (match) {
        relayAddress = match[1].trim();
        clearTimeout(timeout);
        resolveReady();
      }
    });
    relayProcess?.stderr?.on('data', (chunk: Buffer) => {
      errors += chunk.toString();
    });
    relayProcess?.once('error', fail);
    relayProcess?.once('exit', (code) => {
      if (!relayAddress) fail(new Error('Local relay exited before becoming ready with code ' + code));
    });
  });
}

async function stopLocalRelay(): Promise<void> {
  if (relayProcess && relayProcess.exitCode == null) {
    relayProcess.kill('SIGTERM');
    await new Promise<void>((resolveExit) => {
      relayProcess?.once('exit', () => resolveExit());
      setTimeout(resolveExit, 5_000).unref();
    });
  }
  relayProcess = undefined;
  if (relayDirectory) {
    await rm(relayDirectory, { recursive: true, force: true });
    relayDirectory = '';
  }
}

playwrightTest.beforeAll(async () => {
  if (!useExternalRelay) await startLocalRelay();
});

playwrightTest.afterAll(async () => {
  if (!useExternalRelay) await stopLocalRelay();
});

playwrightTest('production browser runtime reserves the WSS relay and publishes its real signed WebRTC address', async ({ page }) => {
  await page.goto('/src/p2p/browser-libp2p-transport.ts');

  const result = await page.evaluate(async ({ address, useDefaultNode }) => {
    const transportUrl = new URL('/src/p2p/browser-libp2p-transport.ts', location.origin).href;
    const identityUrl = new URL('/src/crypto/identity.ts', location.origin).href;
    const { BrowserLibp2pTransport } = await import(/* @vite-ignore */ transportUrl);
    const { exportPrivateKey, exportPublicKey, generateIdentityKeyPair } = await import(/* @vite-ignore */ identityUrl);
    const records: any[] = [];
    const transportOptions: any = {
      relayMultiaddr: address,
      publishBinding: async (_socket: WebSocket, record: any) => {
        records.push(record);
        return record.binding.revision;
      }
    };
    if (!useDefaultNode) {
      const testNodeUrl = new URL('/src/integration/helpers/local-libp2p-node.ts', location.origin).href;
      const { createLocalBrowserLibp2pNode } = await import(/* @vite-ignore */ testNodeUrl);
      transportOptions.createNode = createLocalBrowserLibp2pNode;
    }
    const keys = await generateIdentityKeyPair();
    const identity = {
      publicKey: await exportPublicKey(keys.publicKey),
      privateKey: await exportPrivateKey(keys.privateKey)
    };
    const transport = new BrowserLibp2pTransport(identity, transportOptions);
    const started = await transport.start({ readyState: 1 } as WebSocket);
    const node = (transport as any).node;
    const advertisedAddress = node.getMultiaddrs()
      .map((candidate: any) => candidate.toString())
      .find((candidate: string) => candidate.includes('/p2p-circuit/webrtc/'));
    await transport.stop();
    return {
      peerId: started.peerId,
      published: started.published,
      advertisedAddress,
      bindingAddress: records[0]?.binding?.address_leases?.[0]?.address,
      bindingPeerId: records[0]?.binding?.peer_id
    };
  }, { address: relayAddress, useDefaultNode: useExternalRelay });

  expect(result.peerId).toMatch(/^12D3Koo/);
  expect(result.published).toBe(true);
  expect(result.advertisedAddress).toContain('/p2p-circuit/webrtc/');
  expect(result.bindingAddress).toBe(result.advertisedAddress);
  expect(result.bindingPeerId).toBe(result.peerId);
});

playwrightTest('two browser peers establish a direct WebRTC stream through the WSS relay helper', async ({ browser }) => {
  const contextA = await browser.newContext({ ignoreHTTPSErrors: true });
  const contextB = await browser.newContext({ ignoreHTTPSErrors: true });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();

  try {
    await Promise.all([
      pageA.goto('/src/p2p/browser-libp2p-transport.ts'),
      pageB.goto('/src/p2p/browser-libp2p-transport.ts')
    ]);

    const startPeer = async (page: typeof pageA) => page.evaluate(async (address) => {
      const instrumentationUrl = new URL('/browser-browser-relay-direct-poc/browser/rtc-instrumentation.js', location.origin).href;
      const peerUrl = new URL('/browser-browser-relay-direct-poc/browser/peer.js', location.origin).href;
      await import(/* @vite-ignore */ instrumentationUrl);
      const { createBrowserPeer, connectToRelay } = await import(/* @vite-ignore */ peerUrl);
      const node = await createBrowserPeer(() => {});
      await node.start();
      const advertised = await connectToRelay(node, address);
      (window as any).__myceliumRelayTestPeer = node;
      return {
        peerId: node.peerId.toString(),
        address: advertised.toString()
      };
    }, relayAddress);

    await Promise.all([
      pageA.addScriptTag({ url: '/browser-browser-relay-direct-poc/public/rtc-bootstrap.js' }),
      pageB.addScriptTag({ url: '/browser-browser-relay-direct-poc/public/rtc-bootstrap.js' })
    ]);

    const [peerA, peerB] = await Promise.all([startPeer(pageA), startPeer(pageB)]);
    const echo = await pageB.evaluate(async ({ target, payload }) => {
      const peerUrl = new URL('/browser-browser-relay-direct-poc/browser/peer.js', location.origin).href;
      const { exchangeEcho } = await import(/* @vite-ignore */ peerUrl);
      return exchangeEcho((window as any).__myceliumRelayTestPeer, target, payload);
    }, { target: peerA.address, payload: 'mycelium-direct-over-wss-relay' });

    expect(echo.echoed).toBe('mycelium-direct-over-wss-relay');
    expect(echo.remotePeer).toBe(peerA.peerId);
    expect(echo.libp2p.direct).toBe(true);
    expect(echo.libp2p.limits).toBeNull();
    expect(echo.libp2p.remoteAddr).toContain('/webrtc/p2p/');
    expect(echo.ice.localCandidateType).not.toBe('relay');
    expect(echo.ice.remoteCandidateType).not.toBe('relay');

    await Promise.all([
      pageA.evaluate(async () => await (window as any).__myceliumRelayTestPeer.stop()),
      pageB.evaluate(async () => await (window as any).__myceliumRelayTestPeer.stop())
    ]);
  } finally {
    await Promise.all([contextA.close(), contextB.close()]);
  }
});
