import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import dgram from 'node:dgram'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'
import WebSocket from 'ws'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const serverPython = process.env.MYCELIUM_SERVER_PYTHON
  ?? (existsSync(join(root, 'mycelium-server/.venv/bin/python')) ? join(root, 'mycelium-server/.venv/bin/python') : 'python3')
const serverScript = join(root, 'mycelium-server/server.py')
const vite = join(root, 'node_modules/.bin/vite')
const bundle = join(root, 'experiments/vps-mycelium-peer/peer.bundle.mjs')
const peerAdvertiseIp = '8.8.8.8'
const testNamespace = 'mycelium:libp2p-vps-e2e'
const node22 = process.env.MYCELIUM_PEER_NODE ?? join(process.env.HOME, '.nvm/versions/node/v22.23.4/bin/node')

let peerPid = null
let localPeerChild = null
let localPeerData = null
let peerUdpPort = null
let peerId = null
let peerFingerprint = null
let peerBinding = null
let peerObjectCount = 0
let discovery = null
let web = null
let browser = null
let page = null
let context = null
let discoverySocket = null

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

function waitLine(child, matcher, timeoutMs, label) {
  const existing = child.lines.find(matcher)
  if (existing !== undefined) return Promise.resolve(existing)
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(new Error(`${label} exited; output: ${child.lines.join('\n')}`))
  }
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}:\n${child.lines.join('\n')}`)), timeoutMs)
    const onLine = line => {
      if (!matcher(line)) return
      clearTimeout(timer)
      child.off('line', onLine)
      resolvePromise(line)
    }
    child.on('line', onLine)
    child.once('exit', code => {
      clearTimeout(timer)
      child.off('line', onLine)
      reject(new Error(`${label} exited with code ${code}:\n${child.lines.join('\n')}`))
    })
  })
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), new Promise(resolvePromise => setTimeout(resolvePromise, 5000))])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

function readRemoteLog() {
  return localPeerChild?.lines.join(String.fromCharCode(10)) ?? ''
}

async function waitRemoteLog(pattern, timeoutMs = 45_000) {
  if (!localPeerChild) throw new Error('Local Node peer is not running')
  const line = await waitLine(localPeerChild, value => pattern.test(value), timeoutMs, 'local Node peer log ' + pattern)
  return { value: line, output: localPeerChild.lines.join(String.fromCharCode(10)) }
}

async function startRemotePeer() {
  if (peerPid != null) throw new Error('Local peer is already tracked as running')
  if (!existsSync(node22)) throw new Error('Node 22 peer runtime not found at ' + node22)
  peerUdpPort = await freeUdpPort()
  const child = spawn(node22, [bundle], {
    cwd: root,
    env: {
      ...process.env,
      DATA_DIR: localPeerData,
      P2P_HOST: '127.0.0.1',
      P2P_UDP_PORT: String(peerUdpPort),
      P2P_ADVERTISE_IP: peerAdvertiseIp,
      MYCELIUM_NETWORK_NAMESPACE: testNamespace
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  localPeerChild = child
  attachLines(child, 'local-vps-peer')
  peerPid = String(child.pid)
  const ready = await waitLine(child, line => line.startsWith('READY_PEER_ID='), 30_000, 'local Node WebRTC Direct peer')
  peerId = ready.slice('READY_PEER_ID='.length).trim()
  await waitLine(child, line => line.startsWith('READY_BINDING_JSON='), 30_000, 'local peer signed binding')
  const readyCount = await waitLine(child, line => line.startsWith('READY_OBJECT_COUNT='), 30_000, 'local peer object-store count')
  peerObjectCount = Number(readyCount.slice('READY_OBJECT_COUNT='.length).trim())
  const output = child.lines.join(String.fromCharCode(10))
  peerFingerprint = output.match(/^READY_FINGERPRINT=(\S+)$/m)?.[1]
  const bindingJson = output.match(/^READY_BINDING_JSON=(\{.*\})$/m)?.[1]
  assert.ok(peerFingerprint, 'Local peer did not report its Mycelium fingerprint')
  assert.ok(bindingJson, 'Local peer did not report its signed transport binding')
  peerBinding = JSON.parse(bindingJson)
  assert.equal(peerBinding.binding.peer_id, peerId)
  assert.equal(peerBinding.binding.mycelium_fingerprint, peerFingerprint)
  assert.equal(peerBinding.binding.network_namespace, testNamespace)
  assert.ok(peerBinding.binding.address_leases[0].address.includes('/ip4/' + peerAdvertiseIp + '/udp/' + peerUdpPort + '/webrtc-direct/'))
  console.log('Local Node peer ready: ' + peerFingerprint + ' / ' + peerId)
  return { peerId, fingerprint: peerFingerprint, binding: peerBinding }
}

async function stopRemotePeer() {
  if (peerPid == null) return
  const child = localPeerChild
  localPeerChild = null
  peerPid = null
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM')
    await waitLine(child, line => line === 'STOPPED', 15_000, 'local Node peer shutdown')
    await Promise.race([once(child, 'exit'), new Promise(resolvePromise => setTimeout(resolvePromise, 3000))])
  }
}

async function freeUdpPort() {
  const socket = dgram.createSocket('udp4')
  await new Promise((resolveBind, reject) => {
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', resolveBind)
  })
  const port = socket.address().port
  await new Promise(resolveClose => socket.close(resolveClose))
  return port
}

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

async function startDiscovery(temp, signalPort) {
  const cert = join(temp, 'localhost-cert.pem')
  const key = join(temp, 'localhost-key.pem')
  const database = join(temp, 'discovery.sqlite3')
  const child = spawn(serverPython, [serverScript], {
    cwd: join(root, 'mycelium-server'),
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      MYCELIUM_LOG_LEVEL: 'INFO',
      SIGNAL_HOST: '127.0.0.1',
      SIGNAL_PORT: String(signalPort),
      TLS_CERT_PATH: cert,
      TLS_KEY_PATH: key,
      DISCOVERY_DB_PATH: database,
      TRANSPORT_BINDING_NAMESPACE: testNamespace
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  attachLines(child, 'discovery')
  await waitLine(child, line => line.includes('Secure server started on wss://'), 20_000, 'isolated discovery server')
  return child
}

async function openDiscoverySocket(url) {
  const socket = new WebSocket(url, { rejectUnauthorized: false })
  await new Promise((resolvePromise, reject) => {
    socket.once('open', resolvePromise)
    socket.once('error', reject)
  })
  const pending = new Map()
  socket.on('message', data => {
    let message
    try { message = JSON.parse(data.toString()) } catch { return }
    const request = typeof message.request_id === 'string' ? pending.get(message.request_id) : null
    if (!request) return
    pending.delete(message.request_id)
    clearTimeout(request.timer)
    request.resolve(message)
  })
  return {
    socket,
    request(message) {
      return new Promise((resolvePromise, reject) => {
        const requestId = randomUUID()
        const timer = setTimeout(() => {
          pending.delete(requestId)
          reject(new Error(`Discovery request timed out: ${message.type}`))
        }, 15_000)
        pending.set(requestId, { resolve: resolvePromise, reject, timer })
        socket.send(JSON.stringify({ ...message, request_id: requestId }))
      })
    }
  }
}

async function publishRemotePeer(binding) {
  discoverySocket.socket.send(JSON.stringify({ type: 'register', id: binding.binding.mycelium_fingerprint }))
  const response = await discoverySocket.request({
    type: 'TRANSPORT_BINDING_PUBLISH',
    namespace: testNamespace,
    record: binding
  })
  if (!response.ok || response.revision !== binding.binding.revision) {
    throw new Error(`Could not publish isolated VPS peer binding: ${JSON.stringify(response)}`)
  }
  console.log(`Published isolated VPS peer binding revision ${response.revision}`)
}

async function waitForApp(targetPage, label) {
  await targetPage.waitForFunction(() => typeof window.__MYCELIUM_E2E__?.state === 'function', null, { timeout: 30_000 })
  await targetPage.waitForFunction(() => {
    const state = window.__MYCELIUM_E2E__?.state()
    return Boolean(state?.identityId) && state.signallingStatus === 'connected'
  }, null, { timeout: 45_000 })
  const state = await targetPage.evaluate(() => window.__MYCELIUM_E2E__.state())
  console.log(`${label} app ready: ${state.identityId}`)
  return state.identityId
}

async function waitForPeerConnection(targetPage, fingerprint) {
  await targetPage.waitForFunction(peer => {
    const state = window.__MYCELIUM_E2E__.state()
    return state.contacts.some(contact => contact.peerId === peer)
      && state.connectedPeers.includes(peer)
      && state.logs.some(line => line.includes('Established libp2p application session'))
  }, fingerprint, { timeout: 90_000 })
}

async function getWebRtcDiagnostics(targetPage) {
  return targetPage.evaluate(async () => {
    const connections = window.__MYCELIUM_RTC_CONNECTIONS ?? []
    const results = []
    for (const connection of connections) {
      const stats = await connection.getStats().catch(() => null)
      if (!stats) continue
      const entries = [...stats.values()]
      for (const pair of entries.filter(value => value.type === 'candidate-pair'
        && value.state === 'succeeded' && (value.selected === true || value.nominated === true))) {
        const remote = stats.get(pair.remoteCandidateId)
        const local = stats.get(pair.localCandidateId)
        results.push({
          remoteAddress: remote?.address ?? remote?.ip ?? null,
          remotePort: remote?.port ?? null,
          remoteCandidateType: remote?.candidateType ?? null,
          localCandidateType: local?.candidateType ?? null,
          bytesSent: pair.bytesSent ?? null,
          bytesReceived: pair.bytesReceived ?? null,
          nominated: pair.nominated ?? false,
          selected: pair.selected ?? false
        })
      }
    }
    return results
  })
}

async function findStoredObject(targetPage, fingerprint, objectId) {
  await targetPage.evaluate(id => window.__MYCELIUM_E2E__.deleteObject(id), objectId)
  const result = await targetPage.evaluate(({ objectId, peerId }) =>
    window.__MYCELIUM_E2E__.findObject(objectId, peerId), { objectId, peerId: fingerprint })
  if (!result.found || result.objectId !== objectId) {
    throw new Error('Peer failed to return persisted object ' + objectId + ' through FIND: ' + JSON.stringify(result))
  }
  await waitRemoteLog(new RegExp('FIND_RESPONSE_SENT objectId=' + objectId + ' found=true'), 20_000)
}

async function sendAndFind(targetPage, fingerprint, content) {
  const objectId = await targetPage.evaluate(value => window.__MYCELIUM_E2E__.createLocalTestPost(value), content)
  await targetPage.evaluate(({ objectId, peerId }) => window.__MYCELIUM_E2E__.sendObject(objectId, peerId), {
    objectId,
    peerId: fingerprint
  })
  await waitRemoteLog(new RegExp(`OBJECT_STORED objectId=${objectId} `), 30_000)
  await targetPage.evaluate(id => window.__MYCELIUM_E2E__.deleteObject(id), objectId)
  const result = await targetPage.evaluate(({ objectId, peerId }) =>
    window.__MYCELIUM_E2E__.findObject(objectId, peerId), { objectId, peerId: fingerprint })
  if (!result.found || result.objectId !== objectId) {
    throw new Error(`VPS peer failed to return object ${objectId} through FIND: ${JSON.stringify(result)}`)
  }
  await targetPage.waitForFunction(async value => (
    await window.__MYCELIUM_E2E__.objectIdForPost(value)
  ) !== null, content, { timeout: 20_000 })
  await waitRemoteLog(new RegExp(`FIND_RESPONSE_SENT objectId=${objectId} found=true`), 20_000)
  return objectId
}

const temp = await mkdtemp(join(tmpdir(), 'mycelium-app-libp2p-local-peer-'))
localPeerData = join(temp, 'peer-data')
const cert = join(temp, 'localhost-cert.pem')
const key = join(temp, 'localhost-key.pem')
const signalPort = await freePort()
const webPort = await freePort()
const discoveryUrl = `wss://localhost:${signalPort}`
const headed = process.argv.includes('--headed')
let browserPeerId = null
let browserTransportPeerId = null

try {
  if (!existsSync(bundle)) throw new Error('VPS peer bundle is missing; run node experiments/vps-mycelium-peer/build.mjs first')
  if (!existsSync(node22)) throw new Error('Node 22 peer runtime not found at ' + node22)
  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' })

  discovery = await startDiscovery(temp, signalPort)
  discoverySocket = await openDiscoverySocket(discoveryUrl)
  await startRemotePeer()
  await publishRemotePeer(peerBinding)

  web = spawn(vite, ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      VITE_SIGNAL_SERVER_URL: discoveryUrl,
      VITE_LIBP2P_RELAY_MULTIADDR: '',
      VITE_LIBP2P_NETWORK_NAMESPACE: testNamespace,
      VITE_LIBP2P_RUNTIME_ENABLED: 'true',
      VITE_E2E_TEST_API: 'true'
    },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  attachLines(web, 'vite')
  await waitLine(web, line => line.includes(`http://127.0.0.1:${webPort}/`), 20_000, 'Vite dev server')

  browser = await chromium.launch({ headless: !headed, args: ['--no-sandbox', '--ignore-certificate-errors'] })
  context = await browser.newContext({ ignoreHTTPSErrors: true })
  page = await context.newPage()
  await page.addInitScript(() => {
    const Native = window.RTCPeerConnection
    window.__MYCELIUM_RTC_CONNECTIONS = []
    if (Native) {
      window.RTCPeerConnection = new Proxy(Native, {
        construct(target, args, newTarget) {
          const connection = Reflect.construct(target, args, newTarget)
          window.__MYCELIUM_RTC_CONNECTIONS.push(connection)
          return connection
        }
      })
    }
  })
  page.on('console', message => { if (message.type() === 'error') console.error('[browser console]', message.text()) })
  page.on('pageerror', error => console.error('[browser page]', error.message))
  await page.goto(`http://127.0.0.1:${webPort}/`, { waitUntil: 'domcontentloaded' })
  browserPeerId = await waitForApp(page, 'browser')

  await waitForPeerConnection(page, peerFingerprint)
  let state = await page.evaluate(() => window.__MYCELIUM_E2E__.state())
  const directOnly = state.logs.some(line => line.includes('direct-dial-only mode'))
  const runtimeStarts = state.logs.filter(line => line.includes('Starting additive browser libp2p transport runtime')).length
  const legacyFallback = state.logs.some(line => line.includes('falling back to WebRTC'))
  if (!directOnly || runtimeStarts !== 1 || legacyFallback) {
    throw new Error(`Unexpected direct-only app state: ${JSON.stringify({ directOnly, runtimeStarts, legacyFallback })}`)
  }
  browserTransportPeerId = state.logs.map(line => line.match(/Browser libp2p node (\S+) is running in direct-dial-only mode/)?.[1])
    .find(Boolean) ?? null
  if (!browserTransportPeerId) throw new Error('Could not read the browser transport Peer ID from app diagnostics')

  const remoteProfile = await waitRemoteLog(new RegExp(`PEER_PROFILE_AUTHENTICATED fingerprint=${browserPeerId}`), 30_000)
  const sessionOpen = await waitRemoteLog(/^SESSION_OPEN peer=.*address=/m, 30_000)
  const diagnostics = await getWebRtcDiagnostics(page)
  const directCandidatePair = diagnostics.find(pair => pair.remoteAddress === '127.0.0.1' && pair.remoteCandidateType !== 'relay')
  if (!directCandidatePair) {
    throw new Error(`Could not verify a selected non-relay ICE candidate pair to the VPS address. Stats: ${JSON.stringify(diagnostics)}`)
  }

  const firstObjectId = await sendAndFind(page, peerFingerprint, 'real internet libp2p VPS object round trip')
  await page.reload({ waitUntil: 'domcontentloaded' })
  const reloadedPeerId = await waitForApp(page, 'browser-reloaded')
  assert.equal(reloadedPeerId, browserPeerId, 'Browser Mycelium identity changed after reload')
  await waitForPeerConnection(page, peerFingerprint)
  const afterReload = await page.evaluate(() => window.__MYCELIUM_E2E__.state())
  const afterReloadTransportPeerId = afterReload.logs
    .map(line => line.match(/Browser libp2p node (\S+) is running in direct-dial-only mode/)?.[1])
    .find(Boolean) ?? null
  assert.equal(afterReloadTransportPeerId, browserTransportPeerId, 'Browser transport Peer ID changed after reload')
  const secondObjectId = await sendAndFind(page, peerFingerprint, 'real internet libp2p VPS post-reload round trip')

  await stopRemotePeer()
  await page.waitForFunction(peer => !window.__MYCELIUM_E2E__.state().connectedPeers.includes(peer), peerFingerprint, { timeout: 30_000 })
  await startRemotePeer()
  assert.equal(peerFingerprint, peerBinding.binding.mycelium_fingerprint)
  assert.equal(peerId, peerBinding.binding.peer_id)
  await publishRemotePeer(peerBinding)
  await page.reload({ waitUntil: 'domcontentloaded' })
  const afterVpsRestartPeerId = await waitForApp(page, 'browser-after-vps-restart')
  assert.equal(afterVpsRestartPeerId, browserPeerId, 'Browser identity changed after VPS restart')
  await waitForPeerConnection(page, peerFingerprint)
  assert.ok(peerObjectCount >= 2, 'Peer did not reload its previously stored objects after restart')
  await findStoredObject(page, peerFingerprint, firstObjectId)
  const thirdObjectId = await sendAndFind(page, peerFingerprint, 'real internet libp2p VPS restart recovery round trip')

  state = await page.evaluate(() => window.__MYCELIUM_E2E__.state())
  const finalLegacyFallback = state.logs.some(line => line.includes('falling back to WebRTC'))
  if (finalLegacyFallback) throw new Error('The browser fell back to legacy WebRTC during the VPS direct-connection test')

  console.log('APP_LIBP2P_LOCAL_NODE_DIRECT_PASS ' + JSON.stringify({
    browserMyceliumFingerprint: browserPeerId,
    browserTransportPeerId,
    testPeerMyceliumFingerprint: peerFingerprint,
    testPeerTransportPeerId: peerId,
    testPeerAddress: peerBinding.binding.address_leases[0].address,
    testPeerBindingRevision: peerBinding.binding.revision,
    persistedObjectCount: peerObjectCount,
    directIceCandidatePair: directCandidatePair,
    testPeerProfileAuthenticated: true,
    testPeerSessionOpened: true,
    objectIds: [firstObjectId, secondObjectId, thirdObjectId],
    browserReloadRecovery: true,
    peerRestartRecovery: true,
    persistedObjectsAfterRestart: true,
    legacyFallback: false,
    relayConfigured: false,
    localLoopbackRewrite: true,
    productionServicesUsed: false
  }))

  if (headed) {
    console.log('The browser app is open. Press Enter here to stop the isolated test.')
    process.stdin.resume()
    await once(process.stdin, 'data')
  }
} catch (error) {
  if (page) {
    const state = await page.evaluate(() => window.__MYCELIUM_E2E__?.state?.()).catch(() => null)
    if (state?.logs) console.error(`Browser final logs:\n${state.logs.slice(-150).join('\n')}`)
  }
  console.error(`Local Node peer log:\n${readRemoteLog()}`)
  throw error
} finally {
  await stopRemotePeer().catch(error => console.error('VPS peer cleanup failed:', error.message))
  discoverySocket?.socket.close()
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  await stop(web)
  await stop(discovery)
  await rm(temp, { recursive: true, force: true })
}
