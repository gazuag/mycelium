import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { createLibp2p } from 'libp2p'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { webSockets } from '@libp2p/websockets'
import { yamux } from '@libp2p/yamux'
import { createSecureRelayAddress } from '../browser/relay-address.js'

function readPort(value, fallback) {
  const port = Number(value ?? fallback)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('RELAY_PORT must be an integer between 1 and 65535')
  }
  return port
}

const mode = process.env.RELAY_MODE ?? 'local'
if (mode !== 'local' && mode !== 'wss') {
  throw new Error('RELAY_MODE must be either local or wss')
}

let listenAddress
let websocketOptions
let port
let publicHost
if (mode === 'wss') {
  const bindHost = process.env.RELAY_BIND_HOST ?? '0.0.0.0'
  if (isIP(bindHost) !== 4) throw new Error('RELAY_BIND_HOST must be an IPv4 address')
  port = readPort(process.env.RELAY_PORT, '9443')
  publicHost = process.env.RELAY_PUBLIC_HOST
  if (publicHost == null || publicHost.length === 0) {
    throw new Error('RELAY_PUBLIC_HOST is required in wss mode')
  }
  const certPath = process.env.RELAY_TLS_CERT
  const keyPath = process.env.RELAY_TLS_KEY
  if (certPath == null || keyPath == null) {
    throw new Error('RELAY_TLS_CERT and RELAY_TLS_KEY are required in wss mode')
  }
  const cert = readFileSync(certPath)
  const key = readFileSync(keyPath)
  websocketOptions = webSockets({ https: { cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 10_000 } })
  listenAddress = `/ip4/${bindHost}/tcp/${port}/tls/ws`
} else {
  port = readPort(process.env.RELAY_PORT, '9090')
  listenAddress = `/ip4/127.0.0.1/tcp/${port}/ws`
  websocketOptions = webSockets()
}

const node = await createLibp2p({
  addresses: { listen: [listenAddress] },
  transports: [websocketOptions],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  services: {
    identify: identify(),
    relay: circuitRelayServer({
      hopTimeout: 15_000,
      maxInboundHopStreams: 100,
      maxOutboundHopStreams: 100,
      maxOutboundStopStreams: 100,
      reservations: {
        maxReservations: 25,
        reservationClearInterval: 60_000,
        reservationTtl: 30 * 60_000,
        defaultDurationLimit: 10 * 60_000,
        defaultDataLimit: 1_048_576n
      }
    })
  }
})

const peerId = node.peerId.toString()
const localAddress = node.getMultiaddrs().find(ma => ma.toString().includes(mode === 'wss' ? '/tls/ws' : '/ws'))
if (localAddress == null) throw new Error('Relay did not bind its configured WebSocket address')
const dialAddress = mode === 'wss'
  ? createSecureRelayAddress({ publicHost, port, peerId })
  : localAddress.encapsulate(`/p2p/${peerId}`)

console.log(`RELAY_MODE=${mode}`)
console.log(`RELAY_PEER_ID=${peerId}`)
console.log(`RELAY_LISTEN_MULTIADDR=${localAddress.toString()}`)
console.log(`RELAY_DIAL_MULTIADDR=${dialAddress.toString()}`)
console.log('Relay has no application protocol; Ctrl-C stops this process.')

let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  await node.stop()
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void stop().then(() => process.exit(0), error => {
      console.error('RELAY_STOP_FAILED', error)
      process.exitCode = 1
    })
  })
}
