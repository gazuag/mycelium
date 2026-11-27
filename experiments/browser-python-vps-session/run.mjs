import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const vite = join(root, 'node_modules/.bin/vite')
const remoteLog = '/home/ig/mycelium-libp2p-test/peer.log'
const lookupFile = '/home/ig/mycelium-libp2p-test/state-public/lookup.json'

function ssh(command) {
  return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'strato', command], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function remotePeer() {
  const line = ssh(`grep '^READY ' ${remoteLog} | tail -1`)
  if (!line.startsWith('READY ')) throw new Error('The Strato test peer has not published a READY record')
  return JSON.parse(line.slice('READY '.length))
}

function waitRemote(prefix, fingerprint, timeoutMs = 30000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const log = ssh(`tail -n 160 ${remoteLog}`)
    const line = log.split(/\r?\n/).reverse().find((entry) =>
      entry.startsWith(prefix + ' ') && entry.includes(fingerprint)
    )
    if (line) return JSON.parse(line.slice(prefix.length + 1))
    if (log.includes('Signalling unavailable') || log.includes('Traceback')) {
      // Keep polling; transient WSS reconnects are handled by the peer.
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
  }
  throw new Error(`Timed out waiting for ${prefix} for ${fingerprint}; remote log tail:\n${ssh(`tail -n 50 ${remoteLog}`)}`)
}

function waitRemoteCount(prefix, fingerprint, count, timeoutMs = 30000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const log = ssh(`tail -n 220 ${remoteLog}`)
    const matches = log.split(/\r?\n/).filter((entry) =>
      entry.startsWith(prefix + ' ') && entry.includes(fingerprint)
    )
    if (matches.length >= count) return matches.slice(-1).map((line) => JSON.parse(line.slice(prefix.length + 1)))[0]
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
  }
  throw new Error(`Timed out waiting for ${count} ${prefix} events for ${fingerprint}; remote log tail:\n${ssh(`tail -n 60 ${remoteLog}`)}`)
}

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
  let pending = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    const parts = (pending + chunk).split(/\r?\n/)
    pending = parts.pop() ?? ''
    child.lines.push(...parts)
  })
}

function waitLine(child, predicate, timeoutMs, label) {
  const existing = child.lines.find(predicate)
  if (existing !== undefined) return Promise.resolve(existing)
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}: ${child.lines.join('\n')}`)), timeoutMs)
    const check = () => {
      const line = child.lines.find(predicate)
      if (line !== undefined) {
        clearInterval(interval)
        clearTimeout(timer)
        resolvePromise(line)
      }
    }
    const interval = setInterval(check, 100)
    child.once('exit', (code) => {
      clearInterval(interval)
      clearTimeout(timer)
      reject(new Error(`${label} process exited with ${code}: ${child.lines.join('\n')}`))
    })
  })
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), new Promise((resolvePromise) => setTimeout(resolvePromise, 4000))])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

const pythonPeer = remotePeer()
if (!pythonPeer.addresses.some((address) => address.startsWith('/ip4/217.154.78.152/udp/32000/webrtc-direct/'))) {
  throw new Error('VPS peer has no advertised public WebRTC Direct address')
}
console.log(`Using VPS peer ${pythonPeer.peerId} (${pythonPeer.fingerprint}) at UDP ${pythonPeer.listenPort}`)

const webPort = await freePort()
const web = spawn(vite, ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
  cwd: root, stdio: ['ignore', 'pipe', 'inherit']
})
attachLines(web)
let browser
try {
  await waitLine(web, (line) => line.includes(`http://127.0.0.1:${webPort}/`), 15000, 'Vite server')
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
  const context = await browser.newContext()
  const page = await context.newPage()
  page.on('console', (message) => { if (message.type() === 'error') console.error(`Browser console: ${message.text()}`) })
  page.on('pageerror', (error) => console.error(`Browser page error: ${error.message}`))
  await page.goto(`http://127.0.0.1:${webPort}/experiments/browser-python-vps-session/`, { waitUntil: 'networkidle' })

  const browserPeer = await page.evaluate((args) => window.__prepare(args), {
    discovery: 'wss://discover.unfilter.ing:8443', pythonPeer
  })
  console.log('Browser published signed identity binding:', JSON.stringify(browserPeer))
  const lookup = JSON.stringify({ fingerprint: browserPeer.fingerprint, publicKey: await page.evaluate(() => window.__vpsSession.identity.publicKey) })
  ssh(`printf '%s' '${lookup}' > ${lookupFile}`)
  const pythonMapping = waitRemote('MAPPED', browserPeer.fingerprint)
  console.log('Python verified browser transport mapping:', JSON.stringify(pythonMapping))
  if (!Object.values(pythonMapping.peerMappings).includes(browserPeer.fingerprint)) {
    throw new Error('Python did not map the browser transport Peer ID to its Mycelium fingerprint')
  }

  const browserSession = await page.evaluate(() => window.__connect())
  console.log('Production browser peer-session adapter result:', JSON.stringify(browserSession))
  const pythonAuthentication = waitRemoteCount('AUTHENTICATION_EVENT', browserPeer.fingerprint, 1)
  console.log('Python P-256 authentication result:', JSON.stringify(pythonAuthentication))

  const reconnectedSession = await page.evaluate(() => window.__connect())
  console.log('Reconnected browser/VPS session:', JSON.stringify(reconnectedSession))
  const pythonReauthentication = waitRemoteCount('AUTHENTICATION_EVENT', browserPeer.fingerprint, 2)
  console.log('Python re-authentication result:', JSON.stringify(pythonReauthentication))

  const checks = {
    browserBindingPublished: browserPeer.revision === 0,
    pythonBindingPublishedOnPublicVps: pythonPeer.addresses.some((address) => address.includes('/webrtc-direct/')),
    pythonVerifiedBrowserTransportBinding: Object.values(pythonMapping.peerMappings).includes(browserPeer.fingerprint),
    browserVerifiedPythonSignedBinding: browserSession.pythonTransportPeerId === pythonPeer.peerId,
    publicWebRtcDirectSession: browserSession.directSessionEstablished === true && browserSession.remoteAddress.includes('/ip4/217.154.78.152/udp/32000/webrtc-direct/'),
    browserVerifiedPythonP256Profile: browserSession.pythonProfileSignatureVerified === true,
    pythonVerifiedBrowserP256Profile: pythonAuthentication.publicKey === browserPeer.publicKey && pythonAuthentication.fingerprint === browserPeer.fingerprint,
    authenticatedApplicationPacketExchange: browserSession.authenticatedPacketExchange === true,
    samePeerPairReconnected: reconnectedSession.directSessionEstablished === true
      && reconnectedSession.pythonProfileSignatureVerified === true
      && pythonReauthentication.fingerprint === browserPeer.fingerprint
  }
  console.log('Checks:', JSON.stringify(checks))
  if (Object.values(checks).some((passed) => !passed)) throw new Error('One or more public VPS session checks failed')

  await page.evaluate(() => window.__stop())
  await context.close()
} finally {
  await browser?.close()
  await stop(web)
}
