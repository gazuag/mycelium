export const MAX_PAYLOAD_BYTES = 1024
export const APP_PROTOCOL = '/browser-browser-relay-direct-poc/1.0.0'
export const OPERATION_TIMEOUT_MS = 15_000

export function assertDirectConnection(connection) {
  const remoteAddr = connection.remoteAddr.toString()
  const result = {
    direct: connection.direct,
    limits: connection.limits ?? null,
    remoteAddr
  }
  const failures = []

  if (connection.direct !== true) {
    failures.push(`direct is ${String(connection.direct)}`)
  }
  if (connection.limits != null) {
    failures.push('connection has relay limits')
  }
  // The WebRTC address can retain its circuit-relay signaling prefix.
  // Require a WebRTC transport address; direct/limits classify the actual
  // libp2p data connection, and ICE stats verify the selected candidate pair.
  if (!remoteAddr.includes('/webrtc/p2p/')) {
    failures.push('remote address is not a WebRTC transport address')
  }
  if (failures.length > 0) {
    throw new Error(`Application guard refused connection (${failures.join('; ')}); libp2p=${JSON.stringify(result)}`)
  }

  return result
}

export async function inspectIce(peerConnections) {
  const candidates = []

  for (const peerConnection of peerConnections) {
    if (peerConnection.connectionState !== 'connected' || peerConnection.iceConnectionState !== 'connected') {
      continue
    }
    const report = await peerConnection.getStats()
    const stats = [...report.values()]
    const byId = new Map(stats.map(stat => [stat.id, stat]))
    const transports = stats.filter(stat => stat.type === 'transport' && stat.selectedCandidatePairId != null)
    let pairs = transports
      .map(transport => byId.get(transport.selectedCandidatePairId))
      .filter(pair => pair?.type === 'candidate-pair' && pair.state === 'succeeded')

    if (pairs.length === 0) {
      pairs = stats.filter(stat =>
        stat.type === 'candidate-pair' &&
        stat.state === 'succeeded' &&
        (stat.selected === true || stat.nominated === true)
      )
    }

    for (const pair of pairs) {
      const local = byId.get(pair.localCandidateId)
      const remote = byId.get(pair.remoteCandidateId)
      if (local == null || remote == null) continue
      candidates.push({
        localCandidateType: local.candidateType,
        remoteCandidateType: remote.candidateType,
        protocol: pair.protocol ?? local.protocol ?? remote.protocol ?? 'unknown',
        state: pair.state,
        currentRoundTripTime: pair.currentRoundTripTime ?? null,
        bytesSent: pair.bytesSent ?? null,
        bytesReceived: pair.bytesReceived ?? null
      })
    }
  }

  const evidence = candidates.at(-1)
  if (evidence == null) {
    throw new Error('ICE guard refused application stream: selected, succeeded candidate pair is not verifiable')
  }
  if (evidence.localCandidateType == null || evidence.remoteCandidateType == null) {
    throw new Error('ICE guard refused application stream: candidate types are unavailable')
  }
  if (evidence.localCandidateType === 'relay' || evidence.remoteCandidateType === 'relay') {
    throw new Error('ICE guard refused application stream: selected ICE candidate is relay')
  }

  return evidence
}

export function encodePayload(value) {
  const bytes = new TextEncoder().encode(value)
  if (bytes.byteLength > MAX_PAYLOAD_BYTES) {
    throw new Error(`Payload exceeds ${MAX_PAYLOAD_BYTES} bytes`)
  }
  return bytes
}

export async function writePayload(stream, bytes) {
  const drained = new Promise(resolve => {
    stream.addEventListener('drain', resolve, { once: true })
  })
  const accepted = stream.send(bytes)
  if (!accepted) await drained
  await stream.close()
}

export async function readPayload(stream) {
  const chunks = []
  let total = 0

  for await (const chunk of stream) {
    const bytes = chunk.subarray()
    total += bytes.byteLength
    if (total > MAX_PAYLOAD_BYTES) {
      throw new Error(`Received payload exceeds ${MAX_PAYLOAD_BYTES} bytes`)
    }
    chunks.push(bytes)
  }

  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

export async function withTimeout(promise, message, timeoutMs = OPERATION_TIMEOUT_MS) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}
