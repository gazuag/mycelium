import test from 'node:test'
import assert from 'node:assert/strict'
import { multiaddr } from '@multiformats/multiaddr'
import { WebSockets, WebSocketsSecure } from '@multiformats/multiaddr-matcher'
import { createSecureRelayAddress, parseRelayAddress } from '../browser/relay-address.js'

const peerId = '12D3KooWKZ4bmJUjG1W7jkgqa34W4CDfYGjPoVNr1ihPnt6dqeKj'

test('builds a TLS WebSocket relay multiaddr accepted by the pinned secure matcher', () => {
  const address = createSecureRelayAddress({
    publicHost: 'webrtc-poc.unfilter.ing',
    port: 9443,
    peerId
  })
  assert.equal(address.toString(), `/dns4/webrtc-poc.unfilter.ing/tcp/9443/tls/ws/p2p/${peerId}`)
  assert.equal(WebSocketsSecure.matches(address), true)
  assert.equal(WebSockets.matches(address), false)
})

test('parses both local ws and remote wss relay addresses', () => {
  const local = multiaddr(`/ip4/127.0.0.1/tcp/9090/ws/p2p/${peerId}`)
  const secure = createSecureRelayAddress({ publicHost: 'webrtc-poc.unfilter.ing', port: 9443, peerId })
  assert.equal(parseRelayAddress(local.toString()).toString(), local.toString())
  assert.equal(parseRelayAddress(secure.toString()).toString(), secure.toString())
})

test('rejects invalid public hosts, ports and peer IDs', () => {
  assert.throws(() => createSecureRelayAddress({ publicHost: 'https://example.com', port: 9443, peerId }), /DNS hostname/)
  assert.throws(() => createSecureRelayAddress({ publicHost: 'example.com', port: 0, peerId }), /port/)
  assert.throws(() => createSecureRelayAddress({ publicHost: 'example.com', port: 9443, peerId: 'not-a-peer-id' }), /Invalid/)
})

test('rejects non-WebSocket relay addresses', () => {
  assert.throws(() => parseRelayAddress('/ip4/127.0.0.1/tcp/9090'))
})
