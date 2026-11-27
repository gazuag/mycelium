const $ = selector => document.querySelector(selector)
const logElement = $('#diagnostics')
const startButton = $('#start-peer')
const stopButton = $('#stop-peer')
const relayButton = $('#connect-relay')
const sendButton = $('#send-message')
const negativeButton = $('#negative-test')
const copyButton = $('#copy-address')

let node
let peerModule
let advertisedAddress

function log(event, detail = {}) {
  const line = `${new Date().toISOString()} ${event} ${JSON.stringify(detail)}`
  logElement.textContent = `${line}\n${logElement.textContent}`.slice(0, 20_000)
  console.info(event, detail)
}

function updateButtons() {
  const started = node != null
  startButton.disabled = started
  stopButton.disabled = !started
  relayButton.disabled = !started
  sendButton.disabled = !started
  negativeButton.disabled = !started
  copyButton.disabled = advertisedAddress == null
}

function errorText(error) {
  return error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)
}

const iceMode = new URLSearchParams(location.search).get('iceTransportPolicy')
if (iceMode === 'relay') {
  $('#ice-mode').hidden = false
  $('#ice-mode').textContent = 'ICE failure test mode: iceTransportPolicy=relay, with no TURN configured. A direct application stream should be refused.'
}

startButton.addEventListener('click', async () => {
  try {
    if (globalThis.RTCPeerConnection == null) {
      throw new Error('This browser does not provide RTCPeerConnection')
    }
    if (peerModule == null) peerModule = await import('./peer.js')
    node = await peerModule.createBrowserPeer(log)
    globalThis.__pocNode = node
    $('#peer-id').value = node.peerId.toString()
    log('BROWSER_PEER_STARTED', {
      peerId: node.peerId.toString(),
      iceTransportPolicy: iceMode ?? 'default STUN-only'
    })
    updateButtons()
  } catch (error) {
    log('BROWSER_PEER_START_FAILED', { error: errorText(error) })
  }
})

stopButton.addEventListener('click', async () => {
  try {
    const running = node
    node = undefined
    advertisedAddress = undefined
    $('#peer-id').value = ''
    $('#own-address').value = ''
    await running.stop()
    log('BROWSER_PEER_STOPPED')
  } catch (error) {
    log('BROWSER_PEER_STOP_FAILED', { error: errorText(error) })
  } finally {
    updateButtons()
  }
})

relayButton.addEventListener('click', async () => {
  try {
    advertisedAddress = await peerModule.connectToRelay(node, $('#relay-address').value)
    $('#own-address').value = advertisedAddress.toString()
    log('RELAY_CONNECTED_AND_WEBRTC_ADDRESS_ADVERTISED', {
      peerId: node.peerId.toString(),
      address: advertisedAddress.toString()
    })
    updateButtons()
  } catch (error) {
    log('RELAY_CONNECT_FAILED', { error: errorText(error) })
  }
})

copyButton.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(advertisedAddress.toString())
    log('ADDRESS_COPIED')
  } catch (error) {
    log('ADDRESS_COPY_FAILED', { error: errorText(error) })
  }
})

sendButton.addEventListener('click', async () => {
  try {
    if (peerModule == null) throw new Error('Start the browser peer first')
    const result = await peerModule.exchangeEcho(node, $('#target-address').value, $('#message').value)
    log('DIRECT_ECHO_SUCCEEDED', result)
  } catch (error) {
    log('DIRECT_ECHO_REFUSED_OR_FAILED', { error: errorText(error) })
  }
})

negativeButton.addEventListener('click', async () => {
  try {
    if (peerModule == null) throw new Error('Start the browser peer first')
    const result = await peerModule.runRelayOnlyGuardTest(node, $('#target-address').value)
    log('RELAY_ONLY_GUARD_TEST_PASSED', result)
  } catch (error) {
    log('RELAY_ONLY_GUARD_TEST_FAILED', { error: errorText(error) })
  }
})

window.addEventListener('beforeunload', () => {
  if (node != null) void node.stop()
})

updateButtons()
