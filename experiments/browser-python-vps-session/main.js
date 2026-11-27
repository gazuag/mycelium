import { BrowserLibp2pTransport } from '/src/p2p/browser-libp2p-transport.ts'
import { BrowserLibp2pPeerSessionAdapter } from '/src/p2p/libp2p-peer-session.ts'
import { buildPacket, canonicalize } from '/src/p2p/protocol.ts'
import {
  deriveFingerprint,
  exportPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair,
  importPrivateKey,
  verifySignedString
} from '/src/crypto/identity.ts'
import {
  signTransportBinding,
  transportBindingFingerprint,
  verifyTransportBinding
} from '/src/crypto/transport-binding.ts'
import {
  handleTransportBindingResult,
  publishTransportBinding
} from '/src/services/transport-binding-discovery.ts'

const output = document.querySelector('#result')
const RELAY_MULTIADDR = '/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function waitFor(promise, timeoutMs, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs))
  ])
}

async function openDiscovery(url) {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('Could not connect to public discovery service')), { once: true })
  })
  socket.addEventListener('message', (event) => {
    try { handleTransportBindingResult(JSON.parse(String(event.data))) } catch {}
  })
  return socket
}

async function sendSignedPacket(channel, identity, recipient, type, payload) {
  const privateKey = await importPrivateKey(identity.privateKey)
  const packet = await buildPacket(
    identity.fingerprint,
    recipient,
    type,
    payload,
    async (unsigned) => {
      const { signStringWithKey } = await import('/src/crypto/identity.ts')
      return signStringWithKey(privateKey, canonicalize(unsigned))
    }
  )
  channel.send(JSON.stringify(packet))
  return packet
}

window.__prepare = async ({ discovery, pythonPeer }) => {
  const keys = await generateIdentityKeyPair()
  const publicKey = await exportPublicKey(keys.publicKey)
  const privateKey = await exportPrivateKey(keys.privateKey)
  const fingerprint = await transportBindingFingerprint(publicKey)
  if (fingerprint !== await deriveFingerprint(publicKey)) throw new Error('Browser identity fingerprint mismatch')
  const identity = { publicKey, privateKey, fingerprint }
  const socket = await openDiscovery(discovery)
  const transport = new BrowserLibp2pTransport(identity)
  const started = await transport.start(socket)
  const peerId = started.peerId
  if (started.published) throw new Error('Unexpected browser direct publication without a configured relay')

  // Python uses this signed lease only to authenticate/map our incoming transport Peer ID.
  // It is private and is never dialed; the browser dials the public VPS lease instead.
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000)
  const expires = new Date(issued.getTime() + 10 * 60 * 1000)
  const timestamp = (date) => date.toISOString().slice(0, 19) + 'Z'
  const record = await signTransportBinding({
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: 'mycelium:mainnet',
    mycelium_public_key: publicKey,
    mycelium_fingerprint: fingerprint,
    peer_id: peerId,
    transport_key_type: 'libp2p-ed25519',
    revision: 0,
    issued_at: timestamp(issued),
    expires_at: timestamp(expires),
    revoked: false,
    address_leases: [{
      type: 'multiaddr',
      address: `/ip4/127.0.0.1/udp/32000/webrtc-direct/p2p/${peerId}`,
      expires_at: timestamp(expires)
    }]
  }, keys.privateKey)
  const revision = await publishTransportBinding(socket, record)
  if (revision !== 0) throw new Error(`Unexpected browser binding revision ${revision}`)

  window.__vpsSession = { identity, socket, transport, record, pythonPeer, adapter: null, channel: null }
  return { fingerprint, publicKey, peerId, revision, pythonFingerprint: pythonPeer.fingerprint, pythonPeerId: pythonPeer.peerId }
}

window.__connect = async () => {
  const state = window.__vpsSession
  if (!state) throw new Error('Browser transport has not been prepared')
  if (state.adapter) {
    await state.adapter.stop()
    state.adapter = null
    state.channel = null
  }
  const bindings = await state.transport.fetchBindingsForContacts(state.socket, [state.pythonPeer.fingerprint])
  const records = bindings.get(state.pythonPeer.fingerprint) ?? []
  const record = records.find((candidate) => candidate.binding.peer_id === state.pythonPeer.peerId)
  if (!record) throw new Error('Production binding lookup returned no VPS transport record')
  const verified = await verifyTransportBinding(record, {
    namespace: 'mycelium:mainnet',
    highestSeenRevision: -1
  })
  if (verified.binding.peer_id !== state.pythonPeer.peerId) throw new Error('Verified binding Peer ID mismatch')
  const lease = verified.binding.address_leases.find((candidate) =>
    candidate.type === 'multiaddr'
    && candidate.address.startsWith('/ip4/217.154.78.152/udp/32000/webrtc-direct/')
    && candidate.address.endsWith(`/p2p/${state.pythonPeer.peerId}`)
    && Date.parse(candidate.expires_at) > Date.now()
  )
  if (!lease) throw new Error('VPS binding has no active public WebRTC Direct lease')

  const node = state.transport.getNode()
  const adapter = new BrowserLibp2pPeerSessionAdapter(node, RELAY_MULTIADDR, { dialTimeoutMs: 45000 })
  await adapter.start(async () => { throw new Error('Unexpected inbound browser test stream') })
  state.adapter = adapter

  let resolveProfile
  let rejectProfile
  let resolvePostRequest
  let rejectPostRequest
  const pythonProfilePromise = new Promise((resolve, reject) => { resolveProfile = resolve; rejectProfile = reject })
  const postRequestPromise = new Promise((resolve, reject) => { resolvePostRequest = resolve; rejectPostRequest = reject })
  const received = []
  let responseSent = false
  let pythonProfileSignatureVerified = false
  const manager = {
    attachExternalDataChannel(expectedFingerprint, channel) {
      state.channel = channel
      channel.onmessage = (event) => {
        void (async () => {
          try {
            const packet = JSON.parse(String(event.data))
            received.push(packet.type)
            if (packet.type === 'PROFILE_UPDATE') {
              const profile = packet.payload?.profile
              const unsigned = { ...packet }
              delete unsigned.signature
              const valid = await verifySignedString(
                profile.publicKey,
                canonicalize(unsigned),
                packet.signature
              )
              if (!valid || profile.author !== await deriveFingerprint(profile.publicKey)
                || profile.author !== state.pythonPeer.fingerprint) {
                throw new Error('VPS P-256 profile signature or fingerprint did not verify')
              }
              pythonProfileSignatureVerified = true
              resolveProfile(profile)
            } else if (packet.type === 'PROFILE_REQUEST' && !responseSent) {
              responseSent = true
              const profile = {
                author: state.identity.fingerprint,
                publicKey: state.identity.publicKey,
                sequence: 1,
                displayName: 'Browser VPS Interop Test',
                bio: 'Public-network signed-binding session test',
                following: false,
                timestamp: new Date().toISOString()
              }
              await sendSignedPacket(channel, state.identity, state.pythonPeer.fingerprint, 'PROFILE_RESPONSE', { profile })
            } else if (packet.type === 'POST_REQUEST') {
              await sendSignedPacket(channel, state.identity, state.pythonPeer.fingerprint, 'OBJECT_BATCH', {
                objects: [],
                page: {
                  request_id: packet.payload.requestId,
                  next_cursor: packet.payload.after ?? null,
                  has_more: false
                }
              })
              resolvePostRequest({ requestId: packet.payload.requestId, responseSent: true })
            } else if (packet.type === 'PING') {
              await sendSignedPacket(channel, state.identity, state.pythonPeer.fingerprint, 'PONG', {
                pingId: packet.payload?.pingId ?? packet.id,
                sentAt: packet.payload?.sentAt ?? packet.timestamp
              })
            }
          } catch (error) {
            rejectProfile(error)
            rejectPostRequest(error)
          }
        })()
      }
      channel.onclose = () => {
        const error = new Error('Public browser/VPS peer session closed unexpectedly')
        rejectProfile(error)
        rejectPostRequest(error)
      }
      channel.activate()
    }
  }

  const channel = await adapter.connect(record, state.pythonPeer.fingerprint, manager)
  const [pythonProfile, postRequest] = await Promise.all([
    waitFor(pythonProfilePromise, 30000, 'VPS signed profile'),
    waitFor(postRequestPromise, 30000, 'authenticated feed-sync request')
  ])
  return {
    ok: true,
    browserTransportPeerId: state.transport.localPeerId,
    pythonTransportPeerId: state.pythonPeer.peerId,
    remoteAddress: lease.address,
    directSessionEstablished: true,
    pythonProfileSignatureVerified,
    pythonFingerprint: pythonProfile.author,
    browserProfileResponseSent: responseSent,
    authenticatedPacketExchange: postRequest.responseSent,
    receivedPacketTypes: received
  }
}

window.__stop = async () => {
  const state = window.__vpsSession
  if (!state) return
  try { await state.adapter?.stop() } catch {}
  try { await state.transport.stop() } finally { state.socket.close(); window.__vpsSession = null }
}
output.textContent = 'ready'
