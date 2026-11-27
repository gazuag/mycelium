import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const peerPython = join(root, 'browser-python-webrtc-direct-poc/.venv/bin/python')
const serverPython = join(root, 'mycelium-server/.venv/bin/python')
const serverScript = join(root, 'mycelium-server/server.py')
const peerScript = join(root, 'experiments/browser-python-discovery-session/python-peer.py')
const vite = join(root, 'node_modules/.bin/vite')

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
    const timer = setTimeout(() => {
      child.off('line', onLine)
      reject(new Error(`Timed out waiting for ${label}; output: ${child.lines.join('\n')}`))
    }, timeoutMs)
    const onLine = (line) => {
      if (!matcher(line)) return
      clearTimeout(timer)
      child.off('line', onLine)
      resolvePromise(line)
    }
    child.on('line', onLine)
    child.once('exit', (code) => {
      clearTimeout(timer)
      child.off('line', onLine)
      reject(new Error(`${label} exited with code ${code}; output: ${child.lines.join('\n')}`))
    })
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
const webPort = await freePort()
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', key, '-out', cert, '-days', '1',
  '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'
], { stdio: 'ignore' })

let discovery
let web
let peer
let browser
let context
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
      TRANSPORT_BINDING_NAMESPACE: 'mycelium:mainnet'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  attachLines(discovery)
  await waitLine(discovery, (line) => line.includes('Secure server started on wss://'), 20000, 'isolated discovery server')
  const discoveryUrl = `wss://localhost:${serverPort}`
  console.log('Isolated discovery server ready')

  web = spawn(vite, ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  attachLines(web)
  await waitLine(web, (line) => line.includes(`http://127.0.0.1:${webPort}/`), 15000, 'Vite server')

  peer = spawn(peerPython, [peerScript, discoveryUrl, peerData], {
    cwd: root,
    env: { ...process.env, PYTHONPATH: join(root, 'mycelium-peer'), PYTHONUNBUFFERED: '1' },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  attachLines(peer)
  peer.on('line', (line) => console.log(`Python peer: ${line}`))
  const readyLine = await waitLine(peer, (line) => line.startsWith('READY '), 45000, 'Python PeerNode publication')
  const pythonPeer = JSON.parse(readyLine.slice('READY '.length))
  console.log(`Python PeerNode ready: ${pythonPeer.peerId}; signed binding revision ${pythonPeer.revision}`)

  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--ignore-certificate-errors'] })
  context = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await context.newPage()
  page.on('console', (message) => {
    if (message.type() === 'error') console.error(`Browser console: ${message.text()}`)
  })
  page.on('pageerror', (error) => console.error(`Browser page error: ${error.message}`))
  await page.goto(`http://127.0.0.1:${webPort}/experiments/browser-python-discovery-session/`, { waitUntil: 'networkidle' })
  await page.waitForFunction(() => typeof window.__prepare === 'function', { timeout: 15000 })
  const browserPeer = await page.evaluate(
    ({ discovery, pythonPeer }) => window.__prepare({ discovery, pythonPeer }),
    { discovery: discoveryUrl, pythonPeer }
  )
  console.log(`Browser transport ready: ${browserPeer.peerId}; signed binding revision ${browserPeer.revision}`)

  peer.stdin.write(`LOOKUP ${browserPeer.fingerprint}\n`)
  const mappedLine = await waitLine(peer, (line) => line.startsWith('MAPPED '), 20000, 'Python verification and mapping of browser binding')
  const mapped = JSON.parse(mappedLine.slice('MAPPED '.length))
  console.log('Python verified browser binding mapping:', JSON.stringify(mapped))
  if (mapped.fingerprint !== browserPeer.fingerprint
    || mapped.peerMappings[browserPeer.peerId] !== browserPeer.fingerprint) {
    throw new Error('Python did not map the browser transport Peer ID to the signed Mycelium fingerprint')
  }

  const browserResult = await page.evaluate(
    ({ pythonPeer }) => window.__connect({ pythonPeer }),
    { pythonPeer }
  )
  console.log('Browser direct-session result:', JSON.stringify(browserResult))
  if (!browserResult.ok || browserResult.direct !== true
    || browserResult.pythonTransportPeerId !== pythonPeer.peerId
    || browserResult.pythonFingerprint !== pythonPeer.fingerprint
    || browserResult.pythonProfileSignatureVerified !== true
    || browserResult.browserProfileSent !== true
    || browserResult.managerAttachedFingerprint !== pythonPeer.fingerprint
    || browserResult.managerDataChannelOpen !== true
    || browserResult.managerSupportsProfiles !== true
    || browserResult.postRequestPeerFingerprint !== pythonPeer.fingerprint
    || browserResult.activeSessionCount !== 1) {
    throw new Error('Browser direct-session verification failed')
  }

  const firstAuthenticatedLine = await waitLine(peer, (line) => line.startsWith('AUTHENTICATED '), 30000, 'Python authentication of browser P-256 identity')
  const firstAuthenticated = JSON.parse(firstAuthenticatedLine.slice('AUTHENTICATED '.length))
  console.log('Python application authentication:', JSON.stringify(firstAuthenticated))
  if (firstAuthenticated.attempt !== 1 || firstAuthenticated.fingerprint !== browserPeer.fingerprint
    || !firstAuthenticated.publicKeyAuthenticated) {
    throw new Error('Python did not authenticate the browser Mycelium identity on the first session')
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
  const reconnectResult = await page.evaluate(
    ({ pythonPeer }) => window.__connect({ pythonPeer }),
    { pythonPeer }
  )
  console.log('Browser reconnect result:', JSON.stringify(reconnectResult))
  const secondAuthenticatedLine = await waitLine(peer, (line) => line.startsWith('AUTHENTICATED ') && line.includes('"attempt": 2'), 30000, 'Python re-authentication after reconnect')
  const secondAuthenticated = JSON.parse(secondAuthenticatedLine.slice('AUTHENTICATED '.length))
  console.log('Python re-authenticated browser:', JSON.stringify(secondAuthenticated))
  if (secondAuthenticated.fingerprint !== browserPeer.fingerprint || !secondAuthenticated.publicKeyAuthenticated) {
    throw new Error('Python did not re-authenticate the browser Mycelium identity after reconnect')
  }

  const checks = {
    pythonBindingPublished: pythonPeer.revision === 0,
    browserBindingPublished: browserPeer.revision === 0,
    pythonVerifiedBrowserBinding: mapped.peerMappings[browserPeer.peerId] === browserPeer.fingerprint,
    browserRetrievedPythonBinding: browserResult.pythonTransportPeerId === pythonPeer.peerId,
    directWebRtcConnection: browserResult.direct === true,
    pythonProfileSignatureVerified: browserResult.pythonProfileSignatureVerified === true,
    existingApplicationManagerBridge: browserResult.managerDataChannelOpen === true
      && browserResult.managerSupportsProfiles === true
      && browserResult.postRequestPeerFingerprint === pythonPeer.fingerprint,
    pythonAuthenticatedBrowserIdentity: firstAuthenticated.publicKeyAuthenticated === true,
    objectStoreAndBatchRoundTrip: storedObject.result === 'stored' && storedBatch.result === 'stored'
      && objectTransportResult.receivedObjectStore && objectTransportResult.receivedObjectBatch
      && objectTransportResult.allReceivedObjectsValid,
    findRequestResponseRoundTrip: objectTransportResult.receivedFind && objectTransportResult.receivedFindResponse
      && findResponseLine.startsWith('FIND_RESPONSE_RECEIVED '),
    asymmetricDirectDialerSelection: browserResult.browserShouldInitiate === true
      && mapped.pythonCanDialBrowser === false,
    cleanSessionReconnect: reconnectResult.activeSessionCount === 1
      && secondAuthenticated.publicKeyAuthenticated === true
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
  await rm(temp, { recursive: true, force: true })
}
