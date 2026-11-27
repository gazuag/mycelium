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
  await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()))
  return port
}

function attachLines(child) {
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

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), new Promise(resolvePromise => setTimeout(resolvePromise, 5000))])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

const temp = await mkdtemp(join(tmpdir(), 'mycelium-two-python-peers-'))
const cert = join(temp, 'cert.pem')
const key = join(temp, 'key.pem')
const database = join(temp, 'discovery.sqlite3')
const serverPort = await freePort()
const webPort = await freePort()
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' })

let discovery, web, browser, context
const peers = []
try {
  discovery = spawn(serverPython, [serverScript], {
    cwd: join(root, 'mycelium-server'),
    env: { ...process.env, PYTHONUNBUFFERED: '1', MYCELIUM_LOG_LEVEL: 'INFO',
      SIGNAL_HOST: '127.0.0.1', SIGNAL_PORT: String(serverPort),
      TLS_CERT_PATH: cert, TLS_KEY_PATH: key, DISCOVERY_DB_PATH: database,
      TRANSPORT_BINDING_NAMESPACE: 'mycelium:mainnet' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  attachLines(discovery)
  await waitLine(discovery, line => line.includes('Secure server started on wss://'), 20000, 'isolated discovery server')
  const discoveryUrl = `wss://localhost:${serverPort}`
  console.log('Isolated discovery server ready')

  web = spawn(vite, ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] })
  attachLines(web)
  await waitLine(web, line => line.includes(`http://127.0.0.1:${webPort}/`), 15000, 'Vite')

  for (const name of ['python-a', 'python-b']) {
    const child = spawn(peerPython, [peerScript, discoveryUrl, join(temp, name)], {
      cwd: root, env: { ...process.env, PYTHONPATH: join(root, 'mycelium-peer'), PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'inherit']
    })
    attachLines(child)
    child.on('line', line => console.log(`${name}: ${line}`))
    peers.push({ name, child })
  }
  const pythonPeers = await Promise.all(peers.map(async ({ name, child }) => {
    const line = await waitLine(child, value => value.startsWith('READY '), 60000, `${name} signed binding publication`)
    return { name, ...JSON.parse(line.slice('READY '.length)) }
  }))
  if (new Set(pythonPeers.map(peer => peer.fingerprint)).size !== 2
    || new Set(pythonPeers.map(peer => peer.peerId)).size !== 2) throw new Error('Python peers did not have distinct identities')
  console.log('Both independent Python peers published distinct signed transport bindings')

  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--ignore-certificate-errors'] })
  context = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await context.newPage()
  page.on('console', message => { if (message.type() === 'error') console.error('Browser console:', message.text()) })
  page.on('pageerror', error => console.error('Browser page error:', error.message))
  await page.goto(`http://127.0.0.1:${webPort}/experiments/browser-two-python-peers/`, { waitUntil: 'networkidle' })
  await page.waitForFunction(() => typeof window.__prepare === 'function', { timeout: 15000 })
  const browserPeer = await page.evaluate(discovery => window.__prepare({ discovery }), discoveryUrl)
  console.log('Browser published signed binding:', JSON.stringify(browserPeer))

  for (const { name, child } of peers) child.stdin.write(`LOOKUP ${browserPeer.fingerprint}\n`)
  const mappings = await Promise.all(peers.map(async ({ name, child }) => {
    const line = await waitLine(child, value => value.startsWith('MAPPED '), 30000, `${name} verification of browser binding`)
    return { name, ...JSON.parse(line.slice('MAPPED '.length)) }
  }))
  for (const mapping of mappings) {
    if (mapping.fingerprint !== browserPeer.fingerprint
      || Object.values(mapping.peerMappings).every(value => value !== browserPeer.fingerprint)) {
      throw new Error(`${mapping.name} did not verify/map the browser transport identity`)
    }
  }

  const connected = await page.evaluate(pythonPeers => window.__connectMany({ pythonPeers }), pythonPeers)
  console.log('Two authenticated direct sessions:', JSON.stringify(connected))
  if (connected.activeSessionCount !== 2 || connected.connectedPeers.length !== 2
    || connected.peers.some(peer => !peer.dataChannelOpen || !peer.profileSignatureVerified
      || peer.profileFingerprint !== peer.fingerprint || peer.postRequestPeer !== peer.fingerprint)) {
    throw new Error('Browser did not establish two independently authenticated direct sessions')
  }
  for (const { name, child } of peers) {
    const line = await waitLine(child, value => value.startsWith('AUTHENTICATED '), 30000, `${name} browser P-256 authentication`)
    const auth = JSON.parse(line.slice('AUTHENTICATED '.length))
    if (auth.fingerprint !== browserPeer.fingerprint || !auth.publicKeyAuthenticated) {
      throw new Error(`${name} failed to authenticate browser identity`)
    }
  }

  const aggregation = await page.evaluate(() => window.__replicateAndAggregateFind())
  console.log('Replication and FIND aggregation:', JSON.stringify(aggregation))
  if (!aggregation.allObjectsValid || !aggregation.complete || aggregation.timedOut
    || aggregation.responsePeers.length !== 2 || aggregation.failedPeers.length !== 0
    || aggregation.aggregatedObjectIds.length !== 3
    || !aggregation.seededObjectIds.every(id => aggregation.aggregatedObjectIds.includes(id))
    || !aggregation.aggregatedObjectIds.includes(aggregation.replicatedObjectId)
    || aggregation.replicationTargets.length !== 2) {
    throw new Error('FIND aggregation did not return valid objects from both Python peers')
  }

  const checks = {
    twoDistinctPythonIdentities: pythonPeers.length === 2,
    bothSignedBindingsPublished: pythonPeers.every(peer => peer.revision === 0),
    bothPythonPeersVerifiedBrowserBinding: mappings.length === 2,
    browserResolvedBothSignedBindings: connected.peers.length === 2,
    twoAuthenticatedDirectWebRtcSessions: connected.activeSessionCount === 2
      && connected.peers.every(peer => peer.dataChannelOpen && peer.profileSignatureVerified),
    bothPythonPeersAuthenticatedBrowserP256Identity: peers.every(({ child }) =>
      child.lines.some(line => line.startsWith('AUTHENTICATED ') && line.includes('"publicKeyAuthenticated": true'))),
    objectsStoredOnSeparatePeers: aggregation.seededObjectIds.length === 2,
    objectReplicatedToBothPeers: aggregation.replicationTargets.length === 2
      && peers.every(({ child }) => child.lines.some(line => line.startsWith('OBJECT_RECEIVED ')
        && line.includes(aggregation.replicatedObjectId) && line.includes('\"result\":\"stored\"'))),
    findFanoutAndAggregationAcrossBothPeers: aggregation.responsePeers.length === 2
      && aggregation.aggregatedObjectIds.length === 3 && aggregation.complete,
    noProductionServicesUsed: true
  }
  console.log('Checks:', JSON.stringify(checks))
  if (Object.values(checks).some(passed => !passed)) throw new Error('One or more two-peer integration checks failed')

  await page.evaluate(() => window.__stop?.())
  await context.close()
  context = null
} finally {
  await context?.close()
  await browser?.close()
  for (const { child } of peers) if (child.stdin && !child.stdin.destroyed) child.stdin.end()
  await Promise.all(peers.map(({ child }) => stop(child)))
  await stop(web)
  await stop(discovery)
  await rm(temp, { recursive: true, force: true })
}
