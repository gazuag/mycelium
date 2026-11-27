import { identify } from '@libp2p/identify'
import { webRTCDirect } from '@libp2p/webrtc'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'
import { deriveFingerprint, importPrivateKey, signStringWithKey, verifySignedString } from '/src/crypto/identity.ts'
import { buildPacket, canonicalize } from '/src/p2p/protocol.ts'

const output = document.querySelector('#result')
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const maxFrameBytes = 1024 * 1024

function frame(payload) {
  const result = new Uint8Array(4 + payload.byteLength)
  new DataView(result.buffer).setUint32(0, payload.byteLength, false)
  result.set(payload, 4)
  return result
}

function createPacketReader(stream) {
  let buffer = new Uint8Array(0)
  const queue = []
  const waiters = []
  let closed = false
  let failure
  function fail(error) {
    failure = error
    closed = true
    while (waiters.length) waiters.shift().reject(error)
  }
  function dispatch(packet) {
    const index = waiters.findIndex((waiter) => waiter.type === packet.type)
    if (index >= 0) waiters.splice(index, 1)[0].resolve(packet)
    else queue.push(packet)
  }
  stream.addEventListener('message', (event) => {
    try {
      const chunk = event.data instanceof Uint8Array ? event.data : event.data.subarray()
      const combined = new Uint8Array(buffer.byteLength + chunk.byteLength)
      combined.set(buffer)
      combined.set(chunk, buffer.byteLength)
      buffer = combined
      let offset = 0
      while (buffer.byteLength - offset >= 4) {
        const length = new DataView(buffer.buffer, buffer.byteOffset + offset, 4).getUint32(0, false)
        if (!length || length > maxFrameBytes) throw new Error(`invalid frame length ${length}`)
        const end = offset + 4 + length
        if (end > buffer.byteLength) break
        dispatch(JSON.parse(decoder.decode(buffer.subarray(offset + 4, end))))
        offset = end
      }
      buffer = buffer.slice(offset)
    } catch (error) { fail(error) }
  })
  stream.addEventListener('close', () => fail(new Error('peer stream closed unexpectedly')))
  return {
    next(type, timeoutMs = 20000) {
      const index = queue.findIndex((packet) => packet.type === type)
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0])
      if (failure) return Promise.reject(failure)
      if (closed) return Promise.reject(new Error('peer stream is closed'))
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve, reject }
        waiters.push(waiter)
        const timeout = setTimeout(() => {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          reject(new Error(`timed out waiting for ${type}`))
        }, timeoutMs)
        const originalResolve = waiter.resolve
        const originalReject = waiter.reject
        waiter.resolve = (value) => { clearTimeout(timeout); originalResolve(value) }
        waiter.reject = (error) => { clearTimeout(timeout); originalReject(error) }
      })
    }
  }
}

async function main() {
  let node
  let connection
  let stream
  try {
    const address = window.TEST_ADDRESS
    const identity = window.TEST_IDENTITY
    const privateKey = await importPrivateKey(identity.privateKey)
    node = await createLibp2p({
      transports: [webRTCDirect()],
      services: { identify: identify() },
      connectionGater: { denyDialMultiaddr: (value) => !value.toString().includes('/webrtc-direct/') }
    })
    await node.start()
    connection = await node.dial(multiaddr(address), { signal: AbortSignal.timeout(45000) })
    if (connection.direct !== true || connection.limits != null) throw new Error('connection is not direct and unlimited')
    if (!connection.remoteAddr.toString().includes('/webrtc-direct/')) throw new Error('unexpected transport address')
    stream = await connection.newStream('/mycelium/peer-session/1.0.0', { signal: AbortSignal.timeout(15000) })
    const reader = createPacketReader(stream)

    const pythonProfilePacket = await reader.next('PROFILE_UPDATE')
    const pythonProfile = pythonProfilePacket.payload.profile
    const unsignedPythonPacket = { ...pythonProfilePacket }
    delete unsignedPythonPacket.signature
    const pythonSignatureValid = await verifySignedString(
      pythonProfile.publicKey, canonicalize(unsignedPythonPacket), pythonProfilePacket.signature
    )
    if (!pythonSignatureValid) throw new Error('Python PROFILE_UPDATE signature did not verify')
    if (pythonProfile.author !== await deriveFingerprint(pythonProfile.publicKey)) throw new Error('Python profile fingerprint mismatch')

    await reader.next('PROFILE_REQUEST')
    const profile = {
      author: identity.fingerprint,
      publicKey: identity.publicKey,
      sequence: 1,
      displayName: 'Browser Direct Test',
      bio: 'Signed browser-to-Python peer handshake',
      following: false,
      timestamp: new Date().toISOString()
    }
    const packet = await buildPacket(
      identity.fingerprint,
      null,
      'PROFILE_UPDATE',
      { profile },
      async (unsigned) => signStringWithKey(privateKey, canonicalize(unsigned))
    )
    if (!stream.send(frame(encoder.encode(JSON.stringify(packet))))) throw new Error('stream backpressured')

    await reader.next('POST_REQUEST', 20000)
    window.__result = {
      ok: true,
      direct: connection.direct,
      remotePeer: connection.remotePeer.toString(),
      remoteAddr: connection.remoteAddr.toString(),
      pythonProfileSignatureVerified: pythonSignatureValid,
      browserProfileSent: true,
      expectedAuthenticatedFingerprint: identity.fingerprint,
      packetType: packet.type
    }
    output.textContent = JSON.stringify(window.__result, null, 2)
  } catch (error) {
    window.__result = { ok: false, error: error.stack || error.message }
    output.textContent = JSON.stringify(window.__result, null, 2)
  } finally {
    try { await stream?.close() } catch {}
    try { await connection?.close() } catch {}
    try { await node?.stop() } catch {}
  }
}
main()
