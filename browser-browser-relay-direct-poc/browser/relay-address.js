import { peerIdFromString } from '@libp2p/peer-id'
import { multiaddr } from '@multiformats/multiaddr'
import { WebSockets, WebSocketsSecure } from '@multiformats/multiaddr-matcher'

export function parseRelayAddress(value) {
  const address = multiaddr(value.trim())
  if (!WebSockets.matches(address) && !WebSocketsSecure.matches(address)) {
    throw new Error('Relay address must be a ws or wss multiaddr')
  }
  return address
}

export function createSecureRelayAddress({ publicHost, port, peerId }) {
  if (typeof publicHost !== 'string' || publicHost.length === 0 ||
      publicHost.length > 253 || publicHost.includes('/') ||
      !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(publicHost)) {
    throw new Error('RELAY_PUBLIC_HOST must be a DNS hostname')
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Relay port must be an integer between 1 and 65535')
  }
  if (typeof peerId !== 'string' || peerId.length === 0) {
    throw new Error('Relay peer ID is required')
  }
  peerIdFromString(peerId)
  return multiaddr(`/dns4/${publicHost}/tcp/${port}/tls/ws/p2p/${peerId}`)
}
