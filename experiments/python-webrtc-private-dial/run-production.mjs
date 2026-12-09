import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpsServer } from 'node:https'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const peerPython = join(root, 'experiments/python-webrtc-private-dial/run-production-vps-peer.sh')
const serverPython = join(root, 'mycelium-server/.venv/bin/python')
const serverScript = join(root, 'mycelium-server/server.py')
const peerScript = join(root, 'experiments/python-webrtc-private-dial/python-peer-production.py')
const relayDir = join(root, 'services/libp2p-relay')
const relayScript = join(relayDir, 'server.mjs')
const vite = join(root, 'node_modules/.bin/vite')
const libp2pDebug = process.env.MYCELIUM_LIBP2P_DEBUG === '1'
const namespace = process.env.MYCELIUM_TEST_NAMESPACE ?? 'mycelium:mainnet'
const vpsIp = process.env.MYCELIUM_TEST_VPS_PUBLIC_IP ?? '35.208.190.107'
const isolatedRelayMode = process.env.MYCELIUM_TEST_ISOLATED_RELAY === '1'
const skipRelayRestart = process.env.MYCELIUM_TEST_SKIP_RELAY_RESTART === '1'

async function freePort() {
  const server = createServer()
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const port = server.address().port
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()))
  return port
}

function attachLines(child) {
  child.lines = []
  const pending = new Map()
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue
    pending.set(stream, '')
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      const lines = (pending.get(stream) + chunk).split(/\r?\n/)
      pending.set(stream, lines.pop() ?? '')
      for (const line of lines) {
        child.lines.push(line)
        child.emit('line', line)
      }
    })
  }
}

function waitLine(child, matcher, timeoutMs, label) {
  const existing = child.lines.find(matcher)
  if (existing !== undefined) return Promise.resolve(existing)
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(new Error(`${label} exited before it was ready; output: ${child.lines.join('\n')}`))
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
    const onLine = (line) => {
      if (!matcher(line)) return
      cleanup()
      resolvePromise(line)
    }
    const onExit = (code) => {
      cleanup()
      reject(new Error(`${label} exited with code ${code}; output: ${child.lines.join('\n')}`))
    }
    child.on('line', onLine)
    child.on('exit', onExit)
  })
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), new Promise((resolvePromise) => setTimeout(resolvePromise, 5000))])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

const temp = await mkdtemp(join(tmpdir(), 'mycelium-discovery-session-'))
const cert = join(temp, 'cert.pem')
const key = join(temp, 'key.pem')
const database = join(temp, 'discovery.sqlite3')
const peerData = join(temp, 'python-peer')
const serverPort = await freePort()
const bootstrapPort = await freePort()
const webPort = await freePort()
let relayMultiaddr = process.env.MYCELIUM_TEST_RELAY_MULTIADDR
  ?? '/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie'
const isolatedRelayPort = isolatedRelayMode ? await freePort() : null
const relayIdentityPath = join(temp, 'relay-identity.key')
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', key, '-out', cert, '-days', '1',
  '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'
], { stdio: 'ignore' })

let discovery
let bootstrapSourceServer
let bootstrapSourceUrl
let bootstrapRecords = []
let web
let peer
let browser
let context
let isolatedRelay
async function startIsolatedRelay() {
  const child = spawn(process.execPath, [relayScript], {
    cwd: relayDir,
    env: {
      ...process.env,
      RELAY_BIND_HOST: '127.0.0.1',
      RELAY_PORT: String(isolatedRelayPort),
      RELAY_PUBLIC_HOST: 'localhost',
      RELAY_TLS_CERT: cert,
      RELAY_TLS_KEY: key,
      RELAY_IDENTITY_KEY_PATH: relayIdentityPath,
      RELAY_MAX_RESERVATIONS: process.env.MYCELIUM_TEST_RELAY_MAX_RESERVATIONS ?? '128',
      RELAY_RESERVATION_TTL_MS: process.env.MYCELIUM_TEST_RELAY_RESERVATION_TTL_MS ?? '300000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  attachLines(child)
  child.on('line', (line) => console.log('Isolated relay: ' + line))
  await waitLine(child, (line) => line.startsWith('RELAY_READY '), 20000, 'isolated Circuit Relay v2')
  const addressLine = await waitLine(child, (line) => line.startsWith('RELAY_DIAL_MULTIADDR='), 5000, 'isolated relay dial address')
  return {
    child,
    peerId: child.lines.find((line) => line.startsWith('RELAY_READY ')).split('peerId=')[1],
    address: addressLine.slice('RELAY_DIAL_MULTIADDR='.length)
  }
}
try {
  discovery = spawn(serverPython, [serverScript], {
    cwd: join(root, 'mycelium-server'),
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      MYCELIUM_LOG_LEVEL: 'INFO',
      SIGNAL_HOST: '127.0.0.1',
      SIGNAL_PORT: String(serverPort),
      TLS_CERT_PATH: cert,
      TLS_KEY_PATH: key,
      DISCOVERY_DB_PATH: database,
      TRANSPORT_BINDING_NAMESPACE: namespace
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  attachLines(discovery)
  await waitLine(discovery, (line) => line.includes('Secure server started on wss://'), 20000, 'isolated discovery server')
  const discoveryUrl = `wss://localhost:${serverPort}`
  console.log('Isolated discovery server ready')

  if (isolatedRelayMode) {
    isolatedRelay = await startIsolatedRelay()
    relayMultiaddr = isolatedRelay.address
    console.log('Isolated relay ready at ' + relayMultiaddr + '; Python will use an SSH reverse tunnel')
  }

  web = spawn(vite, ['--force', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  attachLines(web)
  await waitLine(web, (line) => line.includes(`http://127.0.0.1:${webPort}/`), 15000, 'Vite server')

  peer = spawn(peerPython, [peerScript, discoveryUrl, peerData, String(bootstrapPort)], {
    cwd: root,
    env: {
      ...process.env,
      PYTHONPATH: join(root, 'mycelium-peer'),
      PYTHONUNBUFFERED: '1',
      SSL_CERT_FILE: cert,
      MYCELIUM_NETWORK_NAMESPACE: namespace,
      MYCELIUM_LIBP2P_RELAY_MULTIADDR: relayMultiaddr,
      MYCELIUM_TEST_RELAY_TUNNEL: isolatedRelayMode ? '1' : '0'
    },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  attachLines(peer)
  peer.on('line', (line) => console.log(`Python peer: ${line}`))
  const readyLine = await waitLine(peer, (line) => line.startsWith('READY '), 45000, 'Python PeerNode publication')
  const pythonPeer = JSON.parse(readyLine.slice('READY '.length))
  console.log(`Python PeerNode ready: ${pythonPeer.peerId}; signed binding revision ${pythonPeer.revision}`)

  bootstrapRecords = [pythonPeer.record]
  bootstrapSourceServer = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*')
    response.setHeader('Cache-Control', 'no-store')
    if (request.method !== 'GET' || request.url !== '/bindings.json') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify({
      type: 'MYCELIUM_TRANSPORT_BINDING_LIST',
      schema_version: 1,
      network_namespace: namespace,
      records: bootstrapRecords
    }))
  })
  await new Promise((resolveListen, reject) => {
    bootstrapSourceServer.once('error', reject)
    bootstrapSourceServer.listen(bootstrapPort, '127.0.0.1', resolveListen)
  })
  bootstrapSourceUrl = `https://localhost:${bootstrapSourceServer.address().port}/bindings.json`
  console.log(`Isolated signed-binding source ready: ${bootstrapSourceUrl}`)

  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--ignore-certificate-errors'] })
  context = await browser.newContext({ ignoreHTTPSErrors: true })
  await context.addInitScript(() => {
    const NativePeerConnection = window.RTCPeerConnection
    window.__MYCELIUM_RTC_CONNECTIONS = []
    if (NativePeerConnection) {
      window.RTCPeerConnection = new Proxy(NativePeerConnection, {
        construct(target, args, newTarget) {
          const connection = Reflect.construct(target, args, newTarget)
          window.__MYCELIUM_RTC_CONNECTIONS.push(connection)
          return connection
        }
      })
    }
  })
  if (libp2pDebug) {
    await context.addInitScript(() => {
      localStorage.debug = 'libp2p:webrtc*,libp2p:connection*,libp2p:registrar*,libp2p:circuit-relay*'
    })
  }
  const page = await context.newPage()
  page.on('console', (message) => {
    const value = message.text()
    if (message.type() === 'error' || value.startsWith('MYCELIUM_')
      || (libp2pDebug && (value.startsWith('LIBP2P_') || value.startsWith('BROWSER_RELAY_STATE')
        || value.includes('libp2p:webrtc') || value.includes('libp2p:connection')
        || value.includes('libp2p:registrar') || value.includes('libp2p:circuit-relay')
        || value.includes('Transport-binding refresh failed')))) {
      console.log(`Browser console [${message.type()}]: ${value}`)
    }
  })
  page.on('pageerror', (error) => console.error(`Browser page error: ${error.message}`))
  await page.goto(`http://127.0.0.1:${webPort}/experiments/python-webrtc-private-dial/`, { waitUntil: 'networkidle' })
  await page.waitForFunction(() => typeof window.__prepare === 'function', { timeout: 15000 })
  let browserPeer = await page.evaluate(
    ({ discovery, pythonPeer, relayMultiaddr, namespace }) => window.__prepare({ discovery, pythonPeer, relayMultiaddr, namespace }),
    { discovery: discoveryUrl, pythonPeer, relayMultiaddr, namespace }
  )
  // The initial browser-initiated session must follow the same Peer-ID election
  // as production. Generate a fresh isolated browser identity if Python would
  // otherwise be the elected initiator.
  for (let attempt = 0; browserPeer.peerId >= pythonPeer.peerId && attempt < 64; attempt++) {
    console.log(`Regenerating isolated browser identity for direct-dial election: ${browserPeer.peerId} >= ${pythonPeer.peerId}`)
    await page.evaluate(() => window.__stop())
    browserPeer = await page.evaluate(
      ({ discovery, pythonPeer, relayMultiaddr, namespace }) => window.__prepare({ discovery, pythonPeer, relayMultiaddr, namespace }),
      { discovery: discoveryUrl, pythonPeer, relayMultiaddr, namespace }
    )
  }
  if (browserPeer.peerId >= pythonPeer.peerId) {
    throw new Error('Could not generate a browser transport Peer ID that wins the direct-dial election')
  }
  console.log(`Browser transport ready: ${browserPeer.peerId}; signed binding revision ${browserPeer.revision}`)
  const liveRelayState = browserPeer.relayState
  const relayPeerId = relayMultiaddr.match(/\/p2p\/([^/]+)/)?.[1]
  const hasLiveCircuitWebRtcAddress = liveRelayState?.multiaddrs?.some((address) =>
    address.includes('/p2p-circuit/webrtc/p2p/') && address.endsWith(`/p2p/${browserPeer.peerId}`)
  )
  const hasOpenRelayConnection = liveRelayState?.connections?.some((connection) =>
    connection.peerId === relayPeerId && connection.status === 'open'
  )
  if (!hasLiveCircuitWebRtcAddress || !hasOpenRelayConnection
    || !liveRelayState.protocols?.includes('/webrtc-signaling/0.0.1')) {
    throw new Error(`Browser relay reservation is not live or signaling is not registered: ${JSON.stringify(liveRelayState)}`)
  }
  console.log(`Browser relay reservation confirmed through ${relayPeerId}`)
  bootstrapRecords.push(browserPeer.record)

  // Keep discovery alive only in the isolated-relay recovery test so the
  // browser can refresh its relay reservation after the relay restarts.
  if (!isolatedRelayMode) {
    await stop(discovery)
    discovery = null
  }
  peer.stdin.write('BOOTSTRAP https://localhost:43893/bindings.json ' + browserPeer.fingerprint + '\n')
  const mappedLine = await waitLine(peer, (line) => line.startsWith('BOOTSTRAP_MAPPED '), 20000, 'Python HTTPS bootstrap of browser binding')
  const mapped = JSON.parse(mappedLine.slice('BOOTSTRAP_MAPPED '.length))
  console.log('Python verified browser binding from HTTPS bootstrap source:', JSON.stringify(mapped))
  if (mapped.fingerprint !== browserPeer.fingerprint
    || mapped.peerMappings[browserPeer.peerId] !== browserPeer.fingerprint
    || !mapped.bootstrapCandidate) {
    throw new Error('Python did not map the browser transport Peer ID from the HTTPS bootstrap source')
  }

  const browserResult = await page.evaluate(
    ({ pythonPeer, bootstrapSource, keepDiscovery }) => window.__connect({
      pythonPeer, bootstrapSource, keepDiscovery
    }),
    { pythonPeer, bootstrapSource: bootstrapSourceUrl, keepDiscovery: isolatedRelayMode }
  )
  console.log('Browser direct-session result:', JSON.stringify(browserResult))
  if (!browserResult.ok || browserResult.direct !== true
    || browserResult.bootstrapSourceRecordFetched !== true
    || browserResult.pythonTransportPeerId !== pythonPeer.peerId
    || browserResult.pythonFingerprint !== pythonPeer.fingerprint
    || browserResult.pythonProfileSignatureVerified !== true
    || browserResult.browserProfileSent !== true
    || browserResult.managerAttachedFingerprint !== pythonPeer.fingerprint
    || browserResult.managerDataChannelOpen !== true
    || browserResult.managerSupportsProfiles !== true
    || browserResult.postRequestPeerFingerprint !== pythonPeer.fingerprint
    || browserResult.activeSessionCount !== 1
    || browserResult.transportIdWouldElectBrowser !== true) {
    throw new Error('Browser direct-session verification failed')
  }

  const firstAuthenticatedLine = await waitLine(peer, (line) => line.startsWith('AUTHENTICATED '), 30000, 'Python authentication of browser P-256 identity')
  const firstAuthenticated = JSON.parse(firstAuthenticatedLine.slice('AUTHENTICATED '.length))
  console.log('Python application authentication:', JSON.stringify(firstAuthenticated))
  if (firstAuthenticated.attempt !== 1 || firstAuthenticated.fingerprint !== browserPeer.fingerprint
    || !firstAuthenticated.publicKeyAuthenticated) {
    throw new Error('Python did not authenticate the browser Mycelium identity on the first session')
  }

  const identifyLine = await waitLine(peer, (line) => line.startsWith('PYTHON_IDENTIFY_STREAM_RESULT '), 30000, 'Python-initiated Identify streams to browser')
  const identifyResult = JSON.parse(identifyLine.slice('PYTHON_IDENTIFY_STREAM_RESULT '.length))
  console.log('Python-initiated Identify stream result:', JSON.stringify(identifyResult))
  if (!identifyResult.ok || identifyResult.attempts?.length !== 10
    || identifyResult.attempts.some((attempt) => attempt.bytes <= 0 || attempt.protocolCount <= 0)) {
    throw new Error('Python could not repeatedly open and complete Identify streams to the browser')
  }

  const sentObjects = await page.evaluate(() => window.__sendObjectPackets())
  console.log('Browser sent signed OBJECT_STORE and OBJECT_BATCH packets:', JSON.stringify(sentObjects))
  const storedObjectLine = await waitLine(peer, (line) => line.startsWith('OBJECT_RECEIVED ')
    && line.includes(`"objectId":"${sentObjects.objectStoreId}"`), 20000, 'Python storage of browser OBJECT_STORE')
  const storedBatchLine = await waitLine(peer, (line) => line.startsWith('OBJECT_RECEIVED ')
    && line.includes(`"objectId":"${sentObjects.objectBatchId}"`), 20000, 'Python storage of browser OBJECT_BATCH')
  const storedObject = JSON.parse(storedObjectLine.slice('OBJECT_RECEIVED '.length))
  const storedBatch = JSON.parse(storedBatchLine.slice('OBJECT_RECEIVED '.length))
  if (storedObject.result !== 'stored' || !storedObject.stored
    || storedBatch.result !== 'stored' || !storedBatch.stored) {
    throw new Error('Python did not validate and store the browser objects received over libp2p')
  }
  const objectTransportResult = await page.evaluate(() => window.__finishObjectTransport())
  console.log('Browser object-transport receive result:', JSON.stringify(objectTransportResult))
  const findResponseLine = await waitLine(peer, (line) => line.startsWith('FIND_RESPONSE_RECEIVED '), 20000, 'Python receipt of browser FIND_RESPONSE')
  console.log('Python received browser FIND_RESPONSE:', findResponseLine)
  if (!objectTransportResult.receivedObjectStore || !objectTransportResult.receivedObjectBatch
    || !objectTransportResult.receivedFind || !objectTransportResult.receivedFindResponse
    || !objectTransportResult.allReceivedObjectsValid) {
    throw new Error('Browser did not validate all object packet types received over libp2p')
  }

  await page.evaluate(() => window.__disconnect?.())
  const closedLine = await waitLine(peer, (line) => line.startsWith('CLOSED '), 20000, 'Python observation of browser session closure')
  console.log(`Python observed the first direct session close: ${closedLine}`)

  let isolatedRelayOutageObserved = false
  let browserReservationRecovered = false
  if (isolatedRelayMode && !skipRelayRestart) {
    const originalRelayPeerId = isolatedRelay.peerId
    await stop(isolatedRelay.child)
    isolatedRelay = null
    console.log('Isolated relay stopped; requesting a Python relay dial during the outage')
    peer.stdin.write('REVERSE_DIAL\n')
    const outageLine = await waitLine(peer, (line) => {
      if (!line.startsWith('PYTHON_REVERSE_DIAL_RESULT ')) return false
      return JSON.parse(line.slice('PYTHON_REVERSE_DIAL_RESULT '.length)).ok === false
    }, 30000, 'Python relay dial failure during isolated outage')
    const outageResult = JSON.parse(outageLine.slice('PYTHON_REVERSE_DIAL_RESULT '.length))
    console.log('Python observed isolated relay outage:', JSON.stringify(outageResult))
    if (outageResult.ok || !/connect|refused/i.test(outageResult.error ?? '')) {
      throw new Error('Python did not observe a connection failure while the isolated relay was stopped')
    }
    isolatedRelayOutageObserved = true

    isolatedRelay = await startIsolatedRelay()
    if (isolatedRelay.peerId !== originalRelayPeerId) {
      throw new Error('Isolated relay identity changed across restart')
    }
    try {
      await page.waitForFunction(({ relayPeerId, browserPeerId }) => {
        const state = window.__sessionTest
        const node = state?.transport?.getNode()
        if (!node) return false
        const relayConnected = node.getConnections().some((connection) =>
          connection.remotePeer.toString() === relayPeerId && connection.status === 'open'
        )
        const reservationAddress = node.getMultiaddrs().some((address) => {
          const value = address.toString()
          return value.includes('/p2p-circuit/webrtc/') && value.endsWith('/p2p/' + browserPeerId)
        })
        return relayConnected && reservationAddress
      }, { relayPeerId: isolatedRelay.peerId, browserPeerId: browserPeer.peerId }, { timeout: 150000 })
    } catch (error) {
      const diagnostics = await page.evaluate(() => {
        const state = window.__sessionTest
        const node = state?.transport?.getNode()
        const relay = node?.services?.relay
        return {
          connections: node?.getConnections().map((connection) => ({
            peerId: connection.remotePeer.toString(),
            status: connection.status,
            address: connection.remoteAddr?.toString?.() ?? null
          })) ?? [],
          addresses: node?.getMultiaddrs().map((address) => address.toString()) ?? [],
          services: Object.keys(node?.services ?? {}),
          relayReservations: relay?.reservationStore?.reservationCount?.() ?? null,
          relayPendingReservations: relay?.reservationStore?.pendingReservations?.length ?? null,
          relayDiscoveryRunning: relay?.discovery?.running ?? null
        }
      })
      console.log('Browser relay recovery diagnostics:', JSON.stringify(diagnostics))
      throw error
    }
    console.log('Browser relay connection and WebRTC reservation recovered after relay restart')
    browserReservationRecovered = true
  }

  peer.stdin.write('REVERSE_DIAL\n')
  const reverseDialLine = await waitLine(peer, (line) => {
    if (!line.startsWith('PYTHON_REVERSE_DIAL_RESULT ')) return false
    return JSON.parse(line.slice('PYTHON_REVERSE_DIAL_RESULT '.length)).ok === true
  }, 90000, 'Python private-to-private relay dial')
  const reverseDialResult = JSON.parse(reverseDialLine.slice('PYTHON_REVERSE_DIAL_RESULT '.length))
  console.log('Python-initiated private WebRTC dial result:', JSON.stringify(reverseDialResult))
  if (!reverseDialResult.ok || reverseDialResult.fingerprint !== browserPeer.fingerprint
    || reverseDialResult.browserTransportPeerId !== browserPeer.peerId
    || !reverseDialResult.applicationSessionOpen
    || !reverseDialResult.relayAddressUsed.includes('/p2p-circuit/webrtc/')) {
    throw new Error('Python did not establish an authenticated private WebRTC connection through the relay')
  }

  const incomingResult = await page.evaluate(() => window.__waitIncomingSession())
  console.log('Browser accepted Python-initiated incoming session:', JSON.stringify(incomingResult))
  if (incomingResult.fingerprint !== pythonPeer.fingerprint
    || incomingResult.direct !== true
    || incomingResult.managerDataChannelOpen !== true
    || incomingResult.activeSessionCount !== 1) {
    throw new Error('Browser did not attach the incoming Python-initiated direct WebRTC session')
  }

  const iceDiagnostics = await page.evaluate(async () => {
    const connections = window.__MYCELIUM_RTC_CONNECTIONS ?? []
    const deadline = Date.now() + 3000
    let snapshots = []
    let selectedPairs = []
    do {
      snapshots = []
      selectedPairs = []
      for (const [pcIndex, pc] of connections.entries()) {
        const stats = await pc.getStats()
        const reports = [...stats.values()]
        const transports = reports.filter((report) => report.type === 'transport')
        const selectedIds = new Set(transports.map((report) => report.selectedCandidatePairId).filter(Boolean))
        const pairs = reports.filter((report) => report.type === 'candidate-pair')
        const selected = pairs.filter((pair) => selectedIds.has(pair.id)
          || pair.selected === true || (pair.state === 'succeeded' && pair.nominated === true))
        const describePair = (pair) => {
          const local = stats.get(pair.localCandidateId)
          const remote = stats.get(pair.remoteCandidateId)
          return {
            pcIndex,
            connectionState: pc.connectionState,
            iceConnectionState: pc.iceConnectionState,
            localCandidateType: local?.candidateType ?? null,
            localAddress: local?.address ?? local?.ip ?? null,
            remoteCandidateType: remote?.candidateType ?? null,
            remoteAddress: remote?.address ?? remote?.ip ?? null,
            remotePort: remote?.port ?? null,
            bytesSent: pair.bytesSent ?? 0,
            bytesReceived: pair.bytesReceived ?? 0
          }
        }
        selectedPairs.push(...selected.map(describePair))
        snapshots.push({
          pcIndex,
          connectionState: pc.connectionState,
          iceConnectionState: pc.iceConnectionState,
          iceGatheringState: pc.iceGatheringState,
          transports: transports.map((report) => ({ id: report.id, selectedCandidatePairId: report.selectedCandidatePairId ?? null })),
          candidatePairs: pairs.map((pair) => ({ id: pair.id, state: pair.state, nominated: pair.nominated ?? null, selected: pair.selected ?? null, bytesSent: pair.bytesSent ?? 0, bytesReceived: pair.bytesReceived ?? 0 }))
        })
      }
      if (selectedPairs.length > 0) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    } while (Date.now() < deadline)
    return { selectedPairs, peerConnections: snapshots }
  })
  console.log('Reverse WebRTC ICE diagnostics:', JSON.stringify(iceDiagnostics))
  const directIcePair = iceDiagnostics.selectedPairs.find((pair) => pair.remoteAddress === vpsIp
    && pair.remoteCandidateType !== 'relay')
  if (!directIcePair) {
    throw new Error('Reverse WebRTC did not expose a selected direct ICE pair to VPS '
      + vpsIp + ': ' + JSON.stringify(iceDiagnostics))
  }

  const reverseObjects = await page.evaluate(() => window.__sendObjectPackets())
  const reverseStoredLine = await waitLine(peer, (line) => line.startsWith('OBJECT_RECEIVED ')
    && line.includes(`\"objectId\":\"${reverseObjects.objectStoreId}\"`), 20000, 'Python storage over reverse private WebRTC session')
  const reverseStored = JSON.parse(reverseStoredLine.slice('OBJECT_RECEIVED '.length))
  if (reverseStored.result !== 'stored' || !reverseStored.stored) {
    throw new Error('Python did not store a signed object over the reverse private WebRTC session')
  }
  const reverseObjectResult = await page.evaluate(() => window.__finishObjectTransport())
  const reverseFindResponseLine = await waitLine(peer, (line) => line.startsWith('FIND_RESPONSE_RECEIVED ')
    && line.includes(`\"objectId\":\"${reverseObjects.objectBatchId}\"`), 20000, 'Python receipt of reverse-session FIND_RESPONSE')
  if (!reverseObjectResult.receivedObjectStore || !reverseObjectResult.receivedObjectBatch
    || !reverseObjectResult.receivedFind || !reverseObjectResult.receivedFindResponse
    || !reverseObjectResult.allReceivedObjectsValid
    || !reverseFindResponseLine.startsWith('FIND_RESPONSE_RECEIVED ')) {
    throw new Error('Signed object/FIND round-trip failed over the reverse private WebRTC session')
  }

  peer.stdin.write('STOP\n')
  const stopLine = await waitLine(peer, (line) => line === 'STOPPING', 20000, 'Python peer stop acknowledgement')
  console.log('Python peer acknowledged clean shutdown:', stopLine)

  const checks = {
    pythonBindingPublished: Number.isInteger(pythonPeer.revision) && pythonPeer.revision >= 0,
    browserBindingPublished: browserPeer.revision === 0,
    pythonVerifiedBrowserBinding: mapped.peerMappings[browserPeer.peerId] === browserPeer.fingerprint,
    browserFetchedPythonBindingFromSignedSource: browserResult.bootstrapSourceRecordFetched === true,
    browserRetrievedPythonBinding: browserResult.pythonTransportPeerId === pythonPeer.peerId,
    directWebRtcConnection: browserResult.direct === true,
    pythonProfileSignatureVerified: browserResult.pythonProfileSignatureVerified === true,
    existingApplicationManagerBridge: browserResult.managerDataChannelOpen === true
      && browserResult.managerSupportsProfiles === true
      && browserResult.postRequestPeerFingerprint === pythonPeer.fingerprint,
    pythonAuthenticatedBrowserIdentity: firstAuthenticated.publicKeyAuthenticated === true,
    pythonInitiatedIdentifyStreams: identifyResult.ok === true && identifyResult.attempts.length === 10,
    objectStoreAndBatchRoundTrip: storedObject.result === 'stored' && storedBatch.result === 'stored'
      && objectTransportResult.receivedObjectStore && objectTransportResult.receivedObjectBatch
      && objectTransportResult.allReceivedObjectsValid,
    findRequestResponseRoundTrip: objectTransportResult.receivedFind && objectTransportResult.receivedFindResponse
      && findResponseLine.startsWith('FIND_RESPONSE_RECEIVED '),
    pythonSelectedOnlyTheConfiguredRelay: mapped.pythonCanDialBrowser === true
      && mapped.pythonRelayAddressAvailable === true,
    cleanSessionClose: closedLine.startsWith('CLOSED ')
      && stopLine === 'STOPPING',
    pythonPrivateRelayDial: reverseDialResult.ok === true,
    ...(isolatedRelayMode && skipRelayRestart ? {} : {
      isolatedRelayOutageRecovered: !isolatedRelayMode
        || (isolatedRelayOutageObserved && browserReservationRecovered && reverseDialResult.ok === true),
    }),
    browserAcceptedIncomingPrivateSession: incomingResult.managerDataChannelOpen === true,
    selectedDirectIcePair: directIcePair.remoteCandidateType !== 'relay' && directIcePair.remoteAddress === vpsIp,
    reverseSessionObjectAndFindRoundTrip: reverseStored.result === 'stored'
      && reverseObjectResult.receivedObjectStore && reverseObjectResult.receivedObjectBatch
      && reverseObjectResult.receivedFind && reverseObjectResult.receivedFindResponse
      && reverseObjectResult.allReceivedObjectsValid,
  }
  console.log('Checks:', JSON.stringify(checks))
  if (Object.values(checks).some((passed) => !passed)) throw new Error('One or more combined discovery/session checks failed')

  await page.evaluate(() => window.__stop?.())
  await context.close()
  context = null
  if (peer.stdin && !peer.stdin.destroyed) peer.stdin.end()
  await stop(peer)
  peer = null
} finally {
  await context?.close()
  await browser?.close()
  if (peer?.stdin && !peer.stdin.destroyed) peer.stdin.end()
  await stop(peer)
  await stop(web)
  await stop(discovery)
  if (isolatedRelay) await stop(isolatedRelay.child)
  if (bootstrapSourceServer) {
    await new Promise((resolveClose) => bootstrapSourceServer.close(resolveClose))
    bootstrapSourceServer = null
  }
  await rm(temp, { recursive: true, force: true })
}
