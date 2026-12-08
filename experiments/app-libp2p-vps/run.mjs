import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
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
const vpsIp = process.env.VPS_PUBLIC_IP ?? '35.208.190.107'
const testNamespace = 'mycelium:libp2p-vps-e2e'
const allowedSourceIp = process.env.VPS_ALLOWED_SOURCE_IP ?? '82.209.182.48'
const udpPort = Number(process.env.VPS_UDP_PORT ?? 43091)
const relayMultiaddr = process.env.VPS_TEST_RELAY_MULTIADDR?.trim() ?? ''
const remoteRoot = '$HOME/mycelium-shared-networking-poc-vps'
const remoteNode = '$HOME/.local/opt/node-v22.23.5-linux-x64/bin/node'
const runId = `mycelium-app-${Date.now()}`
const remoteScript = `$HOME/mycelium-shared-networking-poc-vps/node/${runId}.mjs`
const remoteScriptScp = `~/mycelium-shared-networking-poc-vps/node/${runId}.mjs`
const remoteData = `$HOME/mycelium-shared-networking-poc-vps/runtime-data/${runId}`
const remoteLog = `$HOME/mycelium-shared-networking-poc-vps/${runId}.log`

let peerPid = null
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
let discoveryTunnel = null
let appTunnel = null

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

function remote(command, allowFailure = false) {
  const result = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'google', command], {
    encoding: 'utf8',
    timeout: 20_000
  })
  if (result.error) throw result.error
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`ssh google failed (${result.status}): ${result.stderr}`)
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function readRemoteLog() {
  return remote(`tail -n 500 "${remoteLog}" 2>/dev/null || true`, true).stdout
}

async function waitRemoteLog(pattern, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const output = readRemoteLog()
    const match = output.match(pattern)
    if (match) return { value: match[1], output }
    if (peerPid != null) {
      const state = remote(`ps -p ${peerPid} -o stat=,args= 2>/dev/null || true`, true).stdout.trim()
      if (!state || state.startsWith('Z')) throw new Error(`VPS peer exited before readiness:\n${output}`)
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  }
  throw new Error(`Timed out waiting for VPS log ${pattern}:\n${readRemoteLog()}`)
}

async function startRemotePeer() {
  if (peerPid != null) throw new Error('VPS peer is already tracked as running')
  const port = remote(`ss -H -lun 'sport = :${udpPort}'`)
  if (port.stdout.trim()) throw new Error(`VPS UDP port ${udpPort} is already occupied:\n${port.stdout}`)
  const start = [
    `cd "${remoteRoot}" || exit 1`,
    `export PATH="$HOME/.local/opt/node-v22.23.5-linux-x64/bin:$PATH"`,
    `export DATA_DIR="${remoteData}"`,
    'export P2P_HOST=0.0.0.0',
    `export MYCELIUM_NETWORK_NAMESPACE=${testNamespace}`,
    `export P2P_UDP_PORT=${udpPort}`,
    `export P2P_ADVERTISE_IP=${vpsIp}`,
    `: >"${remoteLog}"`,
    `nohup "${remoteNode}" "${remoteScript}" >>"${remoteLog}" 2>&1 </dev/null & echo $!`
  ].join('; ')
  const started = remote(start)
  peerPid = started.stdout.trim().split(/\s+/).at(-1)
  assert.match(peerPid, /^\d+$/, `unexpected VPS peer PID: ${started.stdout}`)
  const ready = await waitRemoteLog(/^READY_PEER_ID=(\S+)$/m)
  peerId = ready.value
  const readyCount = await waitRemoteLog(/^READY_OBJECT_COUNT=(\d+)$/m)
  peerObjectCount = Number(readyCount.value)
  peerFingerprint = readRemoteLog().match(/^READY_FINGERPRINT=(\S+)$/m)?.[1]
  const bindingJson = readRemoteLog().match(/^READY_BINDING_JSON=(\{.*\})$/m)?.[1]
  assert.ok(peerFingerprint, 'VPS peer did not report its Mycelium fingerprint')
  assert.ok(bindingJson, 'VPS peer did not report its signed transport binding')
  peerBinding = JSON.parse(bindingJson)
  assert.equal(peerBinding.binding.peer_id, peerId)
  assert.equal(peerBinding.binding.mycelium_fingerprint, peerFingerprint)
  const address = peerBinding.binding.address_leases[0]?.address
  assert.ok(address?.includes(`/ip4/${vpsIp}/udp/${udpPort}/webrtc-direct/`), 'VPS peer did not advertise its expected public WebRTC Direct address')
  console.log(`VPS peer ready: ${peerFingerprint} / ${peerId}`)
  return { peerId, fingerprint: peerFingerprint, binding: peerBinding }
}

async function stopRemotePeer() {
  if (peerPid == null) return
  const args = remote(`ps -p ${peerPid} -o args= 2>/dev/null || true`, true).stdout
  if (args.includes(remoteScript.split('/').at(-1))) {
    remote(`kill -TERM ${peerPid}`, true)
    await waitRemoteLog(/^STOPPED$/m, 20_000)
  }
  peerPid = null
}

async function crashRemotePeer() {
  if (peerPid == null) throw new Error('VPS peer is not tracked as running')
  const args = remote(`ps -p ${peerPid} -o args= 2>/dev/null || true`, true).stdout
  if (!args.includes(remoteScript.split('/').at(-1))) {
    throw new Error('Refusing to crash a VPS process that is not the isolated Mycelium test peer')
  }
  remote(`kill -KILL ${peerPid}`)
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const state = remote(`ps -p ${peerPid} -o stat= 2>/dev/null || true`, true).stdout.trim()
    if (!state || state.startsWith('Z')) {
      peerPid = null
      return
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 200))
  }
  throw new Error('VPS test peer did not exit after SIGKILL')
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

async function startCloudflaredTunnel(originUrl, label, options = {}) {
  const args = ['tunnel', '--url', originUrl]
  if (options.noTlsVerify) args.push('--no-tls-verify')
  if (options.hostHeader) args.push('--http-host-header', options.hostHeader)
  const child = spawn(cloudflaredBin, args, {
    stdio: ['ignore', 'pipe', 'pipe']
  })
  attachLines(child, label)
  try {
    const line = await waitLine(child, value => /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.test(value), 60_000, label)
    const url = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0]
    if (!url) throw new Error(label + ' did not report a quick-tunnel URL')
    await waitLine(child, value => value.includes('Registered tunnel connection'), 60_000, label + ' edge connection')
    let lastFailure = 'DNS or edge is not ready'
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
        if (response.status < 500) {
          console.log(label + ' public endpoint ready (HTTP ' + response.status + ')')
          return { child, url }
        }
        lastFailure = 'HTTP ' + response.status
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : String(error)
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 2_000))
    }
    throw new Error(label + ' public endpoint did not become reachable: ' + lastFailure)
  } catch (error) {
    await stop(child)
    throw error
  }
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

async function sendInvalidObjectAndWaitForRejection(targetPage, peerFingerprint, content) {
  const objectId = await targetPage.evaluate(value => window.__MYCELIUM_E2E__.createLocalTestPost(value), content)
  await targetPage.evaluate(({ objectId, peerId }) =>
    window.__MYCELIUM_E2E__.sendInvalidObject(objectId, peerId), { objectId, peerId: peerFingerprint })
  await waitRemoteLog(/OBJECT_REJECTED peer=/, 20_000)
  return objectId
}

async function assertObjectAbsentFromPeer(targetPage, peerFingerprint, objectId) {
  await targetPage.evaluate(id => window.__MYCELIUM_E2E__.deleteObject(id), objectId)
  const result = await targetPage.evaluate(({ objectId, peerId }) =>
    window.__MYCELIUM_E2E__.findObject(objectId, peerId), { objectId, peerId: peerFingerprint })
  assert.equal(result.found, false, 'VPS peer returned an object with an invalid object signature')
  await waitRemoteLog(new RegExp('FIND_RESPONSE_SENT objectId=' + objectId + ' found=false'), 20_000)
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

const temp = await mkdtemp(join(tmpdir(), 'mycelium-app-libp2p-vps-'))
const cert = join(temp, 'localhost-cert.pem')
const key = join(temp, 'localhost-key.pem')
const signalPort = await freePort()
const webPort = await freePort()
const discoveryUrl = `wss://localhost:${signalPort}`
const headed = process.argv.includes('--headed')
const mobile = process.argv.includes('--mobile')
const cloudflaredBin = process.env.CLOUDFLARED_BIN ?? 'cloudflared'
let browserPeerId = null
let browserTransportPeerId = null

try {
  if (!vpsIp || !allowedSourceIp) throw new Error('Set VPS_PUBLIC_IP and VPS_ALLOWED_SOURCE_IP to the test VPS IPv4 and the Mac current public IPv4 before running this test')
  if (!existsSync(bundle)) throw new Error('VPS peer bundle is missing; run node experiments/vps-mycelium-peer/build.mjs first')
  const publicIp = spawnSync('curl', ['-4', '--max-time', '8', '-s', 'https://api.ipify.org'], { encoding: 'utf8' }).stdout.trim()
  if (publicIp !== allowedSourceIp) {
    throw new Error(`Current Mac public IP is ${publicIp || 'unknown'}, but the isolated VPS test firewall only allows ${allowedSourceIp}. No firewall changes were made.`)
  }
  const remotePort = remote(`ss -H -lun 'sport = :${udpPort}'`)
  if (remotePort.stdout.trim()) throw new Error(`VPS UDP port ${udpPort} is already occupied:\n${remotePort.stdout}`)

  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' })

  const copied = spawnSync('scp', ['-o', 'BatchMode=yes', bundle, `google:${remoteScriptScp}`], {
    encoding: 'utf8',
    timeout: 30_000
  })
  if (copied.status !== 0) throw new Error(`Could not copy isolated VPS peer bundle: ${copied.stderr}`)

  discovery = await startDiscovery(temp, signalPort)
  discoverySocket = await openDiscoverySocket(discoveryUrl)
  await startRemotePeer()
  const originalVpsIdentity = {
    fingerprint: peerFingerprint,
    publicKey: peerBinding.binding.mycelium_public_key,
    peerId,
    bindingRevision: peerBinding.binding.revision
  }
  await publishRemotePeer(peerBinding)

  if (mobile) {
    discoveryTunnel = await startCloudflaredTunnel(
      'https://127.0.0.1:' + signalPort,
      'discovery-cloudflared',
      { noTlsVerify: true, hostHeader: 'localhost:' + signalPort }
    )
    const discoverySignalUrl = discoveryTunnel.url.replace(/^https:/, 'wss:')
    const buildEnv = {
      ...process.env,
      VITE_SIGNAL_SERVER_URL: discoverySignalUrl,
      VITE_EXTRA_SIGNAL_ORIGIN: discoverySignalUrl,
      VITE_LIBP2P_RUNTIME_ENABLED: 'true',
      VITE_LIBP2P_NETWORK_NAMESPACE: testNamespace,
      VITE_LIBP2P_RELAY_MULTIADDR: relayMultiaddr
    }
    const build = spawnSync('npm', ['run', 'build'], {
      cwd: root,
      env: buildEnv,
      encoding: 'utf8',
      stdio: 'inherit',
      timeout: 180_000
    })
    if (build.error) throw build.error
    if (build.status !== 0) throw new Error('Mobile test production build failed with status ' + build.status)

    web = spawn(vite, ['preview', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
      cwd: root,
      env: buildEnv,
      stdio: ['ignore', 'pipe', 'inherit']
    })
    attachLines(web, 'vite-preview')
    await waitLine(web, line => line.includes('http://127.0.0.1:' + webPort + '/'), 20_000, 'Vite preview server')
    appTunnel = await startCloudflaredTunnel(
      'http://127.0.0.1:' + webPort,
      'app-cloudflared',
      { hostHeader: 'localhost:' + webPort }
    )
    console.log('MOBILE_TEST_APP_URL=' + appTunnel.url)
    console.log('MOBILE_TEST_DISCOVERY_URL=' + discoverySignalUrl)
    console.log('MOBILE_TEST_PEER=' + peerFingerprint + ' / ' + peerId)
    console.log('Open the app URL on your phone(s). Use the same Wi-Fi as this Mac so the temporary VPS UDP rule covers them.')
    console.log('The app uses the isolated libp2p test namespace and has no relay configured. The quick-tunnel URL is temporary; share it only with your test devices.')
    console.log('Press Enter in this terminal when finished testing.')
    process.stdin.resume()
    await once(process.stdin, 'data')
  } else {

  web = spawn(vite, ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      VITE_SIGNAL_SERVER_URL: discoveryUrl,
      VITE_LIBP2P_RELAY_MULTIADDR: relayMultiaddr,
      VITE_LIBP2P_NETWORK_NAMESPACE: testNamespace,
      VITE_LIBP2P_RUNTIME_ENABLED: 'true',
      VITE_LIBP2P_TEST_ADDRESS_POLICY: 'public',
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
  const localBindingReady = state.logs.some(line => line.includes('running with a signed local binding'))
    || directOnly
  const runtimeStarts = state.logs.filter(line => line.includes('Starting additive browser libp2p transport runtime')).length
  const legacyFallback = state.logs.some(line => line.includes('falling back to WebRTC'))
  if (!localBindingReady || runtimeStarts !== 1 || legacyFallback) {
    throw new Error(`Unexpected browser libp2p app state: ${JSON.stringify({ directOnly, localBindingReady, runtimeStarts, legacyFallback })}`)
  }
  browserTransportPeerId = state.logs.map(line => line.match(/Browser libp2p node (\S+) is running(?: in direct-dial-only mode| with a signed local binding)/)?.[1])
    .find(Boolean) ?? null
  if (!browserTransportPeerId) throw new Error('Could not read the browser transport Peer ID from app diagnostics')

  const remoteProfile = await waitRemoteLog(new RegExp(`PEER_PROFILE_AUTHENTICATED fingerprint=${browserPeerId}`), 30_000)
  const sessionOpen = await waitRemoteLog(/^SESSION_OPEN peer=.*address=/m, 30_000)
  const diagnostics = await getWebRtcDiagnostics(page)
  const directCandidatePair = diagnostics.find(pair => pair.remoteAddress === vpsIp && pair.remoteCandidateType !== 'relay')
  if (!directCandidatePair) {
    throw new Error(`Could not verify a selected non-relay ICE candidate pair to the VPS address. Stats: ${JSON.stringify(diagnostics)}`)
  }

  const firstObjectId = await sendAndFind(page, peerFingerprint, 'real internet libp2p VPS object round trip')
  const rejectedObjectId = await sendInvalidObjectAndWaitForRejection(
    page, peerFingerprint, 'real internet libp2p VPS invalid-signature rejection'
  )
  await page.reload({ waitUntil: 'domcontentloaded' })
  const reloadedPeerId = await waitForApp(page, 'browser-reloaded')
  assert.equal(reloadedPeerId, browserPeerId, 'Browser Mycelium identity changed after reload')
  await waitForPeerConnection(page, peerFingerprint)
  const afterReload = await page.evaluate(() => window.__MYCELIUM_E2E__.state())
  const afterReloadTransportPeerId = afterReload.logs
    .map(line => line.match(/Browser libp2p node (\S+) is running(?: in direct-dial-only mode| with a signed local binding)/)?.[1])
    .find(Boolean) ?? null
  assert.equal(afterReloadTransportPeerId, browserTransportPeerId, 'Browser transport Peer ID changed after reload')
  await assertObjectAbsentFromPeer(page, peerFingerprint, rejectedObjectId)
  const secondObjectId = await sendAndFind(page, peerFingerprint, 'real internet libp2p VPS post-reload round trip')

  await stopRemotePeer()
  await page.waitForFunction(peer => !window.__MYCELIUM_E2E__.state().connectedPeers.includes(peer), peerFingerprint, { timeout: 30_000 })
  await startRemotePeer()
  assert.equal(peerFingerprint, originalVpsIdentity.fingerprint, 'VPS Mycelium identity changed after graceful restart')
  assert.equal(peerBinding.binding.mycelium_public_key, originalVpsIdentity.publicKey, 'VPS Mycelium public key changed after graceful restart')
  assert.equal(peerId, originalVpsIdentity.peerId, 'VPS transport Peer ID changed after graceful restart')
  assert.ok(peerBinding.binding.revision > originalVpsIdentity.bindingRevision, 'VPS binding revision did not advance after graceful restart')
  const gracefulRestartBindingRevision = peerBinding.binding.revision
  await publishRemotePeer(peerBinding)
  await page.reload({ waitUntil: 'domcontentloaded' })
  const afterVpsRestartPeerId = await waitForApp(page, 'browser-after-vps-restart')
  assert.equal(afterVpsRestartPeerId, browserPeerId, 'Browser identity changed after VPS restart')
  await waitForPeerConnection(page, peerFingerprint)
  assert.ok(peerObjectCount >= 2, 'Peer did not reload its previously stored objects after graceful restart')
  await findStoredObject(page, peerFingerprint, firstObjectId)
  const thirdObjectId = await sendAndFind(page, peerFingerprint, 'real internet libp2p VPS graceful restart recovery round trip')

  await crashRemotePeer()
  await page.waitForFunction(peer => !window.__MYCELIUM_E2E__.state().connectedPeers.includes(peer), peerFingerprint, { timeout: 30_000 })
  await startRemotePeer()
  assert.equal(peerFingerprint, originalVpsIdentity.fingerprint, 'VPS Mycelium identity changed after abrupt crash')
  assert.equal(peerBinding.binding.mycelium_public_key, originalVpsIdentity.publicKey, 'VPS Mycelium public key changed after abrupt crash')
  assert.equal(peerId, originalVpsIdentity.peerId, 'VPS transport Peer ID changed after abrupt crash')
  assert.ok(peerBinding.binding.revision > gracefulRestartBindingRevision, 'VPS binding revision did not advance after abrupt crash')
  await publishRemotePeer(peerBinding)
  await page.reload({ waitUntil: 'domcontentloaded' })
  const afterAbruptRestartPeerId = await waitForApp(page, 'browser-after-vps-crash')
  assert.equal(afterAbruptRestartPeerId, browserPeerId, 'Browser identity changed after abrupt VPS crash')
  await waitForPeerConnection(page, peerFingerprint)
  assert.ok(peerObjectCount >= 3, 'Peer did not reload all previously stored objects after abrupt crash')
  await findStoredObject(page, peerFingerprint, firstObjectId)
  await findStoredObject(page, peerFingerprint, thirdObjectId)
  const fourthObjectId = await sendAndFind(page, peerFingerprint, 'real internet libp2p VPS abrupt crash recovery round trip')

  state = await page.evaluate(() => window.__MYCELIUM_E2E__.state())
  const finalLegacyFallback = state.logs.some(line => line.includes('falling back to WebRTC'))
  if (finalLegacyFallback) throw new Error('The browser fell back to legacy WebRTC during the VPS direct-connection test')

  console.log('APP_LIBP2P_VPS_DIRECT_PASS ' + JSON.stringify({
    browserMyceliumFingerprint: browserPeerId,
    browserTransportPeerId,
    vpsMyceliumFingerprint: peerFingerprint,
    vpsTransportPeerId: peerId,
    vpsAddress: peerBinding.binding.address_leases[0].address,
    vpsBindingRevision: peerBinding.binding.revision,
    persistedObjectCount: peerObjectCount,
    directIceCandidatePair: directCandidatePair,
    profileAuthenticatedByVps: true,
    sessionOpenedByVps: true,
    objectIds: [firstObjectId, rejectedObjectId, secondObjectId, thirdObjectId, fourthObjectId],
    invalidObjectSignatureRejected: true,
    browserReloadRecovery: true,
    gracefulVpsRestartIdentityContinuity: true,
    abruptVpsCrashIdentityContinuity: true,
    abruptCrashObjectPersistence: true,
    legacyFallback: false,
    relayConfigured: Boolean(relayMultiaddr),
    relayUsedForApplicationConnection: directCandidatePair.remoteCandidateType === 'relay',
    productionServicesUsed: false
  }))

  if (headed) {
    console.log('The browser app is open. Press Enter here to stop the isolated test.')
    process.stdin.resume()
    await once(process.stdin, 'data')
  }
  }
} catch (error) {
  if (page) {
    const state = await page.evaluate(() => window.__MYCELIUM_E2E__?.state?.()).catch(() => null)
    if (state?.logs) console.error(`Browser final logs:\n${state.logs.slice(-150).join('\n')}`)
  }
  console.error(`VPS peer log:\n${readRemoteLog()}`)
  throw error
} finally {
  await stopRemotePeer().catch(error => console.error('VPS peer cleanup failed:', error.message))
  await stop(appTunnel?.child)
  await stop(discoveryTunnel?.child)
  discoverySocket?.socket.close()
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  await stop(web)
  await stop(discovery)
  remote(`rm -rf "${remoteData}" "${remoteLog}" "${remoteScript}"`, true)
  await rm(temp, { recursive: true, force: true })
}
