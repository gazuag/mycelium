import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const serverPython = process.env.MYCELIUM_SERVER_PYTHON
  ?? (existsSync(join(root, 'mycelium-server/.venv/bin/python')) ? join(root, 'mycelium-server/.venv/bin/python') : 'python3')
const peerPython = process.env.MYCELIUM_PEER_PYTHON
  ?? [join(root, 'mycelium-peer/.venv/bin/python'), join(root, 'browser-python-webrtc-direct-poc/.venv/bin/python')].find(existsSync)
  ?? 'python3'
const serverScript = join(root, 'experiments/mixed-browser-python-multihop/discovery-server.py')
const peerScript = join(root, 'experiments/mixed-browser-python-multihop/python-peer.py')
const vite = join(root, 'node_modules/.bin/vite')
const relayScript = join(root, 'services/libp2p-relay/server.mjs')
const namespacePath = join(root, 'mycelium-peer')

async function freePort() {
  const server = createServer()
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const port = server.address().port
  await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()))
  return port
}

function attachLines(child, label) {
  child.lines = []
  const pending = new Map()
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue
    pending.set(stream, '')
    stream.setEncoding('utf8')
    stream.on('data', chunk => {
      const lines = (pending.get(stream) + chunk).split(/\r?\n/)
      pending.set(stream, lines.pop() ?? '')
      for (const line of lines) {
        child.lines.push(line)
        child.emit('line', line)
        if (line.trim()) console.log(`[${label}] ${line}`)
      }
    })
  }
}

function waitLine(child, matcher, timeoutMs, label, afterIndex = 0) {
  const existing = child.lines.find((line, index) => index >= afterIndex && matcher(line))
  if (existing !== undefined) return Promise.resolve(existing)
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(new Error(`${label} exited; output: ${child.lines.join('\n')}`))
  }
  return new Promise((resolvePromise, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      child.off('line', onLine)
      child.off('exit', onExit)
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`Timed out waiting for ${label}; output: ${child.lines.join('\n')}`))
    }, timeoutMs)
    const onLine = line => {
      if (!matcher(line)) return
      cleanup()
      resolvePromise(line)
    }
    const onExit = code => {
      cleanup()
      reject(new Error(`${label} exited with code ${code}; output: ${child.lines.join('\n')}`))
    }
    child.on('line', onLine)
    child.on('exit', onExit)
  })
}

async function command(child, value, matcher, label, timeoutMs = 20_000) {
  const startIndex = child.lines.length
  child.stdin.write(value + '\n')
  const line = await waitLine(child, matcher, timeoutMs, label, startIndex)
  return JSON.parse(line.slice(line.indexOf(' ') + 1))
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), new Promise(resolvePromise => setTimeout(resolvePromise, 5000))])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

const headed = process.argv.includes('--headed')
const temp = await mkdtemp(join(tmpdir(), 'mycelium-mixed-libp2p-'))
const cert = join(temp, 'localhost-cert.pem')
const key = join(temp, 'localhost-key.pem')
const database = join(temp, 'discovery.sqlite3')
const signalPort = await freePort()
const relayPort = await freePort()
const webPort = await freePort()
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' })

let discovery, relay, web, browser, peerAProcess, peerBProcess, context
try {
  const serverEnv = { ...process.env, PYTHONUNBUFFERED: '1', MYCELIUM_LOG_LEVEL: 'INFO',
    SIGNAL_HOST: '127.0.0.1', SIGNAL_PORT: String(signalPort),
    TLS_CERT_PATH: cert, TLS_KEY_PATH: key, DISCOVERY_DB_PATH: database,
    TRANSPORT_BINDING_NAMESPACE: 'mycelium:mainnet' }
  discovery = spawn(serverPython, [serverScript], {
    cwd: join(root, 'mycelium-server'), env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  attachLines(discovery, 'discovery')
  await waitLine(discovery, line => line.includes('Secure server started on wss://'), 20_000, 'isolated discovery server')
  const discoveryUrl = `wss://localhost:${signalPort}`

  relay = spawn(process.execPath, [relayScript], {
    cwd: join(root, 'services/libp2p-relay'),
    env: { ...process.env, RELAY_BIND_HOST: '127.0.0.1', RELAY_PORT: String(relayPort),
      RELAY_PUBLIC_HOST: 'localhost', RELAY_TLS_CERT: cert, RELAY_TLS_KEY: key,
      RELAY_IDENTITY_KEY_PATH: join(temp, 'relay-identity.key') },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  attachLines(relay, 'relay')
  const relayLine = await waitLine(relay, line => line.startsWith('RELAY_DIAL_MULTIADDR='), 30_000, 'local WSS Circuit Relay v2')
  const relayMultiaddr = relayLine.slice('RELAY_DIAL_MULTIADDR='.length).trim()

  const peerEnv = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONPATH: `${namespacePath}:${process.env.PYTHONPATH ?? ''}` }
  const peerArgs = [peerScript, discoveryUrl]
  peerAProcess = spawn(peerPython, [...peerArgs, join(temp, 'peer-a')], { cwd: root, env: peerEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  attachLines(peerAProcess, 'python-a')
  peerBProcess = spawn(peerPython, [...peerArgs, join(temp, 'peer-b')], { cwd: root, env: peerEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  attachLines(peerBProcess, 'python-b')
  const [readyALine, readyBLine] = await Promise.all([
    waitLine(peerAProcess, line => line.startsWith('READY '), 40_000, 'Python peer A binding publication'),
    waitLine(peerBProcess, line => line.startsWith('READY '), 40_000, 'Python peer B binding publication')
  ])
  const peerA = JSON.parse(readyALine.slice('READY '.length))
  const peerB = JSON.parse(readyBLine.slice('READY '.length))
  if (peerA.fingerprint === peerB.fingerprint || peerA.peerId === peerB.peerId) throw new Error('Python peers unexpectedly share identities')

  web = spawn(vite, ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: root,
    env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      VITE_SIGNAL_SERVER_URL: discoveryUrl,
      VITE_LIBP2P_RELAY_MULTIADDR: relayMultiaddr,
      VITE_LIBP2P_RUNTIME_ENABLED: 'true', VITE_E2E_TEST_API: 'true' },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  attachLines(web, 'vite')
  await waitLine(web, line => line.includes(`http://127.0.0.1:${webPort}/`), 20_000, 'Vite dev server')

  browser = await chromium.launch({ headless: !headed, args: ['--no-sandbox', '--ignore-certificate-errors'] })
  context = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await context.newPage()
  page.on('console', message => { if (message.type() === 'error') console.error('[app console]', message.text()) })
  page.on('pageerror', error => console.error('[app page]', error.message))
  await page.goto(`http://127.0.0.1:${webPort}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => typeof window.__MYCELIUM_E2E__?.state === 'function', null, { timeout: 30_000 })
  await page.waitForFunction(() => {
    const state = window.__MYCELIUM_E2E__?.state()
    return Boolean(state?.identityId) && state.signallingStatus === 'connected'
  }, null, { timeout: 45_000 })
  await page.waitForFunction(() => window.__MYCELIUM_E2E__.state().logs.some(line => line.includes('binding published')), null, { timeout: 60_000 })
  const browserFingerprint = await page.evaluate(() => window.__MYCELIUM_E2E__.state().identityId)

  const mappedBrowser = await command(peerAProcess, `LOOKUP ${browserFingerprint}`,
    line => line.startsWith('MAPPED ') && line.includes(browserFingerprint), 'Python A browser-binding lookup')
  if (mappedBrowser.dialableAddressCount !== 0) throw new Error('Python peer should not have a dialable browser WebRTC Direct address')

  await Promise.all([
    command(peerAProcess, `LOOKUP ${peerB.fingerprint}`,
      line => line.startsWith('MAPPED ') && line.includes(peerB.fingerprint), 'Python A lookup of Python B'),
    command(peerBProcess, `LOOKUP ${peerA.fingerprint}`,
      line => line.startsWith('MAPPED ') && line.includes(peerA.fingerprint), 'Python B lookup of Python A')
  ])
  const dialResult = await command(peerAProcess,
    `DIAL ${peerB.fingerprint} ${peerB.peerId} ${peerB.address}`,
    line => line.startsWith('DIAL_OK ') && line.includes(peerB.fingerprint), 'Python A-to-B direct session', 40_000)
  await Promise.all([
    waitLine(peerAProcess, line => line.startsWith('AUTHENTICATED ') && line.includes(peerB.fingerprint), 20_000, 'Python A authentication of Python B'),
    waitLine(peerBProcess, line => line.startsWith('AUTHENTICATED ') && line.includes(peerA.fingerprint), 20_000, 'Python B authentication of Python A')
  ])

  await page.evaluate(peerId => window.__MYCELIUM_E2E__.followPeer(peerId, true), peerA.fingerprint)
  await page.waitForFunction(peerId => {
    const state = window.__MYCELIUM_E2E__.state()
    return state.connectedPeers.includes(peerId)
      && state.logs.some(line => line.includes('Established libp2p application session')
        || line.includes('Accepted verified libp2p transport session'))
  }, peerA.fingerprint, { timeout: 90_000 })
  await waitLine(peerAProcess, line => line.startsWith('AUTHENTICATED ') && line.includes(browserFingerprint), 30_000, 'Python A authentication of browser')

  const content = 'mixed browser-python multi-hop FIND smoke test'
  const objectId = await page.evaluate(value => window.__MYCELIUM_E2E__.createLocalTestPost(value), content)
  await page.evaluate(({ id, peerId }) => window.__MYCELIUM_E2E__.sendObject(id, peerId), { id: objectId, peerId: peerA.fingerprint })
  await waitLine(peerAProcess, line => line.startsWith('OBJECT_RECEIVED ') && line.includes(objectId), 20_000, 'Python A object receipt')
  await waitLine(peerBProcess, line => line.startsWith('OBJECT_RECEIVED ') && line.includes(objectId), 20_000, 'Python B replicated object receipt')

  const [stateAStored, stateBStored] = await Promise.all([
    command(peerAProcess, `STATE ${objectId}`, line => line.startsWith('STATE ') && line.includes(objectId), 'Python A object state'),
    command(peerBProcess, `STATE ${objectId}`, line => line.startsWith('STATE ') && line.includes(objectId), 'Python B object state')
  ])
  if (!stateAStored.hasObject || !stateBStored.hasObject) throw new Error('The signed post was not replicated from the browser through Python A to Python B')

  await page.evaluate(id => window.__MYCELIUM_E2E__.deleteObject(id), objectId)
  const removed = await command(peerAProcess, `REMOVE ${objectId}`,
    line => line.startsWith('REMOVED ') && line.includes(objectId), 'Remove A local copy')
  if (!removed.removed) throw new Error('Could not remove the Python A copy to force a multi-hop FIND')
  const [stateAAbsent, stateBPresent] = await Promise.all([
    command(peerAProcess, `STATE ${objectId}`, line => line.startsWith('STATE ') && line.includes(objectId), 'Python A absent-state check'),
    command(peerBProcess, `STATE ${objectId}`, line => line.startsWith('STATE ') && line.includes(objectId), 'Python B present-state check')
  ])
  if (stateAAbsent.hasObject || !stateBPresent.hasObject) throw new Error('The FIND test did not leave the object exclusively on Python B')

  const findPromise = page.evaluate(({ id, peerId }) => window.__MYCELIUM_E2E__.findObject(id, peerId), { id: objectId, peerId: peerA.fingerprint })
  const findReceivedA = await waitLine(peerAProcess, line => line.startsWith('FIND_RECEIVED ') && line.includes(objectId), 20_000, 'Browser FIND received by Python A')
  const findA = JSON.parse(findReceivedA.slice('FIND_RECEIVED '.length))
  const findReceivedB = await waitLine(peerBProcess, line => line.startsWith('FIND_RECEIVED ') && line.includes(objectId), 20_000, 'Forwarded FIND received by Python B')
  const findB = JSON.parse(findReceivedB.slice('FIND_RECEIVED '.length))
  if (findA.requestId !== findB.requestId) throw new Error('Python B did not receive the same forwarded FIND request')
  const findResponseLine = await waitLine(peerAProcess,
    line => line.startsWith('FIND_RESPONSE_RECEIVED ') && line.includes(findA.requestId) && line.includes(objectId),
    20_000, 'Python A aggregated Python B FIND response')
  const findResponse = JSON.parse(findResponseLine.slice('FIND_RESPONSE_RECEIVED '.length))
  if (findResponse.from !== peerB.fingerprint || !findResponse.objectIds.includes(objectId)) {
    throw new Error('Python A did not receive the requested object from Python B')
  }
  const findResult = await findPromise
  if (!findResult.found || findResult.objectId !== objectId) throw new Error('The browser did not retrieve the post through Python A -> Python B')

  const [stateAAfterFind, stateBAfterFind, appState] = await Promise.all([
    command(peerAProcess, `STATE ${objectId}`, line => line.startsWith('STATE ') && line.includes(objectId), 'Python A post-FIND state'),
    command(peerBProcess, `STATE ${objectId}`, line => line.startsWith('STATE ') && line.includes(objectId), 'Python B post-FIND state'),
    page.evaluate(() => window.__MYCELIUM_E2E__.state())
  ])
  const browserConnectedOnlyToA = appState.connectedPeers.length === 1
    && appState.connectedPeers.includes(peerA.fingerprint);
  const pythonATopologyValid = stateAAfterFind.connectedPeers.includes(browserFingerprint)
    && stateAAfterFind.connectedPeers.includes(peerB.fingerprint);
  const pythonBTopologyValid = stateBAfterFind.connectedPeers.length === 1
    && stateBAfterFind.connectedPeers.includes(peerA.fingerprint);
  if (!stateAAfterFind.hasObject || !stateBAfterFind.hasObject || !browserConnectedOnlyToA
    || !pythonATopologyValid || !pythonBTopologyValid) {
    throw new Error('Post-FIND object state or intended browser -> Python A -> Python B topology was not retained')
  }

  console.log('MIXED_BROWSER_PYTHON_MULTIHOP_PASS ' + JSON.stringify({
    browserFingerprint,
    pythonA: peerA.fingerprint,
    pythonB: peerB.fingerprint,
    browserConnectedPeers: appState.connectedPeers,
    browserConnectedOnlyToPythonA: browserConnectedOnlyToA,
    pythonADialedPythonB: Boolean(dialResult.fingerprint === peerB.fingerprint),
    pythonCannotDialBrowser: mappedBrowser.dialableAddressCount === 0,
    replicatedObjectId: objectId,
    objectStoredOnPythonAAndB: stateAStored.hasObject && stateBStored.hasObject,
    objectRemovedFromAForFind: removed.removed && !stateAAbsent.hasObject,
    findForwardedThroughPythonB: findA.requestId === findB.requestId
      && findResponse.from === peerB.fingerprint && findResponse.objectIds.includes(objectId),
    browserRetrievedObject: findResult.found,
    isolatedServicesOnly: true,
    productionServicesUsed: false
  }))

  if (headed) {
    console.log('The live Mycelium app and both Python peers are running. Inspect the browser app; press Enter here to shut down the isolated network.')
    process.stdin.resume()
    await once(process.stdin, 'data')
  }
} catch (error) {
  if (context) {
    for (const page of context.pages()) {
      const state = await page.evaluate(() => window.__MYCELIUM_E2E__?.state?.()).catch(() => null)
      if (state?.logs) console.error(`App logs:\n${state.logs.slice(-120).join('\n')}`)
    }
  }
  for (const [label, child] of [['Python A', peerAProcess], ['Python B', peerBProcess]]) {
    if (child?.lines) console.error(`${label} recent output:\n${child.lines.slice(-80).join('\n')}`)
  }
  throw error
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  for (const child of [peerAProcess, peerBProcess]) {
    if (child?.stdin?.writable) child.stdin.write('STOP\n')
    await stop(child)
  }
  await stop(web)
  await stop(relay)
  await stop(discovery)
  await rm(temp, { recursive: true, force: true })
}
