const records = () => globalThis.__pocRTCPeerConnectionRecords ?? []

export function getPeerConnections() {
  return records().map(record => record.peerConnection)
}

export function getPeerConnectionRecords() {
  return records().map(record => ({ states: [...record.states] }))
}
