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
const peerScript = join(root, 'experiments/browser-python-binding-discovery/python-peer.py')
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
      let buffer = pending.get(stream) + chunk
      const lines = buffer.split(/\r?\n/)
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
    return Promise.reject(new Error(`${label} exited before it was ready`))
  }
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}; output: ${child.lines.join('\n')}`)), timeoutMs)
    const onLine = (line) => {
      if (!matcher(line)) return
      clearTimeout(timer)
      child.off('line', onLine)
      resolvePromise(line)
    }
    child.on('line', onLine)
    child.once('exit', (code) => {
      clearTimeout(timer)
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

const temp = await mkdtemp(join(tmpdir(), 'mycelium-binding-e2e-'))
const cert = join(temp, 'cert.pem')
const key = join(temp, 'key.pem')
const database = join(temp, 'discovery.sqlite3')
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
try {
  discovery = spawn(serverPython, [serverScript], {
    cwd: join(root, 'mycelium-server'),
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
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

  peer = spawn(peerPython, [peerScript, discoveryUrl, join(temp, 'python-peer')], {
    cwd: root,
    env: { ...process.env, PYTHONPATH: join(root, 'mycelium-peer'), PYTHONUNBUFFERED: '1' },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  attachLines(peer)
  const readyLine = await waitLine(peer, (line) => line.startsWith('READY '), 45000, 'Python PeerNode binding publication')
  const pythonPeer = JSON.parse(readyLine.slice('READY '.length))
  console.log(`Python PeerNode published ${pythonPeer.peerId} at revision ${pythonPeer.revision}`)

  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--ignore-certificate-errors'] })
  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await context.newPage()
  await page.goto(`http://127.0.0.1:${webPort}/experiments/browser-python-binding-discovery/`, { waitUntil: 'networkidle' })
  const browserPeer = await page.evaluate(async ({ discovery, pythonPeer }) => {
    const identityModule = await import('/src/crypto/identity.ts')
    const bindingModule = await import('/src/crypto/transport-binding.ts')
    const discoveryModule = await import('/src/services/transport-binding-discovery.ts')
    const transportModule = await import('/src/p2p/browser-libp2p-transport.ts')

    const socket = new WebSocket(discovery)
    await new Promise((resolveOpen, rejectOpen) => {
      socket.addEventListener('open', resolveOpen, { once: true })
      socket.addEventListener('error', () => rejectOpen(new Error('Browser could not connect to isolated discovery server')), { once: true })
    })
    socket.addEventListener('message', (event) => {
      try { discoveryModule.handleTransportBindingResult(JSON.parse(String(event.data))) } catch {}
    })

    const keys = await identityModule.generateIdentityKeyPair()
    const publicKey = await identityModule.exportPublicKey(keys.publicKey)
    const privateKey = await identityModule.exportPrivateKey(keys.privateKey)
    const fingerprint = await bindingModule.transportBindingFingerprint(publicKey)
    const transport = new transportModule.BrowserLibp2pTransport({ publicKey, privateKey })
    const started = await transport.start(socket)
    const peerId = started.peerId
    const address = `/ip4/8.8.8.8/udp/41001/webrtc-direct/certhash/uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A/p2p/${peerId}`

    async function signedRecord(revision) {
      const issued = new Date(Math.floor(Date.now() / 1000) * 1000)
      const expires = new Date(issued.getTime() + 10 * 60 * 1000)
      const timestamp = (value) => value.toISOString().slice(0, 19) + 'Z'
      return bindingModule.signTransportBinding({
        domain: 'mycelium.transport-binding',
        schema_version: 1,
        network_namespace: 'mycelium:mainnet',
        mycelium_public_key: publicKey,
        mycelium_fingerprint: fingerprint,
        peer_id: peerId,
        transport_key_type: 'libp2p-ed25519',
        revision,
        issued_at: timestamp(issued),
        expires_at: timestamp(expires),
        revoked: false,
        address_leases: [{ type: 'multiaddr', address, expires_at: timestamp(expires) }]
      }, privateKey)
    }

    const revision0 = await discoveryModule.publishTransportBinding(socket, await signedRecord(0))
    const revision1 = await discoveryModule.publishTransportBinding(socket, await signedRecord(1))
    const ownRecords = await discoveryModule.getTransportBindings(socket, 'mycelium:mainnet', fingerprint)
    const pythonRecords = await discoveryModule.getTransportBindings(
      socket, 'mycelium:mainnet', pythonPeer.fingerprint
    )
    const pythonRecord = pythonRecords.find((record) => record.binding.peer_id === pythonPeer.peerId)
    const ownRecord = ownRecords.find((record) => record.binding.peer_id === peerId)
    window.__bindingSocket = socket
    window.__bindingTransport = transport
    return {
      fingerprint,
      peerId,
      address,
      revision0,
      revision1,
      ownRevision: ownRecord?.binding.revision,
      pythonPeerIdExpected: pythonPeer.peerId,
      pythonRecordCount: pythonRecords.length,
      pythonRecords: pythonRecords.map((record) => ({ peerId: record.binding.peer_id, fingerprint: record.binding.mycelium_fingerprint, revision: record.binding.revision })),
      pythonPeerId: pythonRecord?.binding.peer_id,
      pythonFingerprint: pythonRecord?.binding.mycelium_fingerprint,
      pythonRevision: pythonRecord?.binding.revision,
      pythonAddress: pythonRecord?.binding.address_leases[0]?.address
    }
  }, { discovery: discoveryUrl, pythonPeer }).catch((error) => { throw error })

  peer.stdin.write(`LOOKUP ${browserPeer.fingerprint}\n`)
  const lookupLine = await waitLine(peer, (line) => line.startsWith('LOOKUP '), 20000, 'Python retrieval of browser binding')
  const pythonLookup = JSON.parse(lookupLine.slice('LOOKUP '.length))

  const checks = {
    pythonPublishedRevisionOne: pythonPeer.revision === 1,
    browserPublishedRevisionOne: browserPeer.revision1 === 1 && browserPeer.ownRevision === 1,
    browserRetrievedPythonBinding: browserPeer.pythonPeerId === pythonPeer.peerId
      && browserPeer.pythonFingerprint === pythonPeer.fingerprint
      && browserPeer.pythonRevision === 1,
    pythonRetrievedBrowserBinding: pythonLookup.records === 1
      && pythonLookup.peerIds.includes(browserPeer.peerId)
      && pythonLookup.mappedFingerprints[browserPeer.peerId] === browserPeer.fingerprint,
    pythonSelectedVerifiedAddress: pythonLookup.addresses.some((address) => address.endsWith(`/p2p/${browserPeer.peerId}`))
  }
  console.log('Browser binding result:', JSON.stringify(browserPeer))
  console.log('Python lookup result:', JSON.stringify(pythonLookup))
  console.log('Checks:', JSON.stringify(checks))
  if (Object.values(checks).some((passed) => !passed)) throw new Error('One or more signed binding discovery checks failed')

  await page.evaluate(async () => {
    await window.__bindingTransport?.stop()
    window.__bindingSocket?.close()
  })
  await context.close()
} finally {
  await browser?.close()
  if (peer?.stdin && !peer.stdin.destroyed) peer.stdin.end()
  await stop(peer)
  await stop(web)
  await stop(discovery)
  await rm(temp, { recursive: true, force: true })
}
