import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createServer as createHttpsServer } from 'node:https'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const localServerPython = join(root, 'mycelium-server/.venv/bin/python')
const serverPython = process.env.MYCELIUM_SERVER_PYTHON ?? (existsSync(localServerPython) ? localServerPython : 'python3')
const serverScript = join(root, 'mycelium-server/server.py')
const vite = join(root, 'node_modules/.bin/vite')
const relayScript = join(root, 'services/libp2p-relay/server.mjs')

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

function waitLine(child, matcher, timeoutMs, label) {
  const existing = child.lines.find(matcher)
  if (existing !== undefined) return Promise.resolve(existing)
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(new Error(`${label} exited; output: ${child.lines.join('\n')}`))
  }
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.off('line', onLine)
      reject(new Error(`Timed out waiting for ${label}; output: ${child.lines.join('\n')}`))
    }, timeoutMs)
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
      reject(new Error(`${label} exited with code ${code}; output: ${child.lines.join('\n')}`))
    })
  })
}

async function startBootstrapSource() {
  let records = []
  const server = createHttpsServer({
    key: readFileSync(key),
    cert: readFileSync(cert)
  }, (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*')
    response.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    response.setHeader('Cache-Control', 'no-store')
    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      response.end()
      return
    }
    if (request.method !== 'GET' || request.url !== '/bindings.json') {
      response.writeHead(404)
      response.end()
      return
    }
    response.setHeader('Content-Type', 'application/json')
    response.writeHead(200)
    response.end(JSON.stringify({
      type: 'MYCELIUM_TRANSPORT_BINDING_LIST',
      schema_version: 1,
      network_namespace: 'mycelium:mainnet',
      records
    }))
  })
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  return {
    url: `https://127.0.0.1:${address.port}/bindings.json`,
    setRecords(nextRecords) { records = [...nextRecords] },
    close: () => new Promise(resolveClose => server.close(resolveClose))
  }
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), new Promise(resolvePromise => setTimeout(resolvePromise, 5000))])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

async function waitForApp(page, label) {
  await page.waitForFunction(() => typeof window.__MYCELIUM_E2E__?.state === 'function', null, { timeout: 30_000 })
  await page.waitForFunction(() => {
    const state = window.__MYCELIUM_E2E__?.state()
    return Boolean(state?.identityId) && state.signallingStatus === 'connected'
  }, null, { timeout: 45_000 })
  const state = await page.evaluate(() => window.__MYCELIUM_E2E__.state())
  console.log(`${label} app ready: ${state.identityId}`)
  return state.identityId
}

async function waitForAppOffline(page, label) {
  await page.waitForFunction(() => typeof window.__MYCELIUM_E2E__?.state === 'function', null, { timeout: 30_000 })
  await page.waitForFunction(() => Boolean(window.__MYCELIUM_E2E__?.state()?.identityId), null, { timeout: 30_000 })
  const state = await page.evaluate(() => window.__MYCELIUM_E2E__.state())
  console.log(label + ' app ready without signalling: ' + state.identityId)
  return state.identityId
}

async function collectIceCandidatePairs(page) {
  return page.evaluate(async () => {
    const peerConnections = window.__MYCELIUM_TEST_PEER_CONNECTIONS__ ?? []
    return Promise.all(peerConnections.map(async (peerConnection, index) => {
      try {
        const report = await peerConnection.getStats()
        const reports = [...report.values()]
        const pairs = reports.filter(item => item.type === 'candidate-pair'
          && item.state === 'succeeded'
          && (item.selected === true || item.nominated === true))
        return {
          index,
          connectionState: peerConnection.connectionState,
          iceConnectionState: peerConnection.iceConnectionState,
          pairs: pairs.map(pair => ({
            localCandidateType: report.get(pair.localCandidateId)?.candidateType ?? null,
            remoteCandidateType: report.get(pair.remoteCandidateId)?.candidateType ?? null,
            selected: pair.selected === true,
            nominated: pair.nominated === true,
            bytesSent: pair.bytesSent ?? 0,
            bytesReceived: pair.bytesReceived ?? 0
          }))
        }
      } catch (error) {
        return { index, error: error instanceof Error ? error.message : String(error) }
      }
    }))
  })
}

async function waitForObjectSupplyObservation(page, objectId, supplierPeerId) {
  await page.waitForFunction(async ({ objectId, supplierPeerId }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('mycelium_p2p')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    if (!db.objectStoreNames.contains('object_supply_observations')) {
      db.close()
      return false
    }
    const records = await new Promise((resolve, reject) => {
      const request = db.transaction('object_supply_observations', 'readonly')
        .objectStore('object_supply_observations').getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    db.close()
    return records.some(record => record.object_id === objectId
      && record.supplier_peer_id === supplierPeerId
      && record.validated === true
      && record.object_author_verified === true)
  }, { objectId, supplierPeerId }, { timeout: 15_000 })
  return page.evaluate(async ({ objectId, supplierPeerId }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('mycelium_p2p')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const records = await new Promise((resolve, reject) => {
      const request = db.transaction('object_supply_observations', 'readonly')
        .objectStore('object_supply_observations').getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    db.close()
    return records.find(record => record.object_id === objectId
      && record.supplier_peer_id === supplierPeerId) ?? null
  }, { objectId, supplierPeerId })
}

const headed = process.argv.includes('--headed')
const reservationRetryTest = process.argv.includes('--reservation-retry-test')
const reloadCyclesArg = process.argv.find(argument => argument.startsWith('--reload-cycles='))
const reloadCycles = reloadCyclesArg ? Number(reloadCyclesArg.split('=')[1]) : 1
const reloadDelayArg = process.argv.find(argument => argument.startsWith('--reload-delay-ms='))
const reloadDelayMs = reloadDelayArg ? Number(reloadDelayArg.split('=')[1]) : 0
const soakDurationArg = process.argv.find(argument => argument.startsWith('--soak-duration-ms='))
const soakDurationMs = soakDurationArg ? Number(soakDurationArg.split('=')[1]) : 0
const soakIntervalArg = process.argv.find(argument => argument.startsWith('--soak-interval-ms='))
const soakIntervalMs = soakIntervalArg ? Number(soakIntervalArg.split('=')[1]) : 10_000
const discoveryOutageArg = process.argv.find(argument => argument.startsWith('--discovery-outage-duration-ms='))
const discoveryOutageDurationMs = discoveryOutageArg ? Number(discoveryOutageArg.split('=')[1]) : 0
const relayOutageArg = process.argv.find(argument => argument.startsWith('--relay-outage-duration-ms='))
const relayOutageDurationMs = relayOutageArg ? Number(relayOutageArg.split('=')[1]) : 0
const helperOutageArg = process.argv.find(argument => argument.startsWith('--helper-outage-duration-ms='))
const helperOutageDurationMs = helperOutageArg ? Number(helperOutageArg.split('=')[1]) : 0
const discoveryStartDelayArg = process.argv.find(argument => argument.startsWith('--discovery-start-delay-ms='))
const discoveryStartDelayMs = discoveryStartDelayArg ? Number(discoveryStartDelayArg.split('=')[1]) : 0
const freezeDurationArg = process.argv.find(argument => argument.startsWith('--freeze-duration-ms='))
const freezeDurationMs = freezeDurationArg ? Number(freezeDurationArg.split('=')[1]) : 0
const freezePeerArg = process.argv.find(argument => argument.startsWith('--freeze-peer='))
const freezePeer = freezePeerArg ? freezePeerArg.split('=')[1] : 'browser-a'
const threePeer = process.argv.includes('--three-peer')
if (!Number.isInteger(reloadCycles) || reloadCycles < 1 || reloadCycles > 20) {
  throw new Error('--reload-cycles must be an integer between 1 and 20')
}
if (!Number.isInteger(reloadDelayMs) || reloadDelayMs < 0 || reloadDelayMs > 60_000) {
  throw new Error('--reload-delay-ms must be an integer between 0 and 60000')
}
if (!Number.isInteger(soakDurationMs) || soakDurationMs < 0 || soakDurationMs > 3_600_000) {
  throw new Error('--soak-duration-ms must be an integer between 0 and 3600000')
}
if (!Number.isInteger(soakIntervalMs) || soakIntervalMs < 1_000 || soakIntervalMs > 60_000) {
  throw new Error('--soak-interval-ms must be an integer between 1000 and 60000')
}
if (!Number.isInteger(discoveryOutageDurationMs) || discoveryOutageDurationMs < 0 || discoveryOutageDurationMs > 3_600_000) {
  throw new Error('--discovery-outage-duration-ms must be an integer between 0 and 3600000')
}
if (!Number.isInteger(relayOutageDurationMs) || relayOutageDurationMs < 0 || relayOutageDurationMs > 3_600_000) {
  throw new Error('--relay-outage-duration-ms must be an integer between 0 and 3600000')
}
if (!Number.isInteger(helperOutageDurationMs) || helperOutageDurationMs < 0 || helperOutageDurationMs > 3_600_000) {
  throw new Error('--helper-outage-duration-ms must be an integer between 0 and 3600000')
}
if ([discoveryOutageDurationMs, relayOutageDurationMs, helperOutageDurationMs].filter(value => value > 0).length > 1) {
  throw new Error('Choose only one discovery, relay, or combined helper outage per run')
}
if (!Number.isInteger(discoveryStartDelayMs) || discoveryStartDelayMs < 0 || discoveryStartDelayMs > 60_000) {
  throw new Error('--discovery-start-delay-ms must be an integer between 0 and 60000')
}
if (!Number.isInteger(freezeDurationMs) || freezeDurationMs < 0 || freezeDurationMs > 120_000) {
  throw new Error('--freeze-duration-ms must be an integer between 0 and 120000')
}
if (freezePeer !== 'browser-a' && freezePeer !== 'browser-b') {
  throw new Error('--freeze-peer must be browser-a or browser-b')
}
const temp = await mkdtemp(join(tmpdir(), 'mycelium-app-libp2p-'))
const cert = join(temp, 'localhost-cert.pem')
const key = join(temp, 'localhost-key.pem')
const database = join(temp, 'discovery.sqlite3')
const signalPort = await freePort()
const relayPort = await freePort()
const webPort = await freePort()
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' })

let discovery, relay, web, browser, bootstrapSource
const contexts = []
try {
  const startDiscovery = async () => {
    const child = spawn(serverPython, [serverScript], {
      cwd: join(root, 'mycelium-server'),
      env: { ...process.env, PYTHONUNBUFFERED: '1', MYCELIUM_LOG_LEVEL: 'INFO',
        SIGNAL_HOST: '127.0.0.1', SIGNAL_PORT: String(signalPort),
        TLS_CERT_PATH: cert, TLS_KEY_PATH: key, DISCOVERY_DB_PATH: database,
        TRANSPORT_BINDING_NAMESPACE: 'mycelium:mainnet' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    attachLines(child, 'discovery')
    await waitLine(child, line => line.includes('Secure server started on wss://'), 20_000, 'isolated discovery server')
    return child
  }
  const startRelay = async () => {
    const child = spawn(process.execPath, [relayScript], {
      cwd: join(root, 'services/libp2p-relay'),
      env: { ...process.env, RELAY_BIND_HOST: '127.0.0.1', RELAY_PORT: String(relayPort),
        RELAY_PUBLIC_HOST: 'localhost', RELAY_TLS_CERT: cert, RELAY_TLS_KEY: key,
        RELAY_IDENTITY_KEY_PATH: join(temp, 'relay-identity.key'),
        RELAY_MAX_RESERVATIONS: reservationRetryTest ? '1' : '25',
        RELAY_RESERVATION_TTL_MS: reservationRetryTest ? '10000' : String(30 * 60 * 1000) },

      stdio: ['ignore', 'pipe', 'pipe']
    })
    attachLines(child, 'relay')
    const line = await waitLine(child, value => value.startsWith('RELAY_DIAL_MULTIADDR='), 30_000, 'local WSS Circuit Relay v2')
    return { child, multiaddr: line.slice('RELAY_DIAL_MULTIADDR='.length).trim() }
  }

  bootstrapSource = await startBootstrapSource()
  if (discoveryStartDelayMs === 0) discovery = await startDiscovery()
  const discoveryUrl = 'wss://localhost:' + signalPort
  const initialRelay = await startRelay()
  relay = initialRelay.child
  const relayMultiaddr = initialRelay.multiaddr

  web = spawn(vite, ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: root,
    env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`, VITE_SIGNAL_SERVER_URL: discoveryUrl,
      VITE_LIBP2P_RELAY_MULTIADDR: relayMultiaddr,
      VITE_LIBP2P_RUNTIME_ENABLED: 'true', VITE_E2E_TEST_API: 'true',
      VITE_BOOTSTRAP_ENDPOINTS: bootstrapSource.url },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  attachLines(web, 'vite')
  await waitLine(web, line => line.includes(`http://127.0.0.1:${webPort}/`), 20_000, 'Vite dev server')

  browser = await chromium.launch({ headless: !headed, args: ['--no-sandbox', '--ignore-certificate-errors'] })
  const pages = []
  const createBrowserPage = async (label) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true })
    contexts.push(context)
    const page = await context.newPage()
    await page.addInitScript(() => {
      const NativePeerConnection = window.RTCPeerConnection
      if (!NativePeerConnection) return
      window.__MYCELIUM_TEST_PEER_CONNECTIONS__ = []
      window.RTCPeerConnection = class extends NativePeerConnection {
        constructor(...args) {
          super(...args)
          window.__MYCELIUM_TEST_PEER_CONNECTIONS__.push(this)
        }
      }
    })
    page.on('console', message => { if (message.type() === 'error') console.error(`[${label} console]`, message.text()) })
    page.on('pageerror', error => console.error(`[${label} page]`, error.message))
    await page.goto(`http://127.0.0.1:${webPort}/`, { waitUntil: 'domcontentloaded' })
    return { label, page }
  }
  for (const label of (reservationRetryTest ? ['browser-a'] : ['browser-a', 'browser-b'])) {
    pages.push(await createBrowserPage(label))
  }

  if (reservationRetryTest) {
    const peerA = await waitForApp(pages[0].page, pages[0].label)
    await pages[0].page.waitForFunction(() => window.__MYCELIUM_E2E__.state().logs.some(line => line.includes('binding published')),
      null, { timeout: 60_000 })
    console.log('browser-a has the only local relay reservation: ' + peerA)

    pages.push(await createBrowserPage('browser-b'))
    const peerB = await waitForApp(pages[1].page, pages[1].label)
    await pages[1].page.waitForFunction(() => {
      const logs = window.__MYCELIUM_E2E__.state().logs
      return logs.some(line => line.includes('startup failed')
        && /RESERVATION_REFUSED|reservation refused|no routable WebRTC multiaddr/i.test(line))
        && logs.some(line => line.includes('startup will retry'))
    }, null, { timeout: 45_000 })
    const blockedState = await pages[1].page.evaluate(() => window.__MYCELIUM_E2E__.state())
    console.log('browser-b relay-capacity startup failure observed; retry scheduled')

    if (blockedState.logs.some(line => line.includes('binding published'))) {
      throw new Error('Browser B published a binding before its relay-capacity retry')
    }
    await contexts[0].close()
    contexts.splice(0, 1)
    await pages[1].page.waitForFunction(() => window.__MYCELIUM_E2E__.state().logs.some(line => line.includes('binding published')),
      null, { timeout: 45_000 })
    const recoveredState = await pages[1].page.evaluate(() => window.__MYCELIUM_E2E__.state())
    const capacityFailureLine = blockedState.logs.find(line => line.includes('startup failed')
      && /RESERVATION_REFUSED|reservation refused|no routable WebRTC multiaddr/i.test(line))
    const retryLines = recoveredState.logs.filter(line => line.includes('startup will retry'))
    const runtimeStarts = recoveredState.logs.filter(line => line.includes('Starting additive browser libp2p transport runtime')).length
    if (!capacityFailureLine || retryLines.length < 1 || runtimeStarts < 2) {
      throw new Error('The second browser did not complete a reservation-capacity retry cycle')
    }
    if (recoveredState.logs.some(line => line.includes('falling back to WebRTC'))) {
      throw new Error('The second browser fell back to legacy WebRTC instead of recovering libp2p')
    }
    console.log('LIBP2P_RESERVATION_RETRY_PASS ' + JSON.stringify({
      peerA,
      peerB,
      capacityFailure: capacityFailureLine,
      retryLines,
      runtimeStarts,
      recoveredBindingPublished: true,
      stableIdentity: recoveredState.identityId === peerB,
      productionServicesUsed: false
    }))
  } else {
  if (discoveryStartDelayMs > 0) {
    await Promise.all(pages.map(({ page }) => page.waitForFunction(() => {
      const state = window.__MYCELIUM_E2E__?.state()
      return state && (state.signallingStatus === 'error' || state.signallingStatus === 'closed')
    }, { timeout: 30_000 })))
    // Require each browser to have started libp2p and produced a signed local
    // binding while the discovery/signalling server is still offline.
    await Promise.all(pages.map(({ page }) => page.waitForFunction(() => {
      const state = window.__MYCELIUM_E2E__?.state()
      return state?.logs.some(line => line.includes('Starting additive browser libp2p transport runtime'))
        && state.localBootstrapBindingAvailable
    }, { timeout: 30_000 })))
    await new Promise(resolve => setTimeout(resolve, discoveryStartDelayMs))
    discovery = await startDiscovery()
  }

  const [peerA, peerB] = await Promise.all([
    waitForApp(pages[0].page, pages[0].label),
    waitForApp(pages[1].page, pages[1].label)
  ])
  if (peerA === peerB) throw new Error('The two browser contexts unexpectedly share a Mycelium identity')

  await Promise.all(pages.map(({ page }) => page.waitForFunction(() =>
    window.__MYCELIUM_E2E__.state().logs.some(line => line.includes('binding published')),
  null, { timeout: 60_000 })))

  try {
    await Promise.all(pages.map(({ page }, index) => page.waitForFunction((peerId) => {
      const state = window.__MYCELIUM_E2E__.state()
      return state.connectedPeers.includes(peerId)
        && state.logs.some(line => line.includes('Established libp2p application session')
          || line.includes('Accepted self-authenticated libp2p transport session'))
    }, index === 0 ? peerB : peerA, { timeout: 30_000 })))
  } catch (error) {
    const states = await Promise.all(pages.map(({ page }) => page.evaluate(() => {
      const state = window.__MYCELIUM_E2E__.state()
      return { identity: state.identity, connectedPeers: state.connectedPeers, contacts: state.contacts, logs: state.logs.slice(-80) }
    })))
    console.error('Peer-session diagnostics:', JSON.stringify(states, null, 2))
    throw error
  }

  const finalA = await pages[0].page.evaluate(() => window.__MYCELIUM_E2E__.state())
  const finalB = await pages[1].page.evaluate(() => window.__MYCELIUM_E2E__.state())
  const libp2pA = finalA.logs.some(line => line.includes('Established libp2p application session') || line.includes('Accepted self-authenticated libp2p transport session'))
  const libp2pB = finalB.logs.some(line => line.includes('Established libp2p application session') || line.includes('Accepted self-authenticated libp2p transport session'))
  const runtimeStartsA = finalA.logs.filter(line => line.includes('Starting additive browser libp2p transport runtime')).length
  const runtimeStartsB = finalB.logs.filter(line => line.includes('Starting additive browser libp2p transport runtime')).length
  const legacyFallbackA = finalA.logs.some(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC'))
  const legacyFallbackB = finalB.logs.some(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC'))
  if (!libp2pA || !libp2pB) throw new Error('The app did not establish the expected libp2p application sessions')
  if (runtimeStartsA !== 1 || runtimeStartsB !== 1) throw new Error('Adding a contact restarted the libp2p node instead of refreshing bindings in place')
  if (legacyFallbackA || legacyFallbackB) throw new Error('The app unexpectedly fell back to legacy WebRTC during the libp2p smoke test')

  const [iceA, iceB] = await Promise.all(pages.map(({ page }) => collectIceCandidatePairs(page)))
  const iceStats = { browserA: iceA, browserB: iceB }
  console.log('LIBP2P_ICE_CANDIDATE_PAIRS', JSON.stringify(iceStats))
  if (process.argv.includes('--require-direct-ice')) {
    const selectedPairs = [...iceA, ...iceB].flatMap(connection => connection.pairs ?? [])
    if (selectedPairs.length === 0) throw new Error('No selected/nominated ICE candidate pair was available for the libp2p session')
    if (selectedPairs.some(pair => pair.localCandidateType === 'relay' || pair.remoteCandidateType === 'relay')) {
      throw new Error('A libp2p application ICE candidate pair used a relay candidate')
    }
  }

  const objectId = await pages[0].page.evaluate(() => window.__MYCELIUM_E2E__.createLocalTestPost('local app libp2p transport smoke test'))
  await pages[0].page.evaluate(({ objectId, peerId }) => window.__MYCELIUM_E2E__.sendObject(objectId, peerId), { objectId, peerId: peerB })
  await pages[1].page.waitForFunction(async (content) => (
    await window.__MYCELIUM_E2E__.objectIdForPost(content)
  ) !== null, 'local app libp2p transport smoke test', { timeout: 20_000 })
  const findResult = await pages[1].page.evaluate(({ objectId, peerId }) => window.__MYCELIUM_E2E__.findObject(objectId, peerId), { objectId, peerId: peerA })
  if (!findResult.found) throw new Error('The remote browser could not FIND the post sent over the libp2p app session')

  // A connected peer must exchange the authenticated encryption key needed for DMs.
  await Promise.all([
    pages[0].page.waitForFunction(peerId => window.__MYCELIUM_E2E__.state().contacts
      .some(contact => contact.peerId === peerId && contact.dmEncryptionKeyAvailable),
    peerB, { timeout: 20_000 }),
    pages[1].page.waitForFunction(peerId => window.__MYCELIUM_E2E__.state().contacts
      .some(contact => contact.peerId === peerId && contact.dmEncryptionKeyAvailable),
    peerA, { timeout: 20_000 })
  ])
  const dmText = 'libp2p encrypted direct-message round trip'
  const dmResult = await pages[0].page.evaluate(({ peerId, plaintext }) =>
    window.__MYCELIUM_E2E__.sendDirectMessage(peerId, plaintext),
  { peerId: peerB, plaintext: dmText })
  if (dmResult.status !== 'sent') {
    throw new Error(`Connected peer did not have a usable DM encryption key: ${dmResult.status}`)
  }
  await pages[1].page.waitForFunction(async ({ peerId, plaintext }) => {
    const messages = await window.__MYCELIUM_E2E__.readConversation(peerId)
    return messages.some(message => message.status === 'ok' && message.text === plaintext)
  }, { peerId: peerA, plaintext: dmText }, { timeout: 20_000 })

  await pages[0].page.waitForFunction(async ({ peerId, plaintext }) => {
    const messages = await window.__MYCELIUM_E2E__.readConversation(peerId)
    return messages.some(message => message.status === 'ok'
      && message.text === plaintext && message.delivery === 'delivered')
  }, { peerId: peerB, plaintext: dmText }, { timeout: 20_000 })

  const reverseDmText = 'libp2p encrypted direct-message reverse round trip'
  const reverseDmResult = await pages[1].page.evaluate(({ peerId, plaintext }) =>
    window.__MYCELIUM_E2E__.sendDirectMessage(peerId, plaintext),
  { peerId: peerA, plaintext: reverseDmText })
  if (reverseDmResult.status !== 'sent') {
    throw new Error(`Reverse direct messaging failed: ${reverseDmResult.status}`)
  }
  await pages[0].page.waitForFunction(async ({ peerId, plaintext }) => {
    const messages = await window.__MYCELIUM_E2E__.readConversation(peerId)
    return messages.some(message => message.status === 'ok' && message.text === plaintext)
  }, { peerId: peerB, plaintext: reverseDmText }, { timeout: 20_000 })
  await pages[1].page.waitForFunction(async ({ peerId, plaintext }) => {
    const messages = await window.__MYCELIUM_E2E__.readConversation(peerId)
    return messages.some(message => message.status === 'ok'
      && message.text === plaintext && message.delivery === 'delivered')
  }, { peerId: peerA, plaintext: reverseDmText }, { timeout: 20_000 })

  const soakResults = []
  if (soakDurationMs > 0) {
    const soakDeadline = Date.now() + soakDurationMs
    let iteration = 0
    while (Date.now() < soakDeadline) {
      await Promise.all([
        pages[0].page.waitForFunction(peerId =>
          window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
        peerB, { timeout: 15_000 }),
        pages[1].page.waitForFunction(peerId =>
          window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
        peerA, { timeout: 15_000 })
      ])

      const content = `libp2p continuous session soak ${iteration + 1}`
      const soakObjectId = await pages[0].page.evaluate(value =>
        window.__MYCELIUM_E2E__.createLocalTestPost(value), content)
      await pages[0].page.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.sendObject(objectId, peerId),
      { objectId: soakObjectId, peerId: peerB })
      await pages[1].page.waitForFunction(async value =>
        (await window.__MYCELIUM_E2E__.objectIdForPost(value)) !== null,
      content, { timeout: 20_000 })
      const soakFind = await pages[1].page.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.findObject(objectId, peerId),
      { objectId: soakObjectId, peerId: peerA })
      if (!soakFind.found) throw new Error(`Continuous soak FIND failed on iteration ${iteration + 1}`)

      const states = await Promise.all(pages.map(({ page }) =>
        page.evaluate(() => window.__MYCELIUM_E2E__.state())))
      if (states.some(state =>
        state.logs.some(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC')))) {
        throw new Error(`Continuous soak unexpectedly fell back to legacy WebRTC on iteration ${iteration + 1}`)
      }
      soakResults.push({ iteration: iteration + 1, objectId: soakObjectId, found: true })
      iteration += 1

      const remainingMs = soakDeadline - Date.now()
      if (remainingMs > 0) {
        await new Promise(resolve => setTimeout(resolve, Math.min(soakIntervalMs, remainingMs)))
      }
    }
  }

  const transportPeerIds = [finalA, finalB].map(state => {
    const prefix = 'Browser libp2p transport ready and binding published for '
    return state.logs.find(line => line.includes(prefix))?.split(prefix)[1]
  })
  if (transportPeerIds.some(peerId => !peerId)) {
    throw new Error('Could not determine both browser transport Peer IDs before reload')
  }

  const reloadResults = []
  for (let cycle = 0; cycle < reloadCycles; cycle += 1) {
    if (reloadDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, reloadDelayMs))
    }
    const targetIndex = cycle % 2
    const remoteIndex = 1 - targetIndex
    const targetPeerId = targetIndex === 0 ? peerA : peerB
    const remotePeerId = remoteIndex === 0 ? peerA : peerB
    const targetLabel = targetIndex === 0 ? 'browser-a' : 'browser-b'
    const targetPage = pages[targetIndex].page
    const remotePage = pages[remoteIndex].page
    const remoteLogsBeforeReload = await remotePage.evaluate(() => window.__MYCELIUM_E2E__.state().logs.length)

    const disconnectObserved = remotePage.waitForFunction(peerId =>
      !window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
    targetPeerId, { timeout: 30_000 })

    await targetPage.reload({ waitUntil: 'domcontentloaded' })
    const identityAfterReload = await waitForApp(targetPage, `${targetLabel}-reloaded-${cycle + 1}`)
    if (identityAfterReload !== targetPeerId) {
      throw new Error(`${targetLabel} Mycelium identity changed after reload cycle ${cycle + 1}`)
    }

    await targetPage.waitForFunction(() =>
      window.__MYCELIUM_E2E__.state().logs.some(line => line.includes('binding published')),
    null, { timeout: 60_000 })
    const stateAfterReload = await targetPage.evaluate(() => window.__MYCELIUM_E2E__.state())
    const prefix = 'Browser libp2p transport ready and binding published for '
    const transportPeerIdAfterReload = stateAfterReload.logs
      .find(line => line.includes(prefix))
      ?.split(prefix)[1]
    if (transportPeerIdAfterReload !== transportPeerIds[targetIndex]) {
      throw new Error(`${targetLabel} transport Peer ID changed after reload cycle ${cycle + 1}`)
    }

    await disconnectObserved
    await Promise.all([
      targetPage.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      remotePeerId, { timeout: 30_000 }),
      remotePage.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      targetPeerId, { timeout: 30_000 })
    ])

    const remoteStateAfterReload = await remotePage.evaluate(() => window.__MYCELIUM_E2E__.state())
    const fallbackLogs = [
      ...stateAfterReload.logs.filter(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC')),
      ...remoteStateAfterReload.logs.slice(remoteLogsBeforeReload)
        .filter(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC'))
    ]
    if (fallbackLogs.length) {
      throw new Error('Browser reload cycle ' + (cycle + 1) + ' fell back to legacy WebRTC: ' + fallbackLogs.join(' | '))
    }

    const runtimeStarts = stateAfterReload.logs.filter(line =>
      line.includes('Starting additive browser libp2p transport runtime')).length
    if (runtimeStarts !== 1) {
      throw new Error(`${targetLabel} started its libp2p runtime ${runtimeStarts} times after reload cycle ${cycle + 1}`)
    }

    const content = `libp2p session recovered after browser reload cycle ${cycle + 1}`
    const postObjectId = await targetPage.evaluate(value =>
      window.__MYCELIUM_E2E__.createLocalTestPost(value), content)
    await targetPage.evaluate(({ objectId, peerId }) =>
      window.__MYCELIUM_E2E__.sendObject(objectId, peerId),
    { objectId: postObjectId, peerId: remotePeerId })
    await remotePage.waitForFunction(async value =>
      (await window.__MYCELIUM_E2E__.objectIdForPost(value)) !== null,
    content, { timeout: 30_000 })
    const cycleFind = await remotePage.evaluate(({ objectId, peerId }) =>
      window.__MYCELIUM_E2E__.findObject(objectId, peerId),
    { objectId: postObjectId, peerId: targetPeerId })
    if (!cycleFind.found) {
      throw new Error(`Remote browser could not FIND the post from reload cycle ${cycle + 1}`)
    }

    await Promise.all([
      targetPage.waitForFunction(peerId => window.__MYCELIUM_E2E__.state().contacts
        .some(contact => contact.peerId === peerId && contact.dmEncryptionKeyAvailable),
      remotePeerId, { timeout: 20_000 }),
      remotePage.waitForFunction(peerId => window.__MYCELIUM_E2E__.state().contacts
        .some(contact => contact.peerId === peerId && contact.dmEncryptionKeyAvailable),
      targetPeerId, { timeout: 20_000 })
    ])
    const reloadDmText = `encrypted DM after reload cycle ${cycle + 1}`
    const reloadDmResult = await targetPage.evaluate(({ peerId, plaintext }) =>
      window.__MYCELIUM_E2E__.sendDirectMessage(peerId, plaintext),
    { peerId: remotePeerId, plaintext: reloadDmText })
    if (reloadDmResult.status !== 'sent') {
      throw new Error(`Direct messaging failed after reload cycle ${cycle + 1}: ${reloadDmResult.status}`)
    }
    await remotePage.waitForFunction(async ({ peerId, plaintext }) => {
      const messages = await window.__MYCELIUM_E2E__.readConversation(peerId)
      return messages.some(message => message.status === 'ok' && message.text === plaintext)
    }, { peerId: targetPeerId, plaintext: reloadDmText }, { timeout: 20_000 })

    await targetPage.waitForFunction(async ({ peerId, plaintext }) => {
      const messages = await window.__MYCELIUM_E2E__.readConversation(peerId)
      return messages.some(message => message.status === 'ok'
        && message.text === plaintext && message.delivery === 'delivered')
    }, { peerId: remotePeerId, plaintext: reloadDmText }, { timeout: 20_000 })

    reloadResults.push({
      cycle: cycle + 1,
      reloadedPeer: targetLabel,
      identityStable: true,
      transportPeerIdStable: true,
      runtimeStarts,
      legacyFallback: false,
      encryptedDirectMessageVerified: true,
      postObjectId
    })
  }

  const [reconnectedA, reconnectedB] = await Promise.all(pages.map(({ page }) =>
    page.evaluate(() => window.__MYCELIUM_E2E__.state())))
  const reconnectFallback = [reconnectedA, reconnectedB].some(state =>
    state.logs.some(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC')))
  if (reconnectFallback) throw new Error('Browser reload recovery unexpectedly fell back to legacy WebRTC')

  let freezeResult = null
  if (freezeDurationMs > 0) {
    const frozenIndex = freezePeer === 'browser-a' ? 0 : 1
    const frozenPage = pages[frozenIndex].page
    const frozenPeerId = frozenIndex === 0 ? peerA : peerB
    const remotePeerId = frozenIndex === 0 ? peerB : peerA
    const cdp = await frozenPage.context().newCDPSession(frozenPage)
    try {
      console.log('Freezing ' + freezePeer + ' page for ' + freezeDurationMs + ' ms')
      await cdp.send('Page.setWebLifecycleState', { state: 'frozen' })
      await new Promise(resolve => setTimeout(resolve, freezeDurationMs))
      await cdp.send('Page.setWebLifecycleState', { state: 'active' })
    } finally {
      await cdp.detach()
    }

    await Promise.all([
      pages[0].page.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerB, { timeout: 45_000 }),
      pages[1].page.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerA, { timeout: 45_000 })
    ])
    const frozenContent = 'libp2p page session after browser freeze'
    const frozenObjectId = await frozenPage.evaluate(value =>
      window.__MYCELIUM_E2E__.createLocalTestPost(value), frozenContent)
    await frozenPage.evaluate(({ objectId, peerId }) =>
      window.__MYCELIUM_E2E__.sendObject(objectId, peerId),
    { objectId: frozenObjectId, peerId: remotePeerId })
    const remotePage = pages[1 - frozenIndex].page
    await remotePage.waitForFunction(async value =>
      (await window.__MYCELIUM_E2E__.objectIdForPost(value)) !== null,
    frozenContent, { timeout: 20_000 })
    const frozenFind = await remotePage.evaluate(({ objectId, peerId }) =>
      window.__MYCELIUM_E2E__.findObject(objectId, peerId),
    { objectId: frozenObjectId, peerId: frozenPeerId })
    if (!frozenFind.found) throw new Error('Post-freeze FIND failed')
    const freezeStates = await Promise.all(pages.map(({ page }) =>
      page.evaluate(() => window.__MYCELIUM_E2E__.state())))
    if (freezeStates.some(state =>
      state.logs.some(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC')))) {
      throw new Error('Browser freeze recovery unexpectedly fell back to legacy WebRTC')
    }
    freezeResult = { frozenPeer: freezePeer, durationMs: freezeDurationMs, objectId: frozenObjectId, found: true }
  }

  const outageMode = discoveryOutageDurationMs > 0
    ? 'discovery'
    : relayOutageDurationMs > 0
      ? 'relay'
      : helperOutageDurationMs > 0
        ? 'helpers'
        : null
  const outageDurationMs = discoveryOutageDurationMs || relayOutageDurationMs || helperOutageDurationMs
  const outageResults = []
  let newPeerResult = null
  if (outageMode && outageDurationMs > 0) {
    if (outageMode === 'discovery' || outageMode === 'helpers') {
      console.log('Stopping the isolated discovery server')
      await stop(discovery)
      discovery = null
    }
    if (outageMode === 'relay' || outageMode === 'helpers') {
      console.log('Stopping the isolated circuit relay')
      await stop(relay)
      relay = null
    }
    console.log('Keeping both browser pages alive during the ' + outageMode + ' outage')
    if (outageMode === 'discovery') {
      const seedBinding = await pages[0].page.evaluate(() => window.__MYCELIUM_E2E__.getLocalBootstrapBinding())
      if (!seedBinding) throw new Error('Browser A has no local signed bootstrap binding to seed a new peer')
      bootstrapSource.setRecords([seedBinding])
      console.log('Published Browser A signed binding to the isolated HTTPS bootstrap source')
      const remoteContent = 'P2P-only discovery from a new browser with discovery offline'
      const remoteObjectId = await pages[1].page.evaluate(value =>
        window.__MYCELIUM_E2E__.createLocalTestPost(value), remoteContent)

      const thirdContext = await browser.newContext({ ignoreHTTPSErrors: true })
      contexts.push(thirdContext)
      const thirdPage = await thirdContext.newPage()
      thirdPage.on('console', message => { if (message.type() === 'error') console.error('[browser-c console]', message.text()) })
      thirdPage.on('pageerror', error => console.error('[browser-c page]', error.message))
      // Exercise the same explicit peer-only startup mode users use. The
      // signed HTTPS bootstrap endpoint remains configured independently.
      await thirdPage.goto('http://127.0.0.1:' + webPort + '/?discovery=false', { waitUntil: 'domcontentloaded' })
      const peerC = await waitForAppOffline(thirdPage, 'browser-c')
      if (peerC === peerA || peerC === peerB) throw new Error('New browser unexpectedly reused an existing Mycelium identity')
      await thirdPage.waitForFunction(() => {
        const state = window.__MYCELIUM_E2E__.state()
        return state.localBootstrapBindingAvailable && state.bootstrapCoordinatorReady
      }, null, { timeout: 30_000 })
      await thirdPage.evaluate(() => window.__MYCELIUM_E2E__.refreshBootstrap())
      const bootstrapState = await thirdPage.evaluate(() => window.__MYCELIUM_E2E__.state())
      if (!bootstrapState.bootstrapCandidateIds.includes(peerA)) {
        throw new Error('New browser did not discover Browser A from the HTTPS signed-binding source')
      }
      console.log('New-peer bootstrap candidates:', JSON.stringify({
        identityId: bootstrapState.identityId,
        localTransportPeerId: bootstrapState.localTransportPeerId,
        candidates: bootstrapState.bootstrapCandidateIds,
        connectedPeers: bootstrapState.connectedPeers,
        bootstrapLogs: bootstrapState.logs.filter(line => /bootstrap|libp2p|transport binding/i.test(line)).slice(-30)
      }, null, 2))
      try {
        await Promise.all([
          thirdPage.waitForFunction(peerId => window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
            peerA, { timeout: 45_000 }),
          pages[0].page.waitForFunction(peerId => window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
            peerC, { timeout: 45_000 })
        ])
      } catch (error) {
        const diagnostics = await Promise.all([thirdPage, pages[0].page].map(page => page.evaluate(() => {
          const state = window.__MYCELIUM_E2E__.state()
          return { identityId: state.identityId, connectedPeers: state.connectedPeers, contacts: state.contacts, logs: state.logs.slice(-80) }
        })))
        console.error('New-peer bootstrap diagnostics:', JSON.stringify(diagnostics, null, 2))
        throw error
      }
      await thirdPage.evaluate(() => window.__MYCELIUM_E2E__.fetchP2PDiscovery())
      const newPeerDiscoveryDiagnostics = await thirdPage.evaluate(async ({ objectId, peerId }) => ({
        state: window.__MYCELIUM_E2E__.state(),
        directFind: await window.__MYCELIUM_E2E__.findObject(objectId, peerId)
      }), { objectId: remoteObjectId, peerId: peerA })
      console.log('New-peer P2P Discover diagnostics:', JSON.stringify({
        connectedPeers: newPeerDiscoveryDiagnostics.state.connectedPeers,
        discoveryPostIds: newPeerDiscoveryDiagnostics.state.discoveryPostIds,
        directFind: newPeerDiscoveryDiagnostics.directFind,
        logs: newPeerDiscoveryDiagnostics.state.logs.slice(-50)
      }, null, 2))
      await thirdPage.waitForFunction(objectId =>
        window.__MYCELIUM_E2E__.state().discoveryPostIds.includes(objectId),
      remoteObjectId, { timeout: 30_000 })
      const supplierObservation = await waitForObjectSupplyObservation(thirdPage, remoteObjectId, peerA)
      const newPeerState = await thirdPage.evaluate(() => window.__MYCELIUM_E2E__.state())
      if (newPeerState.signallingStatus === 'connected') {
        throw new Error('The new browser unexpectedly connected to the discovery server during the outage')
      }
      newPeerResult = {
        peerC,
        seededFrom: peerA,
        connectedWithoutDiscovery: true,
        discoveredPostFromBrowserB: remoteObjectId,
        p2pDiscoverWorked: true,
        directSupplierObservation: supplierObservation,
        discoveryServerConnected: false
      }
      console.log('PASS: new browser fetched Browser A from the HTTPS signed-binding source, joined with discovery offline, and discovered Browser B content via P2P FIND')

      bootstrapSource.setRecords([])
      const closed = await pages[0].page.evaluate(peerId => window.__MYCELIUM_E2E__.disconnectPeer(peerId), peerC)
      if (!closed) throw new Error('Could not close the remote peer\'s libp2p application session for offline recovery')
      await Promise.all([
        thirdPage.waitForFunction(peerId =>
          !window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
        peerA, { timeout: 15_000 }),
        pages[0].page.waitForFunction(peerId =>
          !window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
        peerC, { timeout: 15_000 })
      ])
      await thirdPage.waitForFunction(peerId => {
        const state = window.__MYCELIUM_E2E__.state()
        const cachedSummary = state.logs
          .filter(line => line.includes('Bootstrap summary: endpoints='))
          .some(line => line.includes('fetched=0') && /cached=[1-9]/.test(line))
        return state.bootstrapCandidateIds.includes(peerId) && cachedSummary
      }, peerA, { timeout: 30_000 })
      const cachedBootstrapState = await thirdPage.evaluate(() => window.__MYCELIUM_E2E__.state())
      const cachedBootstrapSummary = cachedBootstrapState.logs
        .filter(line => line.includes('Bootstrap summary: endpoints='))
        .find(line => line.includes('fetched=0') && /cached=[1-9]/.test(line))
      if (!cachedBootstrapState.bootstrapCandidateIds.includes(peerA) || !cachedBootstrapSummary) {
        throw new Error('The disconnected peer was not recovered from its locally cached signed binding')
      }
      await Promise.all([
        thirdPage.waitForFunction(peerId =>
          window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
        peerA, { timeout: 45_000 }),
        pages[0].page.waitForFunction(peerId =>
          window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
        peerC, { timeout: 45_000 })
      ])
      const offlineReconnectContent = 'P2P reconnect from cached signed binding while discovery remains offline'
      const offlineReconnectObjectId = await thirdPage.evaluate(value =>
        window.__MYCELIUM_E2E__.createLocalTestPost(value), offlineReconnectContent)
      await thirdPage.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.sendObject(objectId, peerId),
      { objectId: offlineReconnectObjectId, peerId: peerA })
      await pages[0].page.waitForFunction(async value =>
        (await window.__MYCELIUM_E2E__.objectIdForPost(value)) !== null,
      offlineReconnectContent, { timeout: 20_000 })
      const offlineReconnectFind = await pages[0].page.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.findObject(objectId, peerId),
      { objectId: offlineReconnectObjectId, peerId: peerC })
      if (!offlineReconnectFind.found) throw new Error('FIND failed after reconnecting from a cached binding with discovery offline')
      const offlineReconnectStates = await Promise.all([thirdPage, pages[0].page].map(page =>
        page.evaluate(() => window.__MYCELIUM_E2E__.state())))
      if (offlineReconnectStates.some(state => state.signallingStatus === 'connected')) {
        throw new Error('A peer unexpectedly reconnected to discovery during cached-binding recovery')
      }
      Object.assign(newPeerResult, {
        reconnectedWithDiscoveryOffline: true,
        cachedBindingReconnectObjectId: offlineReconnectObjectId,
        cachedBindingReconnectFind: offlineReconnectFind
      })
      console.log('PASS: cached signed binding restored the authenticated direct peer session and object/FIND traffic while discovery remained offline')
    }
    const outageDeadline = Date.now() + outageDurationMs
    let iteration = 0
    while (Date.now() < outageDeadline) {
      await Promise.all([
        pages[0].page.waitForFunction(peerId =>
          window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
        peerB, { timeout: 15_000 }),
        pages[1].page.waitForFunction(peerId =>
          window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
        peerA, { timeout: 15_000 })
      ])

      const senderIndex = iteration % 2
      const receiverIndex = 1 - senderIndex
      const sender = pages[senderIndex].page
      const receiver = pages[receiverIndex].page
      const senderPeerId = senderIndex === 0 ? peerA : peerB
      const receiverPeerId = receiverIndex === 0 ? peerA : peerB
      const content = 'libp2p ' + outageMode + ' outage soak ' + (iteration + 1)
      const outageObjectId = await sender.evaluate(value =>
        window.__MYCELIUM_E2E__.createLocalTestPost(value), content)
      await sender.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.sendObject(objectId, peerId),
      { objectId: outageObjectId, peerId: receiverPeerId })
      await receiver.waitForFunction(async value =>
        (await window.__MYCELIUM_E2E__.objectIdForPost(value)) !== null,
      content, { timeout: 20_000 })
      const outageFind = await receiver.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.findObject(objectId, peerId),
      { objectId: outageObjectId, peerId: senderPeerId })
      if (!outageFind.found) {
        throw new Error(outageMode + '-outage FIND failed on iteration ' + (iteration + 1))
      }

      const states = await Promise.all(pages.map(({ page }) =>
        page.evaluate(() => window.__MYCELIUM_E2E__.state())))
      if (states.some(state =>
        state.logs.some(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC')))) {
        throw new Error(outageMode + ' outage unexpectedly caused legacy WebRTC fallback on iteration ' + (iteration + 1))
      }
      outageResults.push({
        iteration: iteration + 1,
        sender: senderIndex === 0 ? 'browser-a' : 'browser-b',
        objectId: outageObjectId,
        found: true
      })
      iteration += 1

      const remainingMs = outageDeadline - Date.now()
      if (remainingMs > 0) {
        await new Promise(resolve => setTimeout(resolve, Math.min(soakIntervalMs, remainingMs)))
      }
    }
  }

  let helpersRestored = false
  let postOutageRecovery = null
  if (outageMode === 'discovery' || outageMode === 'helpers') {
    if (outageMode === 'helpers') {
      const restoredRelay = await startRelay()
      relay = restoredRelay.child
      if (restoredRelay.multiaddr !== relayMultiaddr) {
        throw new Error('Restarted circuit relay did not retain its transport Peer ID and dial address')
      }
    }
    discovery = await startDiscovery()
    const beforeRefreshCounts = await Promise.all(pages.map(({ page }) =>
      page.evaluate(() => window.__MYCELIUM_E2E__.state().logs
        .filter(line => line.includes('Resolved signed libp2p transport bindings for ')).length)))
    await Promise.all(pages.map(({ page }) => page.waitForFunction(() =>
      window.__MYCELIUM_E2E__.state().signallingStatus === 'connected',
    { timeout: 45_000 })))
    await Promise.all(pages.map(({ page }, index) => page.waitForFunction(previousCount =>
      window.__MYCELIUM_E2E__.state().logs
        .filter(line => line.includes('Resolved signed libp2p transport bindings for ')).length > previousCount,
    beforeRefreshCounts[index], { timeout: 30_000 })))
    await Promise.all([
      pages[0].page.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerB, { timeout: 15_000 }),
      pages[1].page.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerA, { timeout: 15_000 })
    ])
    const recoveryContent = 'libp2p peer session after helper restoration'
    const recoveryObjectId = await pages[0].page.evaluate(value =>
      window.__MYCELIUM_E2E__.createLocalTestPost(value), recoveryContent)
    await pages[0].page.evaluate(({ objectId, peerId }) =>
      window.__MYCELIUM_E2E__.sendObject(objectId, peerId),
    { objectId: recoveryObjectId, peerId: peerB })
    await pages[1].page.waitForFunction(async value =>
      (await window.__MYCELIUM_E2E__.objectIdForPost(value)) !== null,
    recoveryContent, { timeout: 20_000 })
    const recoveryFind = await pages[1].page.evaluate(({ objectId, peerId }) =>
      window.__MYCELIUM_E2E__.findObject(objectId, peerId),
    { objectId: recoveryObjectId, peerId: peerA })
    if (!recoveryFind.found) throw new Error('Post-helper-restoration FIND failed')
    postOutageRecovery = { objectId: recoveryObjectId, found: true }
    helpersRestored = true
  }

  let threePeerResult = null
  let peerC = null
  if (threePeer) {
    const thirdContext = await browser.newContext({ ignoreHTTPSErrors: true })
    contexts.push(thirdContext)
    const thirdPage = await thirdContext.newPage()
    thirdPage.on('console', message => {
      if (message.type() === 'error') console.error('[browser-c console]', message.text())
    })
    thirdPage.on('pageerror', error => console.error('[browser-c page]', error.message))
    await thirdPage.goto('http://127.0.0.1:' + webPort + '/', { waitUntil: 'domcontentloaded' })
    peerC = await waitForApp(thirdPage, 'browser-c')
    if (peerC === peerA || peerC === peerB) {
      throw new Error('The third browser unexpectedly shares a Mycelium identity')
    }

    await Promise.all([
      thirdPage.waitForFunction(({ peerA, peerB }) => {
        const contacts = window.__MYCELIUM_E2E__.state().contacts.map(contact => contact.peerId)
        return contacts.includes(peerA) && contacts.includes(peerB)
      }, { peerA, peerB }, { timeout: 60_000 }),
      pages[0].page.waitForFunction(peer => window.__MYCELIUM_E2E__.state().contacts
        .some(contact => contact.peerId === peer), peerC, { timeout: 60_000 }),
      pages[1].page.waitForFunction(peer => window.__MYCELIUM_E2E__.state().contacts
        .some(contact => contact.peerId === peer), peerC, { timeout: 60_000 })
    ])

    await Promise.all([
      pages[0].page.waitForFunction(({ peerB, peerC }) => {
        const connected = window.__MYCELIUM_E2E__.state().connectedPeers
        return connected.includes(peerB) && connected.includes(peerC)
      }, { peerB, peerC }, { timeout: 60_000 }),
      pages[1].page.waitForFunction(({ peerA, peerC }) => {
        const connected = window.__MYCELIUM_E2E__.state().connectedPeers
        return connected.includes(peerA) && connected.includes(peerC)
      }, { peerA, peerC }, { timeout: 60_000 }),
      thirdPage.waitForFunction(({ peerA, peerB }) => {
        const connected = window.__MYCELIUM_E2E__.state().connectedPeers
        return connected.includes(peerA) && connected.includes(peerB)
      }, { peerA, peerB }, { timeout: 60_000 })
    ])

    const threePeerContent = 'libp2p browser multi-peer fanout'
    const threePeerObjectId = await pages[0].page.evaluate(value =>
      window.__MYCELIUM_E2E__.createLocalTestPost(value), threePeerContent)
    await Promise.all([
      pages[0].page.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.sendObject(objectId, peerId),
      { objectId: threePeerObjectId, peerId: peerB }),
      pages[0].page.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.sendObject(objectId, peerId),
      { objectId: threePeerObjectId, peerId: peerC })
    ])
    await Promise.all([
      pages[1].page.waitForFunction(async content =>
        (await window.__MYCELIUM_E2E__.objectIdForPost(content)) !== null,
      threePeerContent, { timeout: 20_000 }),
      thirdPage.waitForFunction(async content =>
        (await window.__MYCELIUM_E2E__.objectIdForPost(content)) !== null,
      threePeerContent, { timeout: 20_000 })
    ])
    const [findB, findC, stateA, stateB, stateC] = await Promise.all([
      pages[1].page.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.findObject(objectId, peerId),
      { objectId: threePeerObjectId, peerId: peerA }),
      thirdPage.evaluate(({ objectId, peerId }) =>
        window.__MYCELIUM_E2E__.findObject(objectId, peerId),
      { objectId: threePeerObjectId, peerId: peerA }),
      pages[0].page.evaluate(() => window.__MYCELIUM_E2E__.state()),
      pages[1].page.evaluate(() => window.__MYCELIUM_E2E__.state()),
      thirdPage.evaluate(() => window.__MYCELIUM_E2E__.state())
    ])
    if (!findB.found || !findC.found) throw new Error('Three-peer fanout FIND failed on at least one recipient')
    if ([stateA, stateB, stateC].some(state =>
      state.logs.some(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC')))) {
      throw new Error('Three-peer app mesh unexpectedly fell back to legacy WebRTC')
    }
    await thirdPage.evaluate(peerId => window.__MYCELIUM_E2E__.disconnectPeer(peerId), peerA)
    await Promise.all([
      pages[0].page.waitForFunction(peerId =>
        !window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerC, { timeout: 20_000 }),
      thirdPage.waitForFunction(peerId =>
        !window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerA, { timeout: 20_000 }),
      pages[0].page.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerB, { timeout: 20_000 }),
      pages[1].page.waitForFunction(({ peerA, peerC }) => {
        const connected = window.__MYCELIUM_E2E__.state().connectedPeers
        return connected.includes(peerA) && connected.includes(peerC)
      }, { peerA, peerC }, { timeout: 20_000 }),
      thirdPage.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerB, { timeout: 20_000 })
    ])

    await thirdPage.evaluate(peerId => window.__MYCELIUM_E2E__.connectPeer(peerId), peerA)
    await Promise.all([
      pages[0].page.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerC, { timeout: 45_000 }),
      thirdPage.waitForFunction(peerId =>
        window.__MYCELIUM_E2E__.state().connectedPeers.includes(peerId),
      peerA, { timeout: 45_000 })
    ])
    const churnContent = 'libp2p three-peer session recovery after one peer disconnect'
    const churnObjectId = await thirdPage.evaluate(value =>
      window.__MYCELIUM_E2E__.createLocalTestPost(value), churnContent)
    await thirdPage.evaluate(({ objectId, peerId }) =>
      window.__MYCELIUM_E2E__.sendObject(objectId, peerId),
    { objectId: churnObjectId, peerId: peerA })
    await pages[0].page.waitForFunction(async content =>
      (await window.__MYCELIUM_E2E__.objectIdForPost(content)) !== null,
    churnContent, { timeout: 20_000 })
    const churnFind = await pages[0].page.evaluate(({ objectId, peerId }) =>
      window.__MYCELIUM_E2E__.findObject(objectId, peerId),
    { objectId: churnObjectId, peerId: peerC })
    if (!churnFind.found) throw new Error('Three-peer session recovery FIND failed after reconnect')
    const peerChurnStates = await Promise.all([
      pages[0].page.evaluate(() => window.__MYCELIUM_E2E__.state()),
      pages[1].page.evaluate(() => window.__MYCELIUM_E2E__.state()),
      thirdPage.evaluate(() => window.__MYCELIUM_E2E__.state())
    ])
    if (peerChurnStates.some(state =>
      state.logs.some(line => line.includes('Libp2p session to ') && line.includes('falling back to WebRTC')))) {
      throw new Error('Three-peer session churn unexpectedly fell back to legacy WebRTC')
    }

    const browserCRuntimeStarts = stateC.logs.filter(line =>
      line.includes('Starting additive browser libp2p transport runtime')).length
    if (browserCRuntimeStarts !== 1) {
      throw new Error('The third browser did not start exactly one libp2p runtime: ' + browserCRuntimeStarts)
    }
    threePeerResult = {
      peerC,
      connectedPeerCounts: [stateA.connectedPeers.length, stateB.connectedPeers.length, stateC.connectedPeers.length],
      objectId: threePeerObjectId,
      foundByBrowserB: findB.found,
      foundByBrowserC: findC.found,
      browserCRuntimeStarts,
      disconnectedPeer: peerA,
      reconnectedPeer: peerA,
      postDisconnectFind: churnFind.found,
      legacyFallback: false
    }
  }

  console.log('APP_LIBP2P_SMOKE_PASS ' + JSON.stringify({
    peerA, peerB, peerC,
    threePeerResult,
    browserAConnectedPeers: finalA.connectedPeers,
    browserBConnectedPeers: finalB.connectedPeers,
    browserALibp2pSession: libp2pA,
    browserBLibp2pSession: libp2pB,
    runtimeStarts: [runtimeStartsA, runtimeStartsB],
    legacyFallback: [legacyFallbackA, legacyFallbackB],
    objectId,
    findResult,
    encryptedDirectMessage: { status: dmResult.status, decryptedByBrowserB: true },
    browserReloadRecovery: true,
    discoveryStartDelayMs,
    freezeResult,
    soakDurationMs,
    soakIntervalMs,
    soakResults,
    outageMode,
    outageDurationMs,
    outageResults,
    newPeerResult,
    helpersRestored,
    postOutageRecovery,
    reloadCycles,
    reloadDelayMs,
    reloadResults,
    transportPeerIdsStable: true,
    isolatedDiscovery: true,
    isolatedRelay: true,
    productionServicesUsed: false
  }))
  if (headed) {
    console.log('The two live Mycelium app windows are open. Press Enter here to close them and stop the isolated services.')
    process.stdin.resume()
    await once(process.stdin, 'data')
  }
  }
} catch (error) {
  for (const [index, context] of contexts.entries()) {
    try {
      const pages = context.pages()
      for (const page of pages) {
        const state = await page.evaluate(() => window.__MYCELIUM_E2E__?.state?.()).catch(() => null)
        if (state?.logs) {
          console.error(`Browser ${index + 1} final contacts: ${JSON.stringify(state.contacts)}`)
          console.error(`Browser ${index + 1} final logs:\n${state.logs.slice(-120).join('\n')}`)
        }
      }
    } catch {}
  }
  throw error
} finally {
  for (const context of contexts) await context.close().catch(() => {})
  await browser?.close().catch(() => {})
  await stop(web)
  await stop(relay)
  await stop(discovery)
  await bootstrapSource?.close().catch(() => {})
  await rm(temp, { recursive: true, force: true })
}
