import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const ROOT = process.cwd();

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a local signalling port');
  const port = address.port;
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => error ? reject(error) : resolveClose());
  });
  return port;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const waitForExit = (timeoutMs: number) => new Promise<boolean>((resolveExit) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolveExit(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolveExit(true);
    };
    child.once('exit', onExit);
  });
  const stopped = waitForExit(5_000);
  child.kill('SIGTERM');
  if (await stopped) return;
  const killed = waitForExit(5_000);
  child.kill('SIGKILL');
  await killed;
}

function appendOutput(current: string, value: Buffer): string {
  return `${current}${value.toString()}`.slice(-64_000);
}

async function waitForLocalSocket(port: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolveConnect, reject) => {
        const socket = createConnection(port, '127.0.0.1');
        socket.once('connect', () => {
          socket.destroy();
          resolveConnect();
        });
        socket.once('error', reject);
      });
      return;
    } catch {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  }
  throw new Error('Local signalling server did not start');
}

async function state(page: Page) {
  return page.evaluate(() => window.__MYCELIUM_E2E__?.state() ?? null);
}

async function chooseServerUseMode(page: Page, mode: 'server-assisted' | 'peer-only') {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('radio', {
    name: mode === 'peer-only' ? 'Peer-only (testing)' : 'Server-assisted (default)'
  }).check();
}

test('discovery=false starts a fresh identity without remote discovery connections', async ({ browser, baseURL }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem('myceliumServerUseMode', 'server-assisted');
      const attempts: string[] = [];
      const remoteFetchAttempts: string[] = [];
      const bootstrapFetchAttempts: string[] = [];
      Object.assign(globalThis, {
        __SIGNAL_WS_ATTEMPTS__: attempts,
        __REMOTE_DISCOVERY_FETCH_ATTEMPTS__: remoteFetchAttempts,
        __BOOTSTRAP_FETCH_ATTEMPTS__: bootstrapFetchAttempts
      });
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = new Proxy(NativeWebSocket, {
        construct(target, args, newTarget) {
          const requestedUrl = new URL(String(args[0]), window.location.href);
          const isLoopback = requestedUrl.hostname === 'localhost'
            || requestedUrl.hostname === '127.0.0.1'
            || requestedUrl.hostname === '::1';
          if (!isLoopback) {
            attempts.push(requestedUrl.href);
            throw new Error('Test blocked a remote WebSocket before network access');
          }
          return Reflect.construct(target, args, newTarget);
        }
      });
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const requestedUrl = new URL(input instanceof Request ? input.url : String(input), window.location.href);
        if (requestedUrl.hostname === 'discover.unfilter.ing'
          && requestedUrl.port === '8447'
          && requestedUrl.pathname === '/bootstrap.json') {
          bootstrapFetchAttempts.push(requestedUrl.href);
          throw new Error('Test blocked the signed bootstrap fetch before network access');
        }
        if (requestedUrl.hostname === 'discover.unfilter.ing') {
          remoteFetchAttempts.push(requestedUrl.href);
          throw new Error('Test blocked a remote discovery fetch before network access');
        }
        return nativeFetch(input, init);
      };
    });

    const appUrl = new URL('?discovery=false', baseURL ?? 'http://127.0.0.1:8080').toString();
    await page.goto(appUrl);
    await page.waitForFunction(() => Boolean(window.__MYCELIUM_E2E__?.state().identityId));
    await page.waitForFunction(() => window.__MYCELIUM_E2E__?.state().logs.some((entry) =>
      entry.startsWith('Bootstrap summary:')
    ));

    expect((await state(page))?.serverUseMode).toBe('peer-only');
    expect((await state(page))?.signallingStatus).toBe('disabled');
    expect(await page.evaluate(() =>
      (globalThis as typeof globalThis & { __SIGNAL_WS_ATTEMPTS__?: string[] }).__SIGNAL_WS_ATTEMPTS__ ?? []
    )).toEqual([]);
    expect(await page.evaluate(() =>
      (globalThis as typeof globalThis & { __REMOTE_DISCOVERY_FETCH_ATTEMPTS__?: string[] }).__REMOTE_DISCOVERY_FETCH_ATTEMPTS__ ?? []
    )).toEqual([]);
    const expectedBootstrapUrls = (process.env.MYCELIUM_TEST_BOOTSTRAP_ENDPOINTS ?? '')
      .split(',').map((url) => url.trim()).filter(Boolean);
    expect(await page.evaluate(() =>
      (globalThis as typeof globalThis & { __BOOTSTRAP_FETCH_ATTEMPTS__?: string[] }).__BOOTSTRAP_FETCH_ATTEMPTS__ ?? []
    )).toEqual(expectedBootstrapUrls);
    expect((await state(page))?.logs.join('\\n')).not.toContain('Connecting to signalling endpoint');

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByLabel('Peer address').fill('@UnmagicalUnhumidIglooLeadsUncoarseInsects');
    await page.getByRole('button', { name: 'Follow peer' }).click();
    await page.waitForFunction(() => window.__MYCELIUM_E2E__?.state().logs.some((entry) =>
      entry.includes('No verified libp2p transport binding is available for')
    ));
    const logs = (await state(page))?.logs.join('\\n') ?? '';
    expect(logs.includes('Checking local signed transport bindings')
      || logs.includes('Queued local signed-binding lookup')).toBe(true);
    expect(logs).toContain('No verified libp2p transport binding is available for');
    expect(logs).not.toContain('Peer-only mode cannot establish a new connection without server-assisted signalling');
    expect(await page.evaluate(() =>
      (globalThis as typeof globalThis & { __SIGNAL_WS_ATTEMPTS__?: string[] }).__SIGNAL_WS_ATTEMPTS__ ?? []
    )).toEqual([]);
    expect(await page.evaluate(() =>
      (globalThis as typeof globalThis & { __REMOTE_DISCOVERY_FETCH_ATTEMPTS__?: string[] }).__REMOTE_DISCOVERY_FETCH_ATTEMPTS__ ?? []
    )).toEqual([]);
  } finally {
    await context.close();
  }
});

test('two browsers establish a direct data channel using encrypted WebSocket signalling', async ({ browser, baseURL }, testInfo) => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'mycelium-browser-encrypted-signalling-'));
  let signalServer: ChildProcess | undefined;
  const contexts: BrowserContext[] = [];

  try {
    const port = await findFreePort();
    const certificatePath = join(temporaryDirectory, 'server.crt');
    const privateKeyPath = join(temporaryDirectory, 'server.key');
    const databasePath = join(temporaryDirectory, 'discovery.sqlite');
    const certificate = spawnSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', privateKeyPath,
      '-out', certificatePath,
      '-days', '1',
      '-subj', '/CN=localhost'
    ], { cwd: ROOT, encoding: 'utf8' });
    if (certificate.status !== 0) {
      throw new Error(`Could not create temporary signalling TLS certificate:\n${certificate.stderr}`);
    }

    const projectPython = resolve(ROOT, '.venv/bin/python');
    const python = process.env.MYCELIUM_PYTHON ?? (existsSync(projectPython) ? projectPython : 'python3');
    const serverDirectory = resolve(ROOT, 'mycelium-server');
    const startedServer = spawn(python, [resolve(serverDirectory, 'server.py')], {
      cwd: serverDirectory,
      env: {
        ...process.env,
        SIGNAL_HOST: '127.0.0.1',
        SIGNAL_PORT: String(port),
        DISCOVERY_DB_PATH: databasePath,
        TLS_CERT_PATH: certificatePath,
        TLS_KEY_PATH: privateKeyPath
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    signalServer = startedServer;
    if (!startedServer.stdout || !startedServer.stderr) {
      throw new Error('Local signalling server process did not expose output streams');
    }
    let signalOutput = '';
    startedServer.stdout.on('data', (data: Buffer) => { signalOutput = appendOutput(signalOutput, data); });
    startedServer.stderr.on('data', (data: Buffer) => { signalOutput = appendOutput(signalOutput, data); });

    const signalUrl = `wss://localhost:${port}`;
    await waitForLocalSocket(port);
    const pages: Page[] = [];
    for (let index = 0; index < 2; index += 1) {
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      contexts.push(context);
      const page = await context.newPage();
      pages.push(page);
      await page.addInitScript((signalEndpoint) => {
        const socketUrls: string[] = [];
        const localSignalOrigin = new URL(signalEndpoint).origin;
        const SafeWebSocket = new Proxy(window.WebSocket, {
          construct(target, args, newTarget) {
            const requestedUrl = new URL(String(args[0]));
            const hostname = requestedUrl.hostname.replace(/^\[|\]$/g, '');
            const isLoopback = hostname === 'localhost'
              || hostname === '127.0.0.1'
              || hostname === '::1';
            let socketUrl = args[0];

            if (
              requestedUrl.protocol === 'wss:'
              && requestedUrl.hostname === 'discover.unfilter.ing'
              && requestedUrl.port === '8443'
            ) {
              socketUrl = signalEndpoint;
              socketUrls.push(signalEndpoint);
            } else if (requestedUrl.origin === localSignalOrigin) {
              socketUrls.push(signalEndpoint);
            } else if (!isLoopback) {
              throw new Error(`Blocked unexpected remote WebSocket endpoint: ${requestedUrl.href}`);
            }

            return Reflect.construct(target, [socketUrl, ...args.slice(1)], newTarget);
          }
        });
        Object.assign(globalThis, {
          __SIGNAL_WS_CREATIONS__: socketUrls,
          WebSocket: SafeWebSocket
        });
        const messages: string[] = [];
        Object.assign(globalThis, { __SIGNAL_WS_MESSAGES__: messages });
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data: string | ArrayBufferLike | Blob | ArrayBufferView) {
          Object.assign(globalThis, { __SIGNAL_WS__: this });
          if (typeof data === 'string') messages.push(data);
          return send.call(this, data);
        };
      }, signalUrl);
      await page.goto(baseURL ?? 'http://127.0.0.1:8080');
      await page.waitForFunction(() => {
        const current = window.__MYCELIUM_E2E__?.state();
        return current?.signallingStatus === 'connected' && Boolean(current.identityId);
      });
      await page.getByRole('button', { name: 'Close welcome' }).click();
    }

    const pageA = pages[0]!;
    const pageB = pages[1]!;
    const peerA = (await state(pageA))?.identityId;
    const peerB = (await state(pageB))?.identityId;
    if (!peerA || !peerB) throw new Error('Browser identities were not initialized');
    expect((await state(pageA))?.serverUseMode).toBe('server-assisted');
    const profileA = await pageA.evaluate((peerId) => window.__MYCELIUM_E2E__?.identityProfile(peerId), peerA);
    const profileB = await pageB.evaluate((peerId) => window.__MYCELIUM_E2E__?.identityProfile(peerId), peerB);
    await pageA.evaluate(({ profile, peerId }) => window.__MYCELIUM_E2E__?.cacheIdentityProfile(profile, peerId), {
      profile: profileB,
      peerId: peerB
    });

    await pageA.evaluate((peerId) => window.__MYCELIUM_E2E__?.connectPeer(peerId), peerB);
    await expect.poll(async () => (await state(pageA))?.activePeerAttemptIds.includes(peerB) ?? false).toBe(true);
    await expect.poll(async () => (await state(pageB))?.logs.join('\n') ?? '', {
      timeout: 15_000
    }).toMatch(new RegExp(`No valid, unexpired signed identity profile is available for ${peerA}`));
    await chooseServerUseMode(pageA, 'peer-only');
    await expect.poll(async () => (await state(pageA))?.serverUseMode).toBe('peer-only');
    await expect.poll(async () => (await state(pageA))?.activePeerAttemptIds.includes(peerB) ?? false, {
      timeout: 10_000
    }).toBe(false);
    await expect.poll(async () => (await state(pageA))?.signallingStatus).toBe('disabled');
    const socketCreationCount = await pageA.evaluate(() =>
      (globalThis as typeof globalThis & { __SIGNAL_WS_CREATIONS__?: string[] }).__SIGNAL_WS_CREATIONS__?.length ?? 0
    );
    await pageA.waitForTimeout(3_500);
    expect((await state(pageA))?.signallingStatus).toBe('disabled');
    expect(await pageA.evaluate(() =>
      (globalThis as typeof globalThis & { __SIGNAL_WS_CREATIONS__?: string[] }).__SIGNAL_WS_CREATIONS__?.length ?? 0
    )).toBe(socketCreationCount);
    const peerOnlyConnectionError = await pageA.evaluate(async (peerId) => {
      try {
        await window.__MYCELIUM_E2E__?.connectPeer(peerId);
        return '';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }, peerB);
    expect(peerOnlyConnectionError).toBe('Signalling is not connected');

    await chooseServerUseMode(pageA, 'server-assisted');
    await expect.poll(async () => (await state(pageA))?.signallingStatus, {
      timeout: 15_000
    }).toBe('connected');
    expect((await state(pageA))?.serverUseMode).toBe('server-assisted');
    expect(await pageA.evaluate(() =>
      (globalThis as typeof globalThis & { __SIGNAL_WS_CREATIONS__?: string[] }).__SIGNAL_WS_CREATIONS__?.length ?? 0
    )).toBe(socketCreationCount + 1);

    await pageB.evaluate(({ profile, peerId }) => window.__MYCELIUM_E2E__?.cacheIdentityProfile(profile, peerId), {
      profile: profileA,
      peerId: peerA
    });

    await pageA.evaluate((peerId) => window.__MYCELIUM_E2E__?.connectPeer(peerId), peerB);
    await expect.poll(async () => (await state(pageA))?.connectedPeers.includes(peerB) ?? false, {
      timeout: 45_000
    }).toBe(true);
    await expect.poll(async () => (await state(pageB))?.connectedPeers.includes(peerA) ?? false, {
      timeout: 45_000
    }).toBe(true);

    const signallingTargets = (await Promise.all(pages.map((page) => page.evaluate(() =>
      (globalThis as typeof globalThis & { __SIGNAL_WS_CREATIONS__?: string[] }).__SIGNAL_WS_CREATIONS__ ?? []
    )))).flat();
    expect(signallingTargets).toContain(signalUrl);
    expect(signallingTargets.every((target) => target === signalUrl)).toBe(true);

    for (const page of pages) {
      const rawSignals = await page.evaluate(() => {
        const values = (globalThis as typeof globalThis & { __SIGNAL_WS_MESSAGES__?: string[] }).__SIGNAL_WS_MESSAGES__ ?? [];
        return values.map((value) => {
          try { return JSON.parse(value); } catch { return null; }
        }).filter((value) => value?.type === 'encrypted-signal' || value?.type === 'offer' || value?.type === 'answer' || value?.type === 'ice-candidate');
      });
      expect(rawSignals.length).toBeGreaterThan(0);
      expect(rawSignals.every((message) => message.type === 'encrypted-signal')).toBe(true);
      expect(JSON.stringify(rawSignals)).not.toContain('v=0');
      expect(JSON.stringify(rawSignals)).not.toContain('candidate:');
    }

    const sentSignalTypes = await Promise.all(pages.map((page) => page.evaluate(() => {
      const values = (globalThis as typeof globalThis & { __SIGNAL_WS_MESSAGES__?: string[] }).__SIGNAL_WS_MESSAGES__ ?? [];
      return values.map((value) => {
        try { return JSON.parse(value); } catch { return null; }
      }).filter((value) => value?.type === 'encrypted-signal').map((value) => value.signalType);
    })));
    expect(new Set(sentSignalTypes.flat())).toEqual(new Set(['offer', 'answer', 'ice-candidate']));

    await testInfo.attach('browser-a-log', {
      body: (await state(pageA))?.logs.join('\n') ?? '',
      contentType: 'text/plain'
    });
    await testInfo.attach('browser-b-log', {
      body: (await state(pageB))?.logs.join('\n') ?? '',
      contentType: 'text/plain'
    });
    await expect.poll(async () => `${(await state(pageA))?.logs.join('\n')}\n${(await state(pageB))?.logs.join('\n')}`, {
      timeout: 15_000
    }).toMatch(/Received authenticated profile metadata revision \d+ from/);
    await testInfo.attach('browser-log', {
      body: `${(await state(pageA))?.logs.join('\n')}\n${(await state(pageB))?.logs.join('\n')}`,
      contentType: 'text/plain'
    });
    expect(signalOutput).not.toContain('v=0');
    expect(signalOutput).not.toContain('candidate:');
    const combinedLogs = `${(await state(pageA))?.logs.join('\n')}\n${(await state(pageB))?.logs.join('\n')}`;
    expect(combinedLogs).not.toContain('candidate:');

    const authenticatedProfileLogCount = (await state(pageB))?.logs
      .filter((entry) => entry.includes(`Received authenticated profile metadata revision `) && entry.endsWith(` from ${peerA}`))
      .length ?? 0;
    await chooseServerUseMode(pageA, 'peer-only');
    await expect.poll(async () => (await state(pageA))?.signallingStatus).toBe('disabled');
    await expect.poll(async () => (await state(pageA))?.connectedPeers.includes(peerB) ?? false).toBe(true);
    await pageA.evaluate((peerId) => window.__MYCELIUM_E2E__?.sendAuthenticatedProfile(peerId), peerB);
    await expect.poll(async () => (await state(pageB))?.logs
      .filter((entry) => entry.includes('Received authenticated profile metadata revision ') && entry.endsWith(` from ${peerA}`))
      .length ?? 0).toBeGreaterThan(authenticatedProfileLogCount);

    await pageA.reload();
    await pageA.waitForFunction((expectedPeerId) => {
      const current = window.__MYCELIUM_E2E__?.state();
      return current?.identityId === expectedPeerId
        && current.serverUseMode === 'peer-only'
        && current.signallingStatus === 'disabled';
    }, peerA);
    expect(await pageA.evaluate(() =>
      (globalThis as typeof globalThis & { __SIGNAL_WS_CREATIONS__?: string[] }).__SIGNAL_WS_CREATIONS__ ?? []
    )).toEqual([]);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    if (signalServer) await stopChild(signalServer);
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
