import { createLibp2p } from 'libp2p'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { webRTC } from '@libp2p/webrtc'
import { webSockets } from '@libp2p/websockets'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { WebRTC } from '@multiformats/multiaddr-matcher'
import { parseRelayAddress } from './relay-address.js'
import { getPeerConnections, getPeerConnectionRecords } from './rtc-instrumentation.js'
import {
  APP_PROTOCOL,
  assertDirectConnection,
  encodePayload,
  inspectIce,
  readPayload,
  withTimeout,
  writePayload
} from './diagnostics.js'

const rtcConfiguration = new URLSearchParams(location.search).get('iceTransportPolicy') === 'relay'
  ? { iceTransportPolicy: 'relay' }
  : undefined

export async function createBrowserPeer(onLog) {
  const node = await createLibp2p({
    addresses: {
      listen: ['/p2p-circuit', '/webrtc']
    },
    transports: [
      webSockets(),
      webRTC(rtcConfiguration == null ? {} : { rtcConfiguration }),
      circuitRelayTransport()
    ],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: {
      identify: identify()
    },
    connectionGater: {
      denyDialMultiaddr: async () => false
    }
  })

  await node.handle(APP_PROTOCOL, async (stream, connection) => {
    try {
      const libp2pEvidence = assertDirectConnection(connection)
      const iceEvidence = await inspectIce(getPeerConnections())
      onLog('INBOUND_APP_GUARD_PASSED', { libp2p: libp2pEvidence, ice: iceEvidence })
      const payload = await withTimeout(readPayload(stream), 'Timed out reading inbound echo payload')
      const text = new TextDecoder().decode(payload)
      await withTimeout(writePayload(stream, encodePayload(text)), 'Timed out writing inbound echo response')
      onLog('INBOUND_ECHO_SENT', { payloadBytes: payload.byteLength })
    } catch (error) {
      stream.abort(error)
      onLog('INBOUND_APP_REFUSED_OR_FAILED', { error: error.message })
    }
  })

  node.addEventListener('peer:connect', event => {
    onLog('PEER_CONNECTED', { peerId: event.detail.toString() })
  })
  node.addEventListener('peer:disconnect', event => {
    onLog('PEER_DISCONNECTED', { peerId: event.detail.toString() })
  })

  return node
}

export async function connectToRelay(node, value) {
  const address = parseRelayAddress(value)
  await withTimeout(
    node.dial(address, { signal: AbortSignal.timeout(15_000) }),
    'Timed out connecting to circuit relay'
  )

  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const advertised = node.getMultiaddrs().find(candidate => WebRTC.matches(candidate))
    if (advertised != null) return advertised
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error('Relay connection succeeded, but no WebRTC multiaddr was advertised')
}

export async function exchangeEcho(node, target, text) {
  const address = multiaddr(target.trim())
  if (!WebRTC.matches(address)) {
    throw new Error('Target must be the other browser peer’s advertised WebRTC multiaddr')
  }

  let connection
  try {
    connection = await withTimeout(
      node.dial(address, { signal: AbortSignal.timeout(15_000) }),
      'Timed out dialing WebRTC multiaddr'
    )
  } catch (error) {
    const states = getPeerConnectionRecords()
    throw new Error(`Direct WebRTC dial failed before application stream creation (streamOpened=false, payloadSent=false): ${error.message}; RTCPeerConnection state history=${JSON.stringify(states)}`)
  }
  const libp2pEvidence = assertDirectConnection(connection)
  const iceEvidence = await inspectIce(getPeerConnections())
  const payload = encodePayload(text)
  const stream = await withTimeout(
    connection.newStream(APP_PROTOCOL, { signal: AbortSignal.timeout(15_000) }),
    'Timed out opening application stream'
  )

  try {
    await withTimeout(writePayload(stream, payload), 'Timed out writing echo payload')
    const response = await withTimeout(readPayload(stream), 'Timed out reading echo response')
    const echoed = new TextDecoder().decode(response)
    if (echoed !== text) throw new Error('Echo response did not match the request')
    return {
      remotePeer: connection.remotePeer.toString(),
      libp2p: libp2pEvidence,
      ice: iceEvidence,
      payloadBytes: payload.byteLength,
      echoed
    }
  } catch (error) {
    stream.abort(error)
    throw error
  }
}

export async function runRelayOnlyGuardTest(node, target) {
  const advertised = multiaddr(target.trim())
  const text = advertised.toString()
  const relayOnlyText = text.replace(/\/webrtc(?=\/p2p\/[^/]+$)/, '')
  if (relayOnlyText === text) {
    throw new Error('Could not remove the /webrtc suffix from the advertised address')
  }

  const relayOnlyAddress = multiaddr(relayOnlyText)
  const peerComponent = relayOnlyAddress.getComponents().findLast(component => component.name === 'p2p')
  if (peerComponent == null) throw new Error('Relay-only address has no target peer ID')

  await node.hangUp(relayOnlyAddress)
  const connection = await withTimeout(
    node.dial(relayOnlyAddress, { signal: AbortSignal.timeout(15_000) }),
    'Timed out dialing relay-only circuit address'
  )
  const evidence = {
    direct: connection.direct,
    limits: connection.limits ?? null,
    remoteAddr: connection.remoteAddr.toString()
  }
  const rejectedAsExpected = connection.direct === false &&
    connection.limits != null &&
    evidence.remoteAddr.includes('/p2p-circuit') &&
    !evidence.remoteAddr.includes('/webrtc/')

  if (!rejectedAsExpected) {
    throw new Error('Relay-only test did not produce the expected indirect, limited circuit connection')
  }

  let refusal
  try {
    assertDirectConnection(connection)
  } catch (error) {
    refusal = error.message
  }
  if (refusal == null) {
    throw new Error('Relay-only connection was not refused by the application guard')
  }

  return { relayOnlyAddress: relayOnlyText, connection: evidence, guardRefusal: refusal, streamOpened: false }
}
