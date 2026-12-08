import { multiaddr } from '@multiformats/multiaddr'
import { BrowserLibp2pPeerSessionAdapter } from '/src/p2p/libp2p-peer-session.ts'
import { identify } from '@libp2p/identify'
import { webRTCDirect } from '@libp2p/webrtc'
import { createLibp2p } from 'libp2p'
import { deriveFingerprint, importPrivateKey, exportPrivateKey, exportPublicKey, generateIdentityKeyPair, signStringWithKey, verifySignedString } from '/src/crypto/identity.ts'
import { signTransportBinding, transportBindingFingerprint, verifyTransportBinding } from '/src/crypto/transport-binding.ts'
import { handleTransportBindingResult, publishTransportBinding } from '/src/services/transport-binding-discovery.ts'
import { fetchBootstrapSources } from '/src/services/bootstrap-sources.ts'
import { BrowserLibp2pTransport } from '/src/p2p/browser-libp2p-transport.ts'
import { canonicalize, buildPacket } from '/src/p2p/protocol.ts'
import { createSignedObject, validateObject } from '/src/object-layer/envelope.ts'
import { createObjectIdentity } from '/src/object-layer/identity.ts'
import { PeerConnectionObjectTransport } from '/src/p2p/object-transport.ts'
import { PeerConnectionManager } from '/src/p2p/webrtc.ts'

const output = document.querySelector('#result')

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

async function publishBrowserBinding(socket, identity, peerId, address) {
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000)
  const expires = new Date(issued.getTime() + 10 * 60 * 1000)
  const timestamp = (value) => value.toISOString().slice(0, 19) + 'Z'
  const record = await signTransportBinding({
    domain: 'mycelium.transport-binding',
    schema_version: 1,
    network_namespace: 'mycelium:mainnet',
    mycelium_public_key: identity.publicKey,
    mycelium_fingerprint: identity.fingerprint,
    peer_id: peerId,
    transport_key_type: 'libp2p-ed25519',
    revision: 0,
    issued_at: timestamp(issued),
    expires_at: timestamp(expires),
    revoked: false,
    address_leases: [{ type: 'multiaddr', address, expires_at: timestamp(expires) }]
  }, identity.privateKey)
  const revision = await publishTransportBinding(socket, record)
  if (revision !== 0) throw new Error(`expected browser binding revision 0, received ${revision}`)
  return record
}

window.__prepare = async ({ discovery, pythonPeer }) => {
  const keys = await generateIdentityKeyPair()
  const publicKey = await exportPublicKey(keys.publicKey)
  const privateKey = await exportPrivateKey(keys.privateKey)
  const fingerprint = await transportBindingFingerprint(publicKey)
  const identity = { publicKey, privateKey, fingerprint }
  const socket = await openDiscovery(discovery)
  // The test-only node factory permits loopback dialing; production defaults keep private-IP gating.
  const transport = new BrowserLibp2pTransport(identity, {
    createNode: (privateKey) => createLibp2p({
      privateKey,
      transports: [webRTCDirect()],
      services: { identify: identify() },
      connectionGater: { denyDialMultiaddr: () => false }
    })
  })
  const started = await transport.start(socket)
  const peerId = started.peerId
  // Browsers do not expose a public UDP WebRTC Direct listener. Use a valid
  // relay-shaped lease: Python authenticates the binding but never dials relay leases.
  const address = `/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie/p2p-circuit/webrtc/p2p/${peerId}`
  const record = await publishBrowserBinding(socket, identity, peerId, address)
  window.__sessionTest = { socket, transport, identity, peerId, record, pythonFingerprint: pythonPeer.fingerprint, pythonPeerId: pythonPeer.peerId }
  return { fingerprint, peerId, revision: record.binding.revision, record }
}

window.__connect = async ({ pythonPeer, bootstrapSource }) => {
  const state = window.__sessionTest
  if (!state) throw new Error('browser transport was not prepared')
  let record
  let bootstrapSourceRecordFetched = false
  if (bootstrapSource) {
    // Deliberately close browser discovery before fetching the Python candidate.
    // This proves the browser can obtain the peer record from the signed source.
    if (state.socket.readyState === WebSocket.OPEN) state.socket.close()
    const sourceResult = await fetchBootstrapSources({
      namespace: 'mycelium:mainnet',
      endpoints: [bootstrapSource]
    })
    record = sourceResult.fetched.find((candidate) =>
      candidate.binding.mycelium_fingerprint === pythonPeer.fingerprint
        && candidate.binding.peer_id === pythonPeer.peerId
    )
    if (!record) throw new Error('signed HTTPS-source adapter returned no Python transport record')
    state.lastBootstrapSourceResult = sourceResult
    bootstrapSourceRecordFetched = true
  } else {
    const bindings = await state.transport.fetchBindingsForContacts(state.socket, [pythonPeer.fingerprint])
    const records = bindings.get(pythonPeer.fingerprint) ?? []
    record = records.find((candidate) => candidate.binding.peer_id === pythonPeer.peerId)
    if (!record) throw new Error('discovery lookup returned no Python transport record')
  }
  const verified = await verifyTransportBinding(record, {
    namespace: 'mycelium:mainnet',
    highestSeenRevision: -1
  })
  const lease = verified.binding.address_leases.find((candidate) => candidate.type === 'multiaddr'
    && candidate.address.includes('/webrtc-direct/')
    && candidate.address.endsWith(`/p2p/${pythonPeer.peerId}`)
    && Date.parse(candidate.expires_at) > Date.now())
  if (!lease) throw new Error('verified Python binding has no active WebRTC Direct address')

  // The signed address is public-shaped so the production adapter accepts it.
  // The test-only node proxy redirects the dial to Python's real loopback listener.
  const node = state.transport.getNode()
  const dialNode = new Proxy(node, {
    get(target, property) {
      if (property === 'dial') {
        return (address, options) => {
          const localAddress = multiaddr(address.toString().replace('/ip4/8.8.8.8/', '/ip4/127.0.0.1/'))
          return target.dial(localAddress, options)
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  const relayAddress = '/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie'
  const adapter = new BrowserLibp2pPeerSessionAdapter(dialNode, relayAddress, {
    getLocalBinding: () => state.record
  })
  await adapter.start(async () => { throw new Error('unexpected inbound test session') })

  let manager
  let attachedFingerprint = null
  let resolveMetadata
  let rejectMetadata
  let resolvePostRequest
  const metadataPromise = new Promise((resolve, reject) => {
    resolveMetadata = resolve
    rejectMetadata = reject
  })
  const postRequestPromise = new Promise((resolve) => {
    resolvePostRequest = resolve
  })
  const privateKey = await importPrivateKey(state.identity.privateKey)
  const profile = {
    author: state.identity.fingerprint,
    publicKey: state.identity.publicKey,
    sequence: 1,
    displayName: 'Browser Discovery Test',
    bio: 'Signed discovery-bound browser-to-Python session',
    following: false,
    timestamp: new Date().toISOString()
  }
  const packetSigner = async (unsigned) => signStringWithKey(privateKey, canonicalize(unsigned))
  const receivedObjects = []
  const receivedBatches = []
  const receivedObjectPackets = []
  let objectTransport = null
  manager = new PeerConnectionManager(
    state.identity.fingerprint,
    () => {},
    () => {},
    (peerId, object) => {
      void validateObject(object).then((valid) => receivedObjects.push({ peerId, objectId: object.object_id, valid }))
    },
    async (peerId, metadata, packet) => {
      try {
        if (peerId !== pythonPeer.fingerprint || !packet) throw new Error('PeerConnectionManager received metadata for an unexpected identity')
        const unsigned = { ...packet }
        delete unsigned.signature
        const signatureValid = await verifySignedString(metadata.publicKey, canonicalize(unsigned), packet.signature)
        const fingerprint = await deriveFingerprint(metadata.publicKey)
        if (!signatureValid || fingerprint !== pythonPeer.fingerprint) throw new Error('PeerConnectionManager received an invalid Python profile signature')
        resolveMetadata({ signatureValid, fingerprint, packetType: packet.type })
      } catch (error) {
        rejectMetadata(error)
      }
    },
    (peerId, _since, _limit, _after, requestId) => resolvePostRequest({ peerId, requestId }),
    (peerId, objects) => {
      void Promise.all(objects.map((object) => validateObject(object))).then((valid) => {
        receivedBatches.push({ peerId, objectIds: objects.map((object) => object.object_id), valid: valid.every(Boolean) })
      })
    },
    () => { manager.sendMetadata(profile) },
    () => {},
    () => {},
    () => {},
    packetSigner,
    ['profiles', 'posts', 'messages', 'relay-v1'],
    'mycelium-browser-discovery-test/1.0',
    (peerId, packet) => objectTransport?.handlePacket(peerId, packet),
    undefined,
    undefined,
    { externalTransport: true }
  )
  objectTransport = new PeerConnectionObjectTransport(() => ({ [pythonPeer.fingerprint]: manager }))
  objectTransport.onPacket((peerId, packet) => {
    receivedObjectPackets.push({
      peerId,
      type: packet.type,
      requestId: packet.payload?.requestId,
      objectIds: Array.isArray(packet.payload?.objects)
        ? packet.payload.objects.map((object) => object.object_id)
        : packet.payload?.object?.object_id ? [packet.payload.object.object_id] : []
    })
  })
  const attach = manager.attachExternalDataChannel.bind(manager)
  manager.attachExternalDataChannel = (fingerprint, channel) => {
    attachedFingerprint = fingerprint
    attach(fingerprint, channel)
  }
  try {
    const channel = await adapter.connect(record, pythonPeer.fingerprint, manager)
    const remoteProfile = await Promise.race([
      metadataPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for verified Python profile')), 20000))
    ])
    const postRequest = await Promise.race([
      postRequestPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for Python POST_REQUEST')), 20000))
    ])
    await new Promise((resolve) => setTimeout(resolve, 0))
    state.adapter = adapter
    state.manager = manager
    state.channel = channel
    state.objectTransport = objectTransport
    state.packetSigner = packetSigner
    state.receivedObjects = receivedObjects
    state.receivedBatches = receivedBatches
    state.receivedObjectPackets = receivedObjectPackets
    return {
      ok: true,
      browserTransportPeerId: state.peerId,
      pythonTransportPeerId: pythonPeer.peerId,
      remoteAddress: pythonPeer.address,
      selectedSignedAddress: lease.address,
      bootstrapSourceRecordFetched,
      direct: true,
      pythonProfileSignatureVerified: remoteProfile.signatureValid,
      pythonFingerprint: remoteProfile.fingerprint,
      browserProfileSent: true,
      authenticatedPacketObserved: 'POST_REQUEST',
      managerAttachedFingerprint: attachedFingerprint,
      managerDataChannelOpen: manager.isDataChannelOpen(),
      managerSupportsProfiles: manager.supportsCapability('profiles'),
      postRequestPeerFingerprint: postRequest.peerId,
      activeSessionCount: adapter.activeSessionCount,
      browserShouldInitiate: adapter.shouldInitiate(pythonPeer.peerId, true),
      transportIdWouldElectBrowser: adapter.shouldInitiate(pythonPeer.peerId)
    }
  } catch (error) {
    manager.closeConnection()
    await adapter.stop()
    throw error
  }
}

window.__sendObjectPackets = async () => {
  const state = window.__sessionTest
  if (!state?.manager?.isDataChannelOpen() || !state.objectTransport) throw new Error('object transport session is not open')
  const objectIdentity = createObjectIdentity({
    id: state.identity.fingerprint,
    publicKey: state.identity.publicKey,
    privateKey: state.identity.privateKey
  })
  const firstObject = await createSignedObject({
    object_type: 'mycelium.post',
    created_at: new Date().toISOString(),
    payload: { content: 'libp2p OBJECT_STORE round-trip test' },
    replication_policy: {}
  }, objectIdentity)
  const batchObject = await createSignedObject({
    object_type: 'mycelium.post',
    created_at: new Date(Date.now() + 1).toISOString(),
    payload: { content: 'libp2p OBJECT_BATCH round-trip test' },
    replication_policy: {}
  }, objectIdentity)
  const storePacket = await buildPacket(state.identity.fingerprint, state.pythonFingerprint, 'OBJECT_STORE', { object: firstObject }, state.packetSigner)
  const batchPacket = await buildPacket(state.identity.fingerprint, state.pythonFingerprint, 'OBJECT_BATCH', { objects: [batchObject] }, state.packetSigner)
  await state.objectTransport.send(state.pythonFingerprint, storePacket)
  await state.objectTransport.send(state.pythonFingerprint, batchPacket)
  state.testObjects = { firstObject, batchObject }
  return { objectStoreId: firstObject.object_id, objectBatchId: batchObject.object_id }
}

window.__finishObjectTransport = async () => {
  const state = window.__sessionTest
  if (!state?.testObjects || !state.objectTransport) throw new Error('object packets have not been sent')
  const { firstObject, batchObject } = state.testObjects
  const requestId = `browser-find-${crypto.randomUUID()}`
  const findPacket = await buildPacket(state.identity.fingerprint, state.pythonFingerprint, 'FIND', {
    requested_objects: [firstObject.object_id],
    object_id: firstObject.object_id,
    requestId,
    ttl: 0,
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    origin: state.identity.fingerprint
  }, state.packetSigner)
  await state.objectTransport.send(state.pythonFingerprint, findPacket)

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const hasStore = state.receivedObjects.some((item) => item.objectId === firstObject.object_id && item.valid)
    const hasBatch = state.receivedBatches.some((item) => item.objectIds.includes(firstObject.object_id) && item.valid)
    const hasFind = state.receivedObjectPackets.some((item) => item.type === 'FIND')
    const hasFindResponse = state.receivedObjectPackets.some((item) => item.type === 'FIND_RESPONSE'
      && item.objectIds.includes(firstObject.object_id))
    if (hasStore && hasBatch && hasFind && hasFindResponse) break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const readyForResponse = state.receivedObjects.some((item) => item.objectId === firstObject.object_id && item.valid)
    && state.receivedBatches.some((item) => item.objectIds.includes(firstObject.object_id) && item.valid)
    && state.receivedObjectPackets.some((item) => item.type === 'FIND')
    && state.receivedObjectPackets.some((item) => item.type === 'FIND_RESPONSE' && item.objectIds.includes(firstObject.object_id))
  if (!readyForResponse) throw new Error('Timed out waiting for libp2p OBJECT_STORE, OBJECT_BATCH, FIND and FIND_RESPONSE delivery')

  const responseRequestId = `browser-find-response-${crypto.randomUUID()}`
  const responsePacket = await buildPacket(state.identity.fingerprint, state.pythonFingerprint, 'FIND_RESPONSE', {
    objects: [batchObject],
    object_id: batchObject.object_id,
    requestId: responseRequestId,
    complete: true,
    origin: state.identity.fingerprint,
    expiresAt: new Date(Date.now() + 10_000).toISOString()
  }, state.packetSigner)
  await state.objectTransport.send(state.pythonFingerprint, responsePacket)

  const hasStore = state.receivedObjects.some((item) => item.objectId === firstObject.object_id && item.valid)
  const hasBatch = state.receivedBatches.some((item) => item.objectIds.includes(firstObject.object_id) && item.valid)
  const findPacketReceived = state.receivedObjectPackets.some((item) => item.type === 'FIND')
  const findResponse = state.receivedObjectPackets.find((item) => item.type === 'FIND_RESPONSE'
    && item.objectIds.includes(firstObject.object_id))
  return {
    receivedObjectStore: hasStore,
    receivedObjectBatch: hasBatch,
    receivedFind: findPacketReceived,
    receivedFindResponse: Boolean(findResponse),
    findResponseObjectId: findResponse?.objectIds[0] ?? null,
    receivedObjectStoreCount: state.receivedObjects.length,
    receivedBatchCount: state.receivedBatches.length,
    receivedFindPacketCount: state.receivedObjectPackets.filter((item) => item.type === 'FIND').length,
    receivedFindResponseCount: state.receivedObjectPackets.filter((item) => item.type === 'FIND_RESPONSE').length,
    allReceivedObjectsValid: state.receivedObjects.every((item) => item.valid)
      && state.receivedBatches.every((item) => item.valid)
  }
}

window.__reopenDiscovery = async ({ discovery }) => {
  const state = window.__sessionTest
  if (!state) throw new Error('browser transport was not prepared')
  state.socket = await openDiscovery(discovery)
  return { readyState: state.socket.readyState }
}

window.__disconnect = async () => {
  const state = window.__sessionTest
  if (!state) return
  state.manager?.closeConnection()
  state.manager = null
  await state.adapter?.stop()
  state.adapter = null
  state.channel = null
  // The adapter closes the underlying libp2p connection asynchronously when a
  // session ends. Wait for that close before dialing the same peer again.
  const node = state.transport.getNode()
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && node.getConnections().some(
    (connection) => connection.remotePeer.toString() === state.pythonPeerId
  )) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  if (node.getConnections().some(
    (connection) => connection.remotePeer.toString() === state.pythonPeerId
  )) {
    throw new Error('timed out waiting for the previous libp2p connection to close')
  }
}

window.__stop = async () => {
  const state = window.__sessionTest
  if (!state) return
  try { state.manager?.closeConnection() } catch {}
  try { await state.adapter?.stop() } catch {}
  try { await state.transport.stop() } finally { state.socket?.close() }
  window.__sessionTest = null
}
output.textContent = 'ready'
