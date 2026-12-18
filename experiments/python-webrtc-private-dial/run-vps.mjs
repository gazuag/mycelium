import { spawn, execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpsServer } from 'node:https'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const serverPython = existsSync(join(root, 'mycelium-server/.venv/bin/python'))
  ? join(root, 'mycelium-server/.venv/bin/python') : 'python3'
const serverScript = join(root, 'mycelium-server/server.py')
const peerScript = join(root, 'experiments/python-webrtc-private-dial/python-peer.py')
const vite = join(root, 'node_modules/.bin/vite')
const cloudflaredBin = process.env.CLOUDFLARED_BIN ?? 'cloudflared'
const libp2pDebug = process.env.MYCELIUM_LIBP2P_DEBUG === '1'
const namespace = process.env.MYCELIUM_TEST_NAMESPACE ?? 'mycelium:libp2p-vps-e2e'
const vpsIp = process.env.VPS_PUBLIC_IP ?? '35.208.190.107'
const allowedSourceIp = process.env.VPS_ALLOWED_SOURCE_IP ?? '82.209.182.48'
const udpPort = Number(process.env.VPS_UDP_PORT ?? 43091)
const sshAlias = process.env.VPS_SSH_ALIAS ?? 'google'
const remoteHome = process.env.VPS_REMOTE_HOME ?? '/home/joakimfannick'
const remoteStage = remoteHome + '/mycelium-shared-networking-poc-vps/python-staging-20261202'
const remotePython = remoteStage + '/venv/bin/python'
const runId = 'mycelium-private-dial-vps-' + Date.now()
const remoteApp = remoteStage + '/private-dial-app-' + runId
const remoteData = remoteStage + '/runtime-data/' + runId
const remoteLog = remoteStage + '/' + runId + '.log'
const remoteFifo = remoteStage + '/' + runId + '.fifo'
const remoteSourceArchive = remoteStage + '/' + runId + '-source.tar.gz'
const remoteScript = remoteApp + '/experiments/python-webrtc-private-dial/python-peer.py'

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

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

function remote(command, allowFailure = false) {
  const result = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', sshAlias, command], {
    encoding: 'utf8', timeout: 20_000
  })
  if (result.error) throw result.error
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`ssh ${sshAlias} failed (${result.status}): ${result.stderr}`)
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function readRemoteLog() {
  return remote(`tail -n 500 ${shellQuote(remoteLog)} 2>/dev/null || true`, true).stdout
}

async function waitRemoteLine(matcher, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const output = readRemoteLog()
    const line = output.split(/\r?\n/).find(matcher)
    if (line !== undefined) return line
    if (remotePid !== null) {
      const state = remote(`ps -p ${remotePid} -o stat= 2>/dev/null || true`, true).stdout.trim()
      if (!state || state.startsWith('Z')) {
        throw new Error(`${label}: remote Python peer exited; log:\n${output}`)
      }
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  }
  throw new Error(`Timed out waiting for ${label}; remote log:\n${readRemoteLog()}`)
}

function sendRemoteCommand(line) {
  const write = `printf '%s\\n' ${shellQuote(line)} > ${shellQuote(remoteFifo)}`
  const result = remote(`timeout 5 sh -c ${shellQuote(write)}`, true)
  if (result.status !== 0) throw new Error(`Could not send remote Python command ${line}: ${result.stderr}`)
}

async function startCloudflaredTunnel(originUrl, label, options = {}) {
  const args = ['tunnel', '--url', originUrl]
  if (options.noTlsVerify) args.push('--no-tls-verify')
  if (options.hostHeader) args.push('--http-host-header', options.hostHeader)
  const child = spawn(cloudflaredBin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  attachLines(child)
  try {
    const line = await waitLine(child, value => /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.test(value), 60_000, label)
    const url = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0]
    if (!url) throw new Error(`${label} did not report a Quick Tunnel URL`)
    await waitLine(child, value => value.includes('Registered tunnel connection'), 60_000, `${label} edge connection`)
    let lastFailure = 'DNS or edge is not ready'
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
        if (response.status < 500) return { child, url }
        lastFailure = `HTTP ${response.status}`
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : String(error)
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000))
    }
    throw new Error(`${label} public endpoint did not become reachable: ${lastFailure}`)
  } catch (error) {
    await stop(child)
    throw error
  }
}

async function startRemotePeer(temp, signalUrl) {
  const publicIp = execFileSync('curl', ['-4', '--max-time', '8', '-s', 'https://api.ipify.org'], { encoding: 'utf8' }).trim()
  if (publicIp !== allowedSourceIp) {
    throw new Error(`Current Mac public IP is ${publicIp || 'unknown'}, but the existing staging firewall rule only allows ${allowedSourceIp}. No firewall changes were made.`)
  }
  const occupied = remote(`ss -H -lun 'sport = :${udpPort}'`).stdout.trim()
  if (occupied) throw new Error(`VPS UDP port ${udpPort} is already occupied:\n${occupied}`)

  const archive = join(temp, 'private-dial-vps-source.tar.gz')
  const archived = spawnSync('tar', [
    'czf', archive, '--exclude=__pycache__', '-C', root,
    'mycelium-peer/bot', 'experiments/python-webrtc-private-dial'
  ], { encoding: 'utf8' })
  if (archived.error) throw archived.error
  if (archived.status !== 0) throw new Error(`Could not archive isolated Python source: ${archived.stderr}`)
  remote(`mkdir -m 700 -p ${shellQuote(remoteStage)}`)
  const copied = spawnSync('scp', [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', archive, `${sshAlias}:${remoteSourceArchive}`
  ], { encoding: 'utf8', timeout: 30_000 })
  if (copied.error) throw copied.error
  if (copied.status !== 0) throw new Error(`Could not copy isolated Python source to staging VPS: ${copied.stderr}`)

  const peerPath = remoteApp + '/mycelium-peer/bot/peer.py'
  const patch = `from pathlib import Path; p=Path(${JSON.stringify(peerPath)}); s=p.read_text(); assert 'mycelium:mainnet' in s; p.write_text(s.replace('mycelium:mainnet', ${JSON.stringify(namespace)}))`
  const prepare = [
    `mkdir -m 700 -p ${shellQuote(remoteStage)} ${shellQuote(remoteApp)} ${shellQuote(remoteData)}`,
    `rm -rf ${shellQuote(remoteApp + '/mycelium-peer')} ${shellQuote(remoteApp + '/experiments')}`,
    `tar xzf ${shellQuote(remoteSourceArchive)} -C ${shellQuote(remoteApp)}`,
    `${shellQuote(remotePython)} -c ${shellQuote(patch)}`,
    `rm -f ${shellQuote(remoteSourceArchive)}`
  ].join(' && ')
  remote(prepare)

  const start = [
    `rm -f ${shellQuote(remoteFifo)} ${shellQuote(remoteLog)}`,
    `mkfifo ${shellQuote(remoteFifo)}`,
    `: > ${shellQuote(remoteLog)}`,
    `( exec 3<>${shellQuote(remoteFifo)}; nohup env PYTHONPATH=${shellQuote(remoteApp + '/mycelium-peer')} PYTHONUNBUFFERED=1 MYCELIUM_NETWORK_NAMESPACE=${shellQuote(namespace)} MYCELIUM_LIBP2P_RELAY_MULTIADDR=${shellQuote(relayMultiaddr)} MYCELIUM_PRIVATE_DIAL_LISTEN_HOST=0.0.0.0 MYCELIUM_PRIVATE_DIAL_LISTEN_PORT=${udpPort} MYCELIUM_PRIVATE_DIAL_ADVERTISE_IP=${shellQuote(vpsIp)} ${shellQuote(remotePython)} ${shellQuote(remoteScript)} ${shellQuote(signalUrl)} ${shellQuote(remoteData)} < ${shellQuote(remoteFifo)} >> ${shellQuote(remoteLog)} 2>&1 & echo $!; exec 3>&- )`
  ].join(' && ')
  const started = remote(start)
  remotePid = started.stdout.trim().split(/\s+/).at(-1)
  if (!/^\d+$/.test(remotePid ?? '')) throw new Error(`Unexpected remote Python PID: ${started.stdout} ${started.stderr}`)

  const readyLine = await waitRemoteLine(line => line.startsWith('READY '), 60_000, 'staging VPS Python PeerNode publication')
  const peer = JSON.parse(readyLine.slice('READY '.length))
  const address = peer.record?.binding?.address_leases?.[0]?.address
  if (!address?.includes(`/ip4/${vpsIp}/udp/${udpPort}/webrtc-direct/`)) {
    throw new Error(`VPS Python peer did not publish its expected public WebRTC Direct address: ${address}`)
  }
  console.log(`Staging VPS Python PeerNode ready: ${peer.fingerprint} / ${peer.peerId} at ${address}`)
  return peer
}

async function stopRemotePeer() {
  if (remotePid === null) return
  const args = remote(`ps -p ${remotePid} -o args= 2>/dev/null || true`, true).stdout
  if (!args.includes(remoteScript) || !args.includes(remoteData)) {
    remotePid = null
    return
  }
  const log = readRemoteLog()
  if (log.includes('PYTHON_REVERSE_DIAL_RESULT ') && !log.includes('STOPPING')) {
    try {
      sendRemoteCommand('STOP')
      await waitRemoteLine(line => line === 'STOPPING', 15_000, 'remote Python clean-shutdown acknowledgement')
    } catch (error) {
      console.error('Remote Python graceful stop failed; terminating isolated PID:', error.message)
      remote(`kill -TERM ${remotePid}`, true)
    }
  } else {
    remote(`kill -TERM ${remotePid}`, true)
  }
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const state = remote(`ps -p ${remotePid} -o stat= 2>/dev/null || true`, true).stdout.trim()
    if (!state || state.startsWith('Z')) {
      remotePid = null
      return
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
  }
  remote(`kill -KILL ${remotePid}`, true)
  const finalState = remote(`ps -p ${remotePid} -o stat= 2>/dev/null || true`, true).stdout.trim()
  if (finalState && !finalState.startsWith('Z')) {
    throw new Error(`Isolated VPS Python peer PID ${remotePid} could not be stopped; leaving its data in place`)
  }
  remotePid = null
}

function cleanupRemoteWorkspace() {
  if (remotePid !== null) {
    console.error(`Leaving isolated VPS files because peer PID ${remotePid} may still be running`)
    return
  }
  try {
    remote(`rm -rf ${shellQuote(remoteData)} ${shellQuote(remoteLog)} ${shellQuote(remoteFifo)} ${shellQuote(remoteApp)} ${shellQuote(remoteSourceArchive)}`, true)
  } catch (error) {
    console.error('Could not remove isolated VPS workspace:', error.message)
  }
}

const temp = await mkdtemp(join(tmpdir(), 'mycelium-discovery-session-'))
const cert = join(temp, 'cert.pem')
const key = join(temp, 'key.pem')
const database = join(temp, 'discovery.sqlite3')
const serverPort = await freePort()
const webPort = await freePort()
const relayMultiaddr = process.env.MYCELIUM_TEST_RELAY_MULTIADDR
  ?? '/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie'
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
let remotePid = null
let remoteSignalUrl = ''
let discoveryTunnel
let bootstrapTunnel
let pythonPeer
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
      TRANSPORT_BINDING_NAMESPACE: namespace
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  attachLines(discovery)
  await waitLine(discovery, (line) => line.includes('Secure server started on wss://'), 20000, 'isolated discovery server')
  const discoveryUrl = `wss://localhost:${serverPort}`
  console.log('Isolated discovery server ready')
  discoveryTunnel = await startCloudflaredTunnel(
    `https://127.0.0.1:${serverPort}`,
    'private-dial-discovery-cloudflared',
    { noTlsVerify: true, hostHeader: `localhost:${serverPort}` }
  )
  remoteSignalUrl = discoveryTunnel.url.replace(/^https:/, 'wss:')
  pythonPeer = await startRemotePeer(temp, remoteSignalUrl)

  web = spawn(vite, ['--force', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  attachLines(web)
  await waitLine(web, (line) => line.includes(`http://127.0.0.1:${webPort}/`), 15000, 'Vite server')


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
    bootstrapSourceServer.listen(0, '127.0.0.1', resolveListen)
  })
  const bootstrapPort = bootstrapSourceServer.address().port
  bootstrapTunnel = await startCloudflaredTunnel(
    `https://127.0.0.1:${bootstrapPort}`,
    'private-dial-bootstrap-cloudflared',
    { noTlsVerify: true, hostHeader: `localhost:${bootstrapPort}` }
  )
  bootstrapSourceUrl = `${bootstrapTunnel.url}/bindings.json`
  console.log(`Isolated signed-binding source ready through temporary HTTPS tunnel: ${bootstrapSourceUrl}`)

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
      localStorage.debug = 'libp2p:webrtc*,libp2p:connection*,libp2p:registrar*'
    })
  }
  const page = await context.newPage()
  page.on('console', (message) => {
    const value = message.text()
    if (message.type() === 'error' || value.startsWith('MYCELIUM_')
      || (libp2pDebug && (value.startsWith('LIBP2P_') || value.startsWith('BROWSER_RELAY_STATE')
        || value.includes('libp2p:webrtc') || value.includes('libp2p:connection') || value.includes('libp2p:registrar')))) {
      console.log(`Browser console [${message.type()}]: ${value}`)
    }
  })
  page.on('pageerror', (error) => console.error(`Browser page error: ${error.message}`))
  await page.goto(`http://127.0.0.1:${webPort}/experiments/python-webrtc-private-dial/`, { waitUntil: 'networkidle' })
  await page.waitForFunction(() => typeof window.__prepare === 'function', { timeout: 15000 })
  const browserPeer = await page.evaluate(
    ({ discovery, pythonPeer, relayMultiaddr, namespace }) => window.__prepare({ discovery, pythonPeer, relayMultiaddr, namespace }),
    { discovery: discoveryUrl, pythonPeer, relayMultiaddr, namespace }
  )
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

  // Both peers now obtain the other's signed binding from the independent
  // HTTPS source. Stop discovery before either bootstrap refresh or direct dial.
  await stop(discovery)
  discovery = null
  await stop(discoveryTunnel?.child)
  discoveryTunnel = null
  sendRemoteCommand(`BOOTSTRAP ${bootstrapSourceUrl} ${browserPeer.fingerprint}`)
  const mappedLine = await waitRemoteLine((line) => line.startsWith('BOOTSTRAP_MAPPED '), 30000, 'VPS Python HTTPS bootstrap of browser binding')
  const mapped = JSON.parse(mappedLine.slice('BOOTSTRAP_MAPPED '.length))
  console.log('Python verified browser binding from HTTPS bootstrap source:', JSON.stringify(mapped))
  if (mapped.fingerprint !== browserPeer.fingerprint
    || mapped.peerMappings[browserPeer.peerId] !== browserPeer.fingerprint
    || !mapped.bootstrapCandidate) {
    throw new Error('Python did not map the browser transport Peer ID from the HTTPS bootstrap source')
  }

  const browserResult = await page.evaluate(
    ({ pythonPeer, bootstrapSource }) => window.__connect({ pythonPeer, bootstrapSource }),
    { pythonPeer, bootstrapSource: bootstrapSourceUrl }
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
    || browserResult.activeSessionCount !== 1) {
    throw new Error('Browser direct-session verification failed')
  }

  const firstAuthenticatedLine = await waitRemoteLine((line) => line.startsWith('AUTHENTICATED '), 30000, 'Python authentication of browser P-256 identity')
  const firstAuthenticated = JSON.parse(firstAuthenticatedLine.slice('AUTHENTICATED '.length))
  console.log('Python application authentication:', JSON.stringify(firstAuthenticated))
  if (firstAuthenticated.attempt !== 1 || firstAuthenticated.fingerprint !== browserPeer.fingerprint
    || !firstAuthenticated.publicKeyAuthenticated) {
    throw new Error('Python did not authenticate the browser Mycelium identity on the first session')
  }

  const identifyLine = await waitRemoteLine((line) => line.startsWith('PYTHON_IDENTIFY_STREAM_RESULT '), 30000, 'Python-initiated Identify streams to browser')
  const identifyResult = JSON.parse(identifyLine.slice('PYTHON_IDENTIFY_STREAM_RESULT '.length))
  console.log('Python-initiated Identify stream result:', JSON.stringify(identifyResult))
  if (!identifyResult.ok || identifyResult.attempts?.length !== 10
    || identifyResult.attempts.some((attempt) => attempt.bytes <= 0 || attempt.protocolCount <= 0)) {
    throw new Error('Python could not repeatedly open and complete Identify streams to the browser')
  }

  const sentObjects = await page.evaluate(() => window.__sendObjectPackets())
  console.log('Browser sent signed OBJECT_STORE and OBJECT_BATCH packets:', JSON.stringify(sentObjects))
  const storedObjectLine = await waitRemoteLine((line) => line.startsWith('OBJECT_RECEIVED ')
    && line.includes(`"objectId":"${sentObjects.objectStoreId}"`), 20000, 'Python storage of browser OBJECT_STORE')
  const storedBatchLine = await waitRemoteLine((line) => line.startsWith('OBJECT_RECEIVED ')
    && line.includes(`"objectId":"${sentObjects.objectBatchId}"`), 20000, 'Python storage of browser OBJECT_BATCH')
  const storedObject = JSON.parse(storedObjectLine.slice('OBJECT_RECEIVED '.length))
  const storedBatch = JSON.parse(storedBatchLine.slice('OBJECT_RECEIVED '.length))
  if (storedObject.result !== 'stored' || !storedObject.stored
    || storedBatch.result !== 'stored' || !storedBatch.stored) {
    throw new Error('Python did not validate and store the browser objects received over libp2p')
  }
  const objectTransportResult = await page.evaluate(() => window.__finishObjectTransport())
  console.log('Browser object-transport receive result:', JSON.stringify(objectTransportResult))
  const findResponseLine = await waitRemoteLine((line) => line.startsWith('FIND_RESPONSE_RECEIVED '), 20000, 'Python receipt of browser FIND_RESPONSE')
  console.log('Python received browser FIND_RESPONSE:', findResponseLine)
  if (!objectTransportResult.receivedObjectStore || !objectTransportResult.receivedObjectBatch
    || !objectTransportResult.receivedFind || !objectTransportResult.receivedFindResponse
    || !objectTransportResult.allReceivedObjectsValid) {
    throw new Error('Browser did not validate all object packet types received over libp2p')
  }

  await page.evaluate(() => window.__disconnect?.())
  const closedLine = await waitRemoteLine((line) => line.startsWith('CLOSED '), 20000, 'Python observation of browser session closure')
  console.log(`Python observed the first direct session close: ${closedLine}`)

  sendRemoteCommand('REVERSE_DIAL')
  const transportSelectionLine = await waitRemoteLine(
    (line) => line.startsWith('PRIVATE_DIAL_TRANSPORT_SELECTION '),
    20000,
    'Python private transport selection without global Swarm patch'
  )
  const transportSelection = JSON.parse(transportSelectionLine.slice('PRIVATE_DIAL_TRANSPORT_SELECTION '.length))
  console.log('Private dial transport registration:', JSON.stringify(transportSelection))
  if (!transportSelection.canDial || transportSelection.selected !== 'ExperimentalWebRTCPrivateDialer'
    || transportSelection.swarmRelayFilterUnmodified !== true) {
    throw new Error('Private dial did not use the registered transport without changing Swarm relay filtering')
  }
  const reverseDialLine = await waitRemoteLine((line) => line.startsWith('PYTHON_REVERSE_DIAL_RESULT '), 90000, 'Python private-to-private relay dial')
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
    const results = []
    for (const pc of window.__MYCELIUM_RTC_CONNECTIONS ?? []) {
      if (pc.connectionState !== 'connected') continue
      const stats = await pc.getStats()
      const reports = [...stats.values()]
      for (const pair of reports.filter((report) => report.type === 'candidate-pair'
        && report.state === 'succeeded' && (report.selected === true || report.nominated === true))) {
        const local = stats.get(pair.localCandidateId)
        const remote = stats.get(pair.remoteCandidateId)
        results.push({
          connectionState: pc.connectionState,
          localCandidateType: local?.candidateType ?? null,
          localAddress: local?.address ?? local?.ip ?? null,
          remoteCandidateType: remote?.candidateType ?? null,
          remoteAddress: remote?.address ?? remote?.ip ?? null,
          remotePort: remote?.port ?? null,
          bytesSent: pair.bytesSent ?? 0,
          bytesReceived: pair.bytesReceived ?? 0
        })
      }
    }
    return results
  })
  console.log('Reverse WebRTC selected ICE candidate pairs:', JSON.stringify(iceDiagnostics))
  const directIcePair = iceDiagnostics.find((pair) => pair.remoteAddress === vpsIp
    && pair.remoteCandidateType !== 'relay')
  if (!directIcePair) {
    throw new Error(`Reverse WebRTC did not expose a selected direct ICE pair to VPS ${vpsIp}: ${JSON.stringify(iceDiagnostics)}`)
  }

  const reverseObjects = await page.evaluate(() => window.__sendObjectPackets())
  const reverseStoredLine = await waitRemoteLine((line) => line.startsWith('OBJECT_RECEIVED ')
    && line.includes(`\"objectId\":\"${reverseObjects.objectStoreId}\"`), 20000, 'Python storage over reverse private WebRTC session')
  const reverseStored = JSON.parse(reverseStoredLine.slice('OBJECT_RECEIVED '.length))
  if (reverseStored.result !== 'stored' || !reverseStored.stored) {
    throw new Error('Python did not store a signed object over the reverse private WebRTC session')
  }
  const reverseObjectResult = await page.evaluate(() => window.__finishObjectTransport())
  const reverseFindResponseLine = await waitRemoteLine((line) => line.startsWith('FIND_RESPONSE_RECEIVED ')
    && line.includes(`\"objectId\":\"${reverseObjects.objectBatchId}\"`), 20000, 'Python receipt of reverse-session FIND_RESPONSE')
  if (!reverseObjectResult.receivedObjectStore || !reverseObjectResult.receivedObjectBatch
    || !reverseObjectResult.receivedFind || !reverseObjectResult.receivedFindResponse
    || !reverseObjectResult.allReceivedObjectsValid
    || !reverseFindResponseLine.startsWith('FIND_RESPONSE_RECEIVED ')) {
    throw new Error('Signed object/FIND round-trip failed over the reverse private WebRTC session')
  }

  sendRemoteCommand('STOP')
  const stopLine = await waitRemoteLine((line) => line === 'STOPPING', 20000, 'Python peer stop acknowledgement')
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
    asymmetricDirectDialerSelection: browserResult.browserShouldInitiate === true
      && mapped.pythonCanDialBrowser === false,
    cleanSessionClose: closedLine.startsWith('CLOSED ')
      && stopLine === 'STOPPING',
    privateDialAvoidsGlobalSwarmPatch: transportSelection.swarmRelayFilterUnmodified === true
      && transportSelection.selected === 'ExperimentalWebRTCPrivateDialer',
    pythonPrivateRelayDial: reverseDialResult.ok === true,
    browserAcceptedIncomingPrivateSession: incomingResult.managerDataChannelOpen === true,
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
  await stopRemotePeer()
} catch (error) {
  console.error(`VPS Python peer log:\n${readRemoteLog()}`)
  throw error
} finally {
  await stopRemotePeer().catch(error => console.error('VPS Python cleanup failed:', error.message))
  await stop(discoveryTunnel?.child)
  await stop(bootstrapTunnel?.child)
  await context?.close()
  await browser?.close()
  await stop(web)
  await stop(discovery)
  if (bootstrapSourceServer) {
    await new Promise((resolveClose) => bootstrapSourceServer.close(resolveClose))
    bootstrapSourceServer = null
  }
  cleanupRemoteWorkspace()
  await rm(temp, { recursive: true, force: true })
}
