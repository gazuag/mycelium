import '../styles.css'

import { webRTCDirect } from '@libp2p/webrtc'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'

const protocol = '/mycelium-interop-test/1.0.0'
const reverseProtocol = '/mycelium-interop-reverse/1.0.0'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const maxMessageBytes = 1024 * 1024

const startButton = document.querySelector('#start-peer')
const connectButton = document.querySelector('#connect')
const peerStatus = document.querySelector('#peer-status')
const allowPrivateInput = document.querySelector('#allow-private')
const localPeerId = document.querySelector('#local-peer-id')
const addressInput = document.querySelector('#python-address')
const versionSelect = document.querySelector('#dialer-version')
const payloadInput = document.querySelector('#payload')
const result = document.querySelector('#result')
const logElement = document.querySelector('#log')

let node
let allowPrivateTargets = false
let pendingReverseExchange

function log(message, detail) {
  const suffix = detail == null ? '' : ` ${JSON.stringify(detail)}`
  const line = `${new Date().toISOString()} ${message}${suffix}`
  logElement.textContent += `${line}\n`
  console.info(line)
}

function setResult(value) {
  result.textContent = JSON.stringify(value, null, 2)
}

function waitForResponse(stream, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let settled = false
    const timeout = setTimeout(() => {
      finish(new Error(`Timed out waiting for the echo response after ${timeoutMs} ms`))
    }, timeoutMs)

    function finish(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      stream.removeEventListener('message', onMessage)
      stream.removeEventListener('end', onEnd)
      stream.removeEventListener('message:error', onMessageError)
      stream.removeEventListener('close', onClose)
      if (error != null) reject(error)
      else resolve(value)
    }

    function onMessage(event) {
      const data = event.data instanceof Uint8Array ? event.data : event.data.subarray()
      chunks.push(data)
      const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
      if (total > maxMessageBytes) {
        finish(new Error(`Response exceeded ${maxMessageBytes} bytes`))
      }
    }

    function onEnd() {
      const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
      const bytes = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
      }
      try {
        finish(undefined, JSON.parse(decoder.decode(bytes)))
      } catch (error) {
        finish(new Error(`Could not decode Python response: ${error.message}`))
      }
    }

    function onMessageError(event) {
      finish(event.detail ?? new Error('Stream message error'))
    }

    function onClose() {
      finish(new Error('Stream closed before the response completed'))
    }

    stream.addEventListener('message', onMessage)
    stream.addEventListener('end', onEnd)
    stream.addEventListener('message:error', onMessageError)
    stream.addEventListener('close', onClose)
  })
}

function readJsonLine(stream, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const timeout = setTimeout(() => {
      finish(new Error(`Timed out waiting for a reverse-stream message after ${timeoutMs} ms`))
    }, timeoutMs)

    function finish(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      stream.removeEventListener('message', onMessage)
      stream.removeEventListener('end', onEnd)
      stream.removeEventListener('close', onClose)
      if (error != null) reject(error)
      else resolve(value)
    }

    function onMessage(event) {
      const chunk = event.data instanceof Uint8Array ? event.data : event.data.subarray()
      total += chunk.byteLength
      if (total > maxMessageBytes + 1) {
        finish(new Error(`Reverse-stream message exceeded ${maxMessageBytes} bytes`))
        return
      }
      chunks.push(chunk)
      const bytes = new Uint8Array(total)
      let offset = 0
      for (const part of chunks) {
        bytes.set(part, offset)
        offset += part.byteLength
      }
      const newlineIndex = bytes.indexOf(10)
      if (newlineIndex < 0) return
      if (newlineIndex + 1 !== bytes.byteLength) {
        finish(new Error('Unexpected trailing data after the reverse-stream message'))
        return
      }
      let message
      try {
        message = JSON.parse(decoder.decode(bytes.subarray(0, newlineIndex)))
      } catch (error) {
        finish(new Error(`Could not decode reverse-stream message: ${error.message}`))
        return
      }
      if (message == null || typeof message !== 'object' || Array.isArray(message)) {
        finish(new Error('Reverse-stream message must be a JSON object'))
        return
      }
      finish(undefined, message)
    }

    function onEnd() {
      finish(new Error('Python closed the reverse stream before sending a complete message'))
    }

    function onClose() {
      finish(new Error('Python closed the reverse stream before the exchange completed'))
    }

    stream.addEventListener('message', onMessage)
    stream.addEventListener('end', onEnd)
    stream.addEventListener('close', onClose)
  })
}

function createReverseExchangeWaiter(expectedPeerId, expectedConnectionId, timeoutMs) {
  let resolvePromise
  let rejectPromise
  let settled = false
  let timeout
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  const waiter = {
    expectedPeerId,
    expectedConnectionId,
    resolve(value) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (pendingReverseExchange === waiter) pendingReverseExchange = undefined
      resolvePromise(value)
    },
    reject(error) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (pendingReverseExchange === waiter) pendingReverseExchange = undefined
      rejectPromise(error)
    }
  }
  timeout = setTimeout(() => {
    waiter.reject(
      new Error(`Timed out waiting for Python to open ${reverseProtocol} after ${timeoutMs} ms`)
    )
  }, timeoutMs)
  pendingReverseExchange = waiter
  return {
    promise,
    cancel() {
      waiter.reject(new Error('Connection attempt ended before the reverse exchange completed'))
    }
  }
}

async function handlePythonInitiatedStream(stream, connection) {
  const remotePeer = connection.remotePeer.toString()
  const waiter = pendingReverseExchange
  log('PYTHON_STREAM_OPEN', {
    remotePeer,
    connectionId: connection.id,
    protocol: stream.protocol
  })
  try {
    if (waiter == null) {
      throw new Error('Received an unsolicited Python-initiated stream')
    }
    if (
      remotePeer !== waiter.expectedPeerId ||
      connection.id !== waiter.expectedConnectionId
    ) {
      throw new Error('Reverse stream did not use the expected authenticated connection')
    }
    const request = await readJsonLine(stream, 15000)
    log('PYTHON_STREAM_RECEIVED', { remotePeer, request })
    if (
      request.type !== 'reverse-request' ||
      typeof request.id !== 'string' ||
      typeof request.payload !== 'string' ||
      request.pythonPeerId !== remotePeer
    ) {
      throw new Error(`Unexpected Python-initiated request: ${JSON.stringify(request)}`)
    }
    const response = {
      type: 'reverse-response',
      id: request.id,
      payload: `Browser received: ${request.payload}`,
      pythonPeerId: remotePeer,
      browserPeerId: node.peerId.toString()
    }
    if (!stream.send(encoder.encode(`${JSON.stringify(response)}\n`))) {
      throw new Error('Reverse-stream response is backpressured and was not queued')
    }
    await stream.close()
    log('PYTHON_STREAM_RESPONSE_SENT', { remotePeer, response })
    const exchange = {
      status: 'passed',
      remotePeerId: remotePeer,
      connectionId: connection.id,
      protocol: stream.protocol,
      receivedPayload: request.payload,
      responsePayload: response.payload
    }
    waiter.resolve(exchange)
    log('PYTHON_STREAM_EXCHANGE_OK', exchange)
  } catch (error) {
    log('PYTHON_STREAM_FAILED', {
      remotePeer,
      error: error.stack ?? error.message
    })
    waiter?.reject(error)
    if (stream.writeStatus !== 'closed') {
      await stream.close().catch((closeError) =>
        log('PYTHON_STREAM_CLOSE_FAILED', { error: closeError.message })
      )
    }
  }
}

function currentPeerConnection() {
  return window.__webrtcDirectPeerConnections?.at(-1)
}

function getPeerConnectionState() {
  const peerConnection = currentPeerConnection()
  if (peerConnection == null) return { available: false }
  return {
    available: true,
    iceGatheringState: peerConnection.iceGatheringState,
    iceConnectionState: peerConnection.iceConnectionState,
    connectionState: peerConnection.connectionState,
    dtlsState: peerConnection.sctp?.transport?.state ?? 'not available',
    signalingState: peerConnection.signalingState
  }
}

async function getIceDiagnostics() {
  const peerConnection = currentPeerConnection()
  if (peerConnection == null) return { available: false }
  try {
    const stats = await peerConnection.getStats()
    const candidatePairs = []
    for (const report of stats.values()) {
      if (
        report.type !== 'candidate-pair' ||
        !(report.selected || (report.state === 'succeeded' && report.nominated))
      ) {
        continue
      }
      const local = stats.get(report.localCandidateId)
      const remote = stats.get(report.remoteCandidateId)
      candidatePairs.push({
        state: report.state,
        nominated: report.nominated,
        local: {
          type: local?.candidateType,
          address: local?.address ?? local?.ip,
          port: local?.port,
          protocol: local?.protocol
        },
        remote: {
          type: remote?.candidateType,
          address: remote?.address ?? remote?.ip,
          port: remote?.port,
          protocol: remote?.protocol
        },
        bytesSent: report.bytesSent,
        bytesReceived: report.bytesReceived
      })
    }
    return { ...getPeerConnectionState(), candidatePairs }
  } catch (error) {
    return {
      ...getPeerConnectionState(),
      error: error.stack ?? error.message
    }
  }
}

function classifyDialFailure() {
  const state = getPeerConnectionState()
  if (!state.available) return 'WebRTC Direct dial setup'
  if (
    state.iceConnectionState === 'failed' ||
    state.iceConnectionState === 'disconnected' ||
    state.iceConnectionState === 'checking'
  ) {
    return 'WebRTC ICE connectivity checks'
  }
  if (
    (state.iceConnectionState === 'connected' ||
      state.iceConnectionState === 'completed') &&
    state.connectionState === 'connected'
  ) {
    return 'libp2p Noise authentication or connection upgrade'
  }
  return 'WebRTC Direct negotiation or DTLS establishment'
}

window.addEventListener('webrtc-direct:state', (event) => {
  log('WEBRTC_STATE', event.detail)
})
window.addEventListener('webrtc-direct:candidate-error', (event) => {
  log('ICE_CANDIDATE_ERROR', event.detail)
})

startButton.addEventListener('click', async () => {
  startButton.disabled = true
  peerStatus.textContent = 'Starting'
  try {
    const dialerVersion = Number(versionSelect.value)
    const allowPrivate = allowPrivateInput.checked
    allowPrivateTargets = allowPrivate
    node = await createLibp2p({
      transports: [webRTCDirect({ dialerVersion })],
      ...(allowPrivate
        ? {
            connectionGater: {
              denyDialMultiaddr: (address) =>
                !address.toString().includes('/webrtc-direct/')
            }
          }
        : {})
    })
    await node.start()
    await node.handle(reverseProtocol, handlePythonInitiatedStream, {
      maxInboundStreams: 1
    })
    localPeerId.textContent = node.peerId.toString()
    peerStatus.textContent = 'Ready'
    versionSelect.disabled = true
    allowPrivateInput.disabled = true
    connectButton.disabled = false
    log('BROWSER_PEER_READY', {
      peerId: node.peerId.toString(),
      transport: 'webRTC Direct',
      reverseProtocol,
      dialerVersion,
      allowPrivateTarget: allowPrivate
    })
  } catch (error) {
    peerStatus.textContent = 'Failed to start'
    startButton.disabled = false
    versionSelect.disabled = false
    allowPrivateInput.disabled = false
    log('BROWSER_PEER_START_FAILED', { error: error.stack ?? error.message })
  }
})

connectButton.addEventListener('click', async () => {
  connectButton.disabled = true
  const rawAddress = addressInput.value.trim()
  const payload = payloadInput.value
  let connection
  let stream
  let iceDiagnostics
  let reverseWaiter
  let reverseExchange
  let echoExchange
  let stage = 'address validation'

  try {
    const target = multiaddr(rawAddress)
    if (
      !rawAddress.includes('/webrtc-direct/') ||
      !rawAddress.includes('/certhash/') ||
      !rawAddress.includes('/p2p/')
    ) {
      throw new Error('Address must include /webrtc-direct, /certhash, and /p2p')
    }
    const targetPeerId = rawAddress.match(/\/p2p\/([^/]+)/)?.[1]
    if (targetPeerId == null) {
      throw new Error('Could not read the target Peer ID from the multiaddress')
    }
    if (
      !allowPrivateTargets &&
      /\/ip4\/(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(rawAddress)
    ) {
      throw new Error(
        'Private/loopback target blocked by default; enable the local-testing checkbox only for a trusted local peer'
      )
    }

    stage = 'WebRTC Direct dial and authenticated connection'
    const dialStartedAt = performance.now()
    log('DIAL_STARTED', { address: rawAddress, targetPeerId })
    connection = await node.dial(target, { signal: AbortSignal.timeout(45000) })
    const connectionTimeMs = Math.round(performance.now() - dialStartedAt)
    const remotePeer = connection.remotePeer.toString()
    if (remotePeer !== targetPeerId) {
      throw new Error(`Authenticated Peer ID ${remotePeer} did not match address Peer ID ${targetPeerId}`)
    }
    const remoteAddress = connection.remoteAddr.toString()
    iceDiagnostics = await getIceDiagnostics()
    log('CONNECTION_OPEN', {
      connectionId: connection.id,
      remotePeer,
      remoteAddress,
      status: connection.status,
      connectionTimeMs,
      iceDiagnostics,
      transport: remoteAddress.includes('/webrtc-direct/') ? 'webRTC Direct' : 'unexpected'
    })
    setResult({
      connection: 'open',
      connectionId: connection.id,
      authenticatedRemotePeerId: remotePeer,
      remoteAddress,
      connectionTimeMs,
      iceDiagnostics,
      transport: remoteAddress.includes('/webrtc-direct/') ? 'webRTC Direct' : 'unexpected'
    })

    stage = 'stream protocol negotiation'
    stream = await node.dialProtocol(connection.remotePeer, protocol, {
      signal: AbortSignal.timeout(15000)
    })
    log('STREAM_OPEN', { protocol: stream.protocol })

    stage = 'application data exchange'
    const id = crypto.randomUUID()
    const request = encoder.encode(JSON.stringify({ type: 'echo', id, payload }))
    if (request.byteLength > maxMessageBytes) {
      throw new Error(`Request exceeded ${maxMessageBytes} bytes`)
    }
    const responsePromise = waitForResponse(stream, 15000)
    reverseWaiter = createReverseExchangeWaiter(targetPeerId, connection.id, 30000)
    const reverseOutcomePromise = reverseWaiter.promise.then(
      (value) => ({ value }),
      (error) => ({ error })
    )
    if (!stream.send(request)) {
      throw new Error('Stream is backpressured; request was not queued')
    }
    await stream.close()
    const response = await responsePromise
    if (
      response.type !== 'echo' ||
      response.id !== id ||
      response.payload !== payload ||
      response.serverPeerId !== targetPeerId ||
      response.authenticatedRemotePeerId !== node.peerId.toString()
    ) {
      throw new Error(`Unexpected Python response: ${JSON.stringify(response)}`)
    }

    echoExchange = { status: 'passed', sent: payload, received: response.payload }
    log('APPLICATION_EXCHANGE_OK', response)
    stage = 'Python-initiated reverse stream'
    const reverseOutcome = await reverseOutcomePromise
    if (reverseOutcome.error != null) {
      reverseExchange = { status: 'failed', error: reverseOutcome.error.message }
      throw reverseOutcome.error
    }
    reverseExchange = reverseOutcome.value
    log('PYTHON_INITIATED_EXCHANGE_OK', reverseExchange)
    setResult({
      connection: 'open',
      connectionId: connection.id,
      authenticatedRemotePeerId: remotePeer,
      remoteAddress,
      connectionTimeMs,
      iceDiagnostics,
      transport: 'webRTC Direct',
      streamProtocol: stream.protocol,
      browserInitiatedEcho: echoExchange,
      pythonInitiatedStream: reverseExchange,
      pythonPeerId: response.serverPeerId
    })
  } catch (error) {
    const isDialFailure = stage === 'WebRTC Direct dial and authenticated connection'
    const failedStage = isDialFailure ? classifyDialFailure() : stage
    const peerConnectionState = isDialFailure ? getPeerConnectionState() : undefined
    log('ATTEMPT_FAILED', {
      stage: failedStage,
      ...(echoExchange == null ? {} : { browserInitiatedEcho: echoExchange }),
      ...(reverseExchange == null ? {} : { pythonInitiatedStream: reverseExchange }),
      ...(peerConnectionState == null ? {} : { peerConnectionState }),
      error: error.stack ?? error.message
    })
    setResult({
      status: 'failed',
      stage: failedStage,
      ...(echoExchange == null ? {} : { browserInitiatedEcho: echoExchange }),
      ...(reverseExchange == null ? {} : { pythonInitiatedStream: reverseExchange }),
      ...(peerConnectionState == null ? {} : { peerConnectionState }),
      error: error.message,
      detail: error.stack ?? String(error)
    })
  } finally {
    reverseWaiter?.cancel()
    if (stream != null && stream.writeStatus !== 'closed') {
      await stream.close().catch((error) => log('STREAM_CLOSE_FAILED', { error: error.message }))
    }
    connectButton.disabled = false
  }
})

window.addEventListener('beforeunload', () => {
  if (node != null) {
    void node.stop()
  }
})
