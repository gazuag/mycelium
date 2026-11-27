// This classic script runs before the module graph so @libp2p/webrtc captures
// the instrumented browser RTCPeerConnection constructor.
(() => {
  const NativeRTCPeerConnection = globalThis.RTCPeerConnection
  if (NativeRTCPeerConnection == null) {
    throw new Error('This browser does not provide RTCPeerConnection')
  }

  const records = []
  class InstrumentedRTCPeerConnection extends NativeRTCPeerConnection {
    constructor(...args) {
      super(...args)
      const record = { peerConnection: this, states: [] }
      const snapshot = (event, eventObject) => {
        const state = {
          at: new Date().toISOString(),
          event,
          connectionState: this.connectionState,
          iceConnectionState: this.iceConnectionState,
          signalingState: this.signalingState,
          iceGatheringState: this.iceGatheringState
        }
        if (event === 'icecandidateerror' && eventObject != null) {
          state.iceCandidateError = {
            url: eventObject.url ?? null,
            errorCode: eventObject.errorCode ?? null,
            errorText: eventObject.errorText ?? null
          }
        }
        record.states.push(state)
      }
      records.push(record)
      snapshot('constructed')
      for (const event of [
        'connectionstatechange',
        'iceconnectionstatechange',
        'signalingstatechange',
        'icegatheringstatechange',
        'icecandidateerror'
      ]) {
        this.addEventListener(event, eventObject => snapshot(event, eventObject))
      }
    }
  }

  globalThis.__pocRTCPeerConnectionRecords = records
  globalThis.RTCPeerConnection = InstrumentedRTCPeerConnection
})()
