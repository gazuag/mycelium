import { multiaddr } from '@multiformats/multiaddr'
import { BrowserLibp2pPeerSessionAdapter } from '/src/p2p/libp2p-peer-session.ts'
import { identify } from '@libp2p/identify'
import { webRTCDirect } from '@libp2p/webrtc'
import { createLibp2p } from 'libp2p'
import { deriveFingerprint, importPrivateKey, exportPrivateKey, exportPublicKey, generateIdentityKeyPair, signStringWithKey, verifySignedString } from '/src/crypto/identity.ts'
import { signTransportBinding, transportBindingFingerprint, verifyTransportBinding } from '/src/crypto/transport-binding.ts'
import { handleTransportBindingResult, publishTransportBinding } from '/src/services/transport-binding-discovery.ts'
import { BrowserLibp2pTransport } from '/src/p2p/browser-libp2p-transport.ts'
import { canonicalize, buildPacket } from '/src/p2p/protocol.ts'
import { createSignedObject, validateObject } from '/src/object-layer/envelope.ts'
import { createObjectIdentity } from '/src/object-layer/identity.ts'
import { PeerConnectionObjectTransport } from '/src/p2p/object-transport.ts'
import { PeerConnectionManager } from '/src/p2p/webrtc.ts'
import { collectFindResults } from '/src/object-layer/find-client.ts'
import { replicateObject } from '/src/object-layer/transport.ts'

async function openDiscovery(url) {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('could not connect to isolated discovery server')), { once: true })
  })
  socket.addEventListener('message', (event) => {
    try { handleTransportBindingResult(JSON.parse(String(event.data))) } catch {}
  })
  return socket
}

async function publishBrowserBinding(socket, identity, peerId) {
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000)
  const expires = new Date(issued.getTime() + 10 * 60 * 1000)
  const timestamp = (value) => value.toISOString().slice(0, 19) + 'Z'
  const address = `/ip4/8.8.8.8/tcp/41000/p2p/${peerId}`
  const record = await signTransportBinding({
    domain: 'mycelium.transport-binding', schema_version: 1,
    network_namespace: 'mycelium:mainnet',
    mycelium_public_key: identity.publicKey,
    mycelium_fingerprint: identity.fingerprint,
    peer_id: peerId, transport_key_type: 'libp2p-ed25519', revision: 0,
    issued_at: timestamp(issued), expires_at: timestamp(expires), revoked: false,
    address_leases: [{ type: 'multiaddr', address, expires_at: timestamp(expires) }]
  }, identity.privateKey)
  const revision = await publishTransportBinding(socket, record)
  if (revision !== 0) throw new Error(`expected browser binding revision 0, received ${revision}`)
  return record
}

window.__prepare = async ({ discovery }) => {
  const keys = await generateIdentityKeyPair()
  const publicKey = await exportPublicKey(keys.publicKey)
  const privateKey = await exportPrivateKey(keys.privateKey)
  const fingerprint = await transportBindingFingerprint(publicKey)
  const identity = { publicKey, privateKey, fingerprint }
  const socket = await openDiscovery(discovery)
  const transport = new BrowserLibp2pTransport(identity, {
    createNode: (privateKey) => createLibp2p({
      privateKey, transports: [webRTCDirect()], services: { identify: identify() },
      connectionGater: { denyDialMultiaddr: () => false }
    })
  })
  const started = await transport.start(socket)
  const record = await publishBrowserBinding(socket, identity, started.peerId)
  window.__multi = { socket, transport, identity, peerId: started.peerId, record, managers: {}, adapters: {}, channels: {}, received: [] }
  return { fingerprint, peerId: started.peerId, revision: record.binding.revision }
}

window.__connectMany = async ({ pythonPeers }) => {
  const state = window.__multi
  if (!state) throw new Error('browser transport was not prepared')
  if (!Array.isArray(pythonPeers) || pythonPeers.length !== 2) throw new Error('expected exactly two Python peers')
  const fingerprints = pythonPeers.map(peer => peer.fingerprint)
  const bindings = await state.transport.fetchBindingsForContacts(state.socket, fingerprints)
  const node = state.transport.getNode()
  const dialNode = new Proxy(node, {
    get(target, property) {
      if (property === 'dial') return (address, options) => target.dial(
        multiaddr(address.toString().replace('/ip4/8.8.8.8/', '/ip4/127.0.0.1/')), options)
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  const relayAddress = '/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie'
  const adapter = new BrowserLibp2pPeerSessionAdapter(dialNode, relayAddress, { maxSessions: 2 })
  await adapter.start(async () => { throw new Error('unexpected inbound test session') })
  state.adapter = adapter
  const privateKey = await importPrivateKey(state.identity.privateKey)
  const packetSigner = async unsigned => signStringWithKey(privateKey, canonicalize(unsigned))
  const profile = {
    author: state.identity.fingerprint, publicKey: state.identity.publicKey, sequence: 1,
    displayName: 'Browser Two-Peer Test', bio: 'Discovery-bound multi-peer direct session',
    following: false, timestamp: new Date().toISOString()
  }
  const results = []
  for (const pythonPeer of pythonPeers) {
    const records = bindings.get(pythonPeer.fingerprint) ?? []
    const record = records.find(candidate => candidate.binding.peer_id === pythonPeer.peerId)
    if (!record) throw new Error(`discovery returned no binding for ${pythonPeer.name}`)
    const verified = await verifyTransportBinding(record, { namespace: 'mycelium:mainnet', highestSeenRevision: -1 })
    const lease = verified.binding.address_leases.find(candidate => candidate.type === 'multiaddr'
      && candidate.address.includes('/webrtc-direct/')
      && candidate.address.endsWith(`/p2p/${pythonPeer.peerId}`)
      && Date.parse(candidate.expires_at) > Date.now())
    if (!lease) throw new Error(`no active signed WebRTC Direct lease for ${pythonPeer.name}`)
    let resolveMetadata, rejectMetadata, resolvePost
    const metadataPromise = new Promise((resolve, reject) => { resolveMetadata = resolve; rejectMetadata = reject })
    const postPromise = new Promise(resolve => { resolvePost = resolve })
    const manager = new PeerConnectionManager(
      state.identity.fingerprint, () => {}, () => {},
      (peerId, object) => { void validateObject(object).then(valid => state.received.push({ peerId, type: 'OBJECT_STORE', id: object.object_id, valid })) },
      async (peerId, metadata, packet) => {
        try {
          if (peerId !== pythonPeer.fingerprint || !packet) throw new Error('unexpected peer identity profile')
          const unsigned = { ...packet }; delete unsigned.signature
          const signatureValid = await verifySignedString(metadata.publicKey, canonicalize(unsigned), packet.signature)
          const fingerprint = await deriveFingerprint(metadata.publicKey)
          if (!signatureValid || fingerprint !== pythonPeer.fingerprint) throw new Error('invalid Python profile signature')
          resolveMetadata({ signatureValid, fingerprint })
        } catch (error) { rejectMetadata(error) }
      },
      peerId => resolvePost(peerId),
      (peerId, objects) => { void Promise.all(objects.map(validateObject)).then(valid => state.received.push({ peerId, type: 'OBJECT_BATCH', ids: objects.map(o => o.object_id), valid: valid.every(Boolean) })) },
      () => manager.sendMetadata(profile), () => {}, () => {}, () => {}, packetSigner,
      ['profiles', 'posts', 'messages', 'relay-v1'], 'mycelium-browser-two-python-test/1.0',
      (peerId, packet) => state.objectTransport?.handlePacket(peerId, packet),
      undefined, undefined, { externalTransport: true }
    )
    state.managers[pythonPeer.fingerprint] = manager
    const attach = manager.attachExternalDataChannel.bind(manager)
    manager.attachExternalDataChannel = (fingerprint, channel) => {
      if (fingerprint !== pythonPeer.fingerprint) throw new Error('session attached to the wrong Mycelium identity')
      attach(fingerprint, channel)
    }
    const channel = await adapter.connect(record, pythonPeer.fingerprint, manager)
    const authenticatedProfile = await Promise.race([
      metadataPromise, new Promise((_, reject) => setTimeout(() => reject(new Error(`profile timeout: ${pythonPeer.name}`)), 20000))
    ])
    const postPeer = await Promise.race([
      postPromise, new Promise((_, reject) => setTimeout(() => reject(new Error(`POST_REQUEST timeout: ${pythonPeer.name}`)), 20000))
    ])
    state.channels[pythonPeer.fingerprint] = channel
    results.push({
      name: pythonPeer.name, fingerprint: pythonPeer.fingerprint,
      transportPeerId: pythonPeer.peerId, signedAddress: lease.address,
      profileSignatureVerified: authenticatedProfile.signatureValid,
      profileFingerprint: authenticatedProfile.fingerprint,
      postRequestPeer: postPeer, dataChannelOpen: manager.isDataChannelOpen()
    })
  }
  state.packetSigner = packetSigner
  state.objectTransport = new PeerConnectionObjectTransport(() => state.managers)
  state.objectTransport.onPacket((peerId, packet) => {
    const objects = Array.isArray(packet.payload?.objects) ? packet.payload.objects
      : packet.payload?.object ? [packet.payload.object] : []
    state.received.push({ peerId, type: packet.type, ids: objects.map(object => object.object_id), requestId: packet.payload?.requestId })
  })
  return { peers: results, activeSessionCount: adapter.activeSessionCount, connectedPeers: state.objectTransport.connectedPeers() }
}

window.__replicateAndAggregateFind = async () => {
  const state = window.__multi
  if (!state?.objectTransport || state.objectTransport.connectedPeers().length !== 2) throw new Error('two authenticated object sessions are required')
  const identity = createObjectIdentity({ id: state.identity.fingerprint, publicKey: state.identity.publicKey, privateKey: state.identity.privateKey })
  const createdAfter = new Date(Date.now() - 1000).toISOString()
  const first = await createSignedObject({ object_type: 'mycelium.post', created_at: new Date().toISOString(), payload: { content: 'object seeded on Python peer A' }, replication_policy: {} }, identity)
  const second = await createSignedObject({ object_type: 'mycelium.post', created_at: new Date(Date.now() + 1).toISOString(), payload: { content: 'object seeded on Python peer B' }, replication_policy: {} }, identity)
  const replicated = await createSignedObject({ object_type: 'mycelium.post', created_at: new Date(Date.now() + 2).toISOString(), payload: { content: 'object replicated to both Python peers' }, replication_policy: { replication_budget: 2 } }, identity)
  const peers = Object.keys(state.managers).sort()
  const firstPeer = peers[0], secondPeer = peers[1]
  await state.objectTransport.send(firstPeer, await buildPacket(state.identity.fingerprint, firstPeer, 'OBJECT_STORE', { object: first }, state.packetSigner))
  await state.objectTransport.send(secondPeer, await buildPacket(state.identity.fingerprint, secondPeer, 'OBJECT_STORE', { object: second }, state.packetSigner))
  const replication = await replicateObject(state.identity.fingerprint, replicated, state.objectTransport, state.packetSigner)
  const result = await collectFindResults({
    transport: {
      connectedPeers: () => state.objectTransport.connectedPeers(),
      send: (peerId, packet) => state.objectTransport.send(peerId, packet),
      subscribe: handler => state.objectTransport.onPacket(handler)
    },
    sender: state.identity.fingerprint,
    criteria: { object_type: 'mycelium.post', limit: 10 },
    fanout: 2, graceMs: 300, timeoutMs: 5000,
    validate: validateObject
  })
  return {
    seededObjectIds: [first.object_id, second.object_id],
    seedDestinations: [firstPeer, secondPeer],
    replicatedObjectId: replicated.object_id, replicationTargets: replication.attempted,
    aggregatedObjectIds: result.objects.map(object => object.object_id),
    responsePeers: result.responded, failedPeers: result.failed,
    complete: result.complete, timedOut: result.timedOut,
    allObjectsValid: result.objects.length === 3
      && (await Promise.all(result.objects.map(object => validateObject(object)))).every(Boolean),
    connectedPeers: state.objectTransport.connectedPeers()
  }
}

window.__stop = async () => {
  const state = window.__multi
  if (!state) return
  for (const manager of Object.values(state.managers ?? {})) {
    try { manager.closeConnection() } catch {}
  }
  try { await state.adapter?.stop() } catch {}
  try { await state.transport.stop() } finally { state.socket.close() }
  window.__multi = null
}
document.querySelector('#result').textContent = 'ready'
