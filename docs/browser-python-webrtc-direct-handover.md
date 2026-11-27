# Browser-Python WebRTC Direct POC: Findings and Mycelium Integration Handover

**Status:** POC objective reported successful on desktop and iPhone cellular; no Mycelium integration has been started.
**Scope:** Technical handover and proposed migration plan only. No application, dependency, service, or infrastructure changes are included here.

## Evidence labels

- **Verified in source:** Directly established from the checked-in POC or current Mycelium source.
- **Reported test evidence:** Results supplied by the operator for the external desktop and iPhone tests. Raw browser/Python logs were not supplied with that report.
- **Inference:** A conclusion from the source and reported results, not itself an additional test result.
- **Recommendation:** A proposed design or implementation decision, not existing behavior.

## Executive summary

The isolated POC demonstrates that a browser running js-libp2p can dial a publicly reachable Python py-libp2p WebRTC Direct listener, establish an authenticated libp2p connection, and exchange application streams in both directions over that same connection. The reported desktop and cellular iPhone tests additionally establish successful operation across two distinct network paths, without a signaling broker, TURN, or Circuit Relay.

This is a valuable transport interoperability result, but it is not a replacement-ready Mycelium network. The POC does not carry Mycelium objects or FIND messages and does not bind its libp2p Peer IDs to Mycelium's P-256 identities. Its topology is directional: browsers dial a native peer that listens on a public UDP address. Browsers cannot listen on WebRTC Direct addresses, so the test does not establish browser-to-browser WebRTC Direct connectivity.

**Recommendation:** Proceed with a bounded, opt-in integration experiment. Preserve the existing P-256 author identity, signed object formats, object stores, FIND, replication, tombstones, and garbage collection. Add a signed association between each Mycelium identity and a separately persisted libp2p transport identity. Place libp2p behind a Mycelium packet/session adapter. Keep the existing network running until the new path has demonstrated data continuity and recovery. Retain the existing browser signaling path for browser-to-browser connections unless a separately tested replacement is designed.

## 1. Working POC

### 1.1 Pinned versions and identity defaults

| Component | Pinned version or behavior | Evidence |
|---|---|---|
| Browser libp2p | `libp2p` 3.5.1 | POC [package.json](../browser-python-webrtc-direct-poc/package.json) |
| Browser transport | `@libp2p/webrtc` 7.0.2 | POC [package.json](../browser-python-webrtc-direct-poc/package.json) |
| Multiaddr parser | `@multiformats/multiaddr` 13.0.3 | POC [package.json](../browser-python-webrtc-direct-poc/package.json) |
| Browser build/preview | Vite 6.4.6 | POC [package.json](../browser-python-webrtc-direct-poc/package.json) |
| Python libp2p | `libp2p[webrtc]` / `libp2p` 0.8.2 | POC [requirements.in](../browser-python-webrtc-direct-poc/python/requirements.in) and [requirements.lock.txt](../browser-python-webrtc-direct-poc/python/requirements.lock.txt) |
| Python direct dependency | `cbor2` 5.6.5 | POC [requirements.lock.txt](../browser-python-webrtc-direct-poc/python/requirements.lock.txt) |
| Python runtime used for deployment | Python 3.11 | POC README and deployed service configuration |

`createLibp2p()` is called without a `privateKey` or persistent datastore in [browser/main.js](../browser-python-webrtc-direct-poc/browser/main.js). The pinned js-libp2p `createLibp2p` default generates an Ed25519 identity when one is not supplied. Thus the browser's libp2p Peer ID is a transport identity generated for that browser node instance; it is not the browser user's Mycelium P-256 identity and is not persisted by this POC.

The Python peer explicitly creates an Ed25519 libp2p keypair when no saved key exists, then saves and reloads it through py-libp2p's identity helpers. Its key is stored at `data/webrtc-direct-identity.key` by default, or at the configured `--data-dir`. Keeping that key stable keeps the Python Peer ID stable. The POC's WebRTC Direct certificate is separate from this key and its certificate hash may change when the listener restarts.

### 1.2 Transport and application protocols

The transport is **`/webrtc-direct`**, not private-to-private `/webrtc`. The Python peer listens on a public UDP address and publishes a multiaddress of this form:

```text
/ip4/<public-ip>/udp/<port>/webrtc-direct/certhash/<certificate-hash>/p2p/<libp2p-peer-id>
```

The certificate hash pins the listener's WebRTC DTLS certificate for the dial. `/p2p/<peer-id>` names the expected libp2p identity; it is subsequently checked against the identity authenticated by the libp2p secure connection.

There are two WebRTC Direct **dial-flow versions**, v1 and v2. They use the same multiaddress format but encode the dialer's ICE credentials differently. The POC UI offers both and defaults to v2 (`dialerVersion: 2`) in [index.html](../browser-python-webrtc-direct-poc/index.html). The Python listener accepts both. The operator's external-test summary did not record the selected dropdown value or a raw negotiation log, so the exact version used in each external run cannot be independently confirmed from the evidence supplied. For a reproducible new run, explicitly select v2 and record the selected value; record any deliberate v1 comparison separately.

The application protocols are:

- `/mycelium-interop-test/1.0.0` — browser-initiated JSON echo stream.
- `/mycelium-interop-reverse/1.0.0` — Python-initiated newline-delimited JSON request/response stream.

These are POC-only test protocols. They are not Mycelium's existing packet protocol.

### 1.3 Connection and stream lifecycle

1. **Python starts as the listener.** In [python/peer.py](../browser-python-webrtc-direct-poc/python/peer.py), `run()` loads or creates the persisted Ed25519 key, configures `WebRTCDirectTransport` with `enable_sdp_http_harness=False` and `ice_servers=[]`, creates a libp2p host, registers the echo stream handler, and listens on `/ip4/<listen-host>/udp/<port>/webrtc-direct`. For the deployed test endpoint, the listener used UDP 32000 and advertised the VPS public IPv4 address. The generated full multiaddress, including the current `certhash` and Peer ID, is printed at startup.
2. **Browser starts a dial-only libp2p node.** In `main.js`, `createLibp2p` is configured with exactly one transport: `webRTCDirect({ dialerVersion })`. No WebSocket signaling transport, TURN server, relay transport, or fallback transport is configured. The browser registers `handlePythonInitiatedStream` for the reverse protocol with `maxInboundStreams: 1`.
3. **Browser dials the advertised address.** The operator supplies the current complete multiaddress. The browser checks that it includes `/webrtc-direct/`, `/certhash/`, and `/p2p/`, then calls `node.dial()` with a 45-second timeout. It compares `connection.remotePeer` with the Peer ID embedded in the address. A mismatch fails the attempt.
4. **WebRTC Direct negotiates directly.** The browser sends the direct ICE/STUN connection request to the listener's public UDP socket. The listener derives the corresponding offer information from that request; the dialer derives the listener's synthetic answer from the multiaddress. There is no separate SDP broker. No external ICE server is configured in the POC. This use of STUN binding messages is part of WebRTC Direct itself; it does not mean that a separate public STUN or signaling server was used.
5. **ICE and DTLS establish the connection.** ICE connectivity checks select a candidate pair. WebRTC DTLS secures the data transport, and the certificate fingerprint must match the multiaddress `certhash`. The pinned libp2p WebRTC transport documentation describes a Noise XX handshake after WebRTC establishment; that handshake authenticates the libp2p Peer ID by proving control of its private key. The POC reports the authenticated `connection.remotePeer`, the remote `/webrtc-direct` address, ICE state, DTLS state, and selected candidate-pair information where the browser exposes it.
6. **Browser opens the echo stream.** `node.dialProtocol(connection.remotePeer, protocol)` negotiates the echo protocol. The browser sends JSON with an ID and payload, closes the stream, and validates the response's type, request ID, payload, Python Peer ID, and browser Peer ID.
7. **Python opens a second stream on the established connection.** After the echo handler closes its stream, `send_reverse_exchange()` calls `host.new_stream(remote_peer, [TProtocol(REVERSE_PROTOCOL)])`. It sends a bounded newline-delimited request and validates the response, request ID, both Peer IDs, and returned payload.
8. **Browser validates and answers the reverse stream.** `handlePythonInitiatedStream()` checks that the stream's authenticated `connection.remotePeer` is the expected Python Peer ID and that `connection.id` equals the original dial's connection ID. It validates the request, sends the response, closes the stream, and resolves a separately reported reverse-test result. The browser-side check proves that the reverse stream arrived on the same connection in the tested session. Python selects a stream to the remote Peer ID using `host.new_stream`; it does not separately assert a connection ID in its own code.

The POC implementation is in [browser/main.js](../browser-python-webrtc-direct-poc/browser/main.js) (`handlePythonInitiatedStream`, `createReverseExchangeWaiter`, the start/connect handlers) and [python/peer.py](../browser-python-webrtc-direct-poc/python/peer.py) (`run`, `create_stream_handler`, `send_reverse_exchange`). The deployment and reproduction notes are in the POC [README.md](../browser-python-webrtc-direct-poc/README.md).

### 1.4 Reproduction configuration

The essential listener configuration is:

```python
WebRTCDirectTransport(
    private_key=key_pair.private_key,
    config=WebRTCTransportConfig(
        enable_sdp_http_harness=False,
        ice_servers=[],
    ),
)
```

The public listener must bind the UDP port and advertise the externally reachable IPv4 address. On the existing POC host, the shape of the command is:

```sh
.venv/bin/python python/peer.py \
  --listen-host 0.0.0.0 \
  --port 32000 \
  --advertise-ip <verified-public-ip> \
  --data-dir <persistent-private-data-directory>
```

The browser must be loaded in a trusted HTTPS context on the remote device. Start the browser node, leave the dialer version explicitly set to v2 for the recommended run, paste the **current** `LISTEN_MULTIADDR`, and start the connection test. The browser's Vite preview should serve a production build; do not expose its development server for a public test.

Do not treat the sample address from a previous run as permanent: the Python Peer ID can remain stable while its DTLS `certhash` changes. Use the address printed by the currently running listener.

## 2. External test evidence

The following is **operator-reported evidence**, not a raw-log review:

| Test | Reported observations | What it establishes |
|---|---|---|
| Desktop browser | Direct WebRTC Direct over UDP; ICE and DTLS established; authenticated libp2p peer connection; browser-initiated stream succeeded; Python-initiated stream and response succeeded over the same connection; connection IDs matched; Python Peer ID matched the other test. | js-libp2p browser dialer interoperated with the py-libp2p listener over the desktop's tested network path. |
| iPhone on cellular | The same reported transport, ICE/DTLS, authentication, echo, reverse-stream, and matching-connection-ID results; the same Python Peer ID. | The same protocol worked from a second browser/device on a cellular network, not only from the desktop's network. |

The report explicitly says no TURN, Circuit Relay, or signaling broker carried the connection. Combined with the configured single WebRTC Direct transport and the public UDP listener, this is strong evidence for direct browser-to-Python connectivity on these two network paths.

The supplied summary did **not** include raw logs, exact candidate types/addresses/ports, ICE state snapshots, DTLS stats, elapsed times, browser Peer IDs, or the selected v1/v2 dialer value. This handover therefore does not invent or publish those values. Preserve sanitized logs and the dialer-version selection in future test records.

These results do not establish universal NAT traversal, browser-to-browser WebRTC Direct, Python-to-Python interoperability under all configurations, Mycelium application compatibility, reconnect behavior, or production-scale capacity. The current report establishes only the two stated external test paths and the tested POC protocols.

## 3. POC limitations and risks

| Area | Current limitation / evidence | Integration implication |
|---|---|---|
| Topology | **Verified:** The browser uses a WebRTC Direct dialer. The pinned transport documentation states browsers cannot listen on WebRTC Direct addresses because they cannot open UDP ports. | The demonstrated path is browser-to-public native listener. It does not replace browser-to-browser signaling and does not make browser peers generally reachable as inbound targets. |
| Identity continuity | **Verified:** Python persists its Ed25519 libp2p key. Browser code supplies no key or datastore to `createLibp2p`, so its libp2p identity is generated for the node instance. The POC has no Mycelium P-256 binding. | Production must persist transport identity as appropriate and authenticate an explicit P-256-to-Peer-ID binding before treating a libp2p peer as a Mycelium person or author. |
| Address lifecycle | **Verified:** The address includes an ephemeral WebRTC certificate hash. The POC does not persist the DTLS certificate; a restart may invalidate old multiaddresses even when the Peer ID stays the same. | Address advertisements need expiry, refresh, and replacement. A stale address must fail cleanly and trigger rediscovery. |
| Discovery | **Verified:** The test copies a full multiaddress into the browser. The POC does not implement Mycelium peer discovery or candidate recovery. | Add a Mycelium-compatible source for authenticated, expiring transport addresses; do not make a signaling server carry application data. |
| Reconnection | **Verified:** The POC provides manual start/dial, timeouts, and stream cleanup, but no production reconnection coordinator, candidate refresh, or automatic redial policy. | Reuse/adapt Mycelium's recovery coordinator only after a transport-specific connection lifecycle and stale-address policy are defined. |
| Stream concurrency | **Verified:** The browser has one global pending reverse-exchange waiter and caps the reverse handler at one inbound stream. Python installs a stream handler without a POC-specific per-peer/global stream policy. | Define stream limits, per-peer quotas, fairness, and cancellation behavior before accepting public application traffic. |
| Framing and payloads | **Verified:** The POC exercises small JSON messages, with 1 MiB bounds and newline framing for the reverse stream. It does not test Mycelium object batches, large messages, stream backpressure under load, or long-lived streams. | Specify robust framing, byte limits, backpressure, stream reset, timeout, and cancellation handling. Stream read boundaries must not be treated as message boundaries. |
| Cleanup/observability | **Verified:** Application streams are closed; the browser stops its node on page unload. The POC also instruments `RTCPeerConnection` objects for diagnostics and keeps them in a page-global array. It is not a long-running lifecycle/metrics implementation. | Replace test instrumentation with bounded production telemetry and explicitly close connections, handlers, and tasks on peer removal or shutdown. |
| Authentication | **Verified:** Libp2p authenticates the transport Peer ID; the POC also checks Peer IDs in its test payloads. It does not authenticate Mycelium P-256 authors or trust relationships. | Noise/Peer ID authentication is necessary but not a substitute for Mycelium identity/profile and object signature verification. |
| Abuse/privacy | **Verified:** A public UDP listener accepts direct dials; diagnostic UI can expose public addresses and candidate details. No production authorization, application policy, or privacy minimization is implemented by this POC. | Add rate/resource controls and redact candidate/address logs appropriately. Do not infer Mycelium authorization solely from successful transport authentication. |
| Scale/durability | **Not tested:** No load, soak, churn, hostile-peer, mobile backgrounding, browser sleep/wake, or operational failover tests were reported. | Treat availability, resource envelopes, and library operational maturity as open work, not as demonstrated behavior. |

An additional project-level limitation is that this POC uses neither Mycelium's packet contract nor its object/signature contract. A successful echo is transport evidence, not proof of feed sync, FIND, replication, deletion, or garbage collection.

## 4. Existing Mycelium architecture

The following describes the checked-in application source, not a proposed architecture.

### 4.1 Connection and signaling

- The browser's `connectToSignalling()` in [src/p2p/signalling.ts](../src/p2p/signalling.ts) opens the configured WebSocket, defaulting to `wss://discover.unfilter.ing:8443`, registers the Mycelium fingerprint, and routes peer lists, discovery results, and signaling messages.
- [src/App.tsx](../src/App.tsx) consumes peer lists and discovery results, resolves authenticated signaling identities, manages peer managers, and wires peer recovery. `processDecryptedPeerSignal` validates the recipient and peer state before calling `PeerConnectionManager.handleSignal()`.
- `PeerConnectionManager` in [src/p2p/webrtc.ts](../src/p2p/webrtc.ts) creates browser `RTCPeerConnection`s and a JSON `RTCDataChannel`. It owns offer/answer election and glare handling, negotiation IDs, ICE candidate queuing/flushing, state monitoring, keepalive, packet dispatch, and connection teardown.
- Browser offers, answers, and ICE candidates are wrapped by `createPeerSignalEnvelope()` / `openPeerSignalEnvelope()` in [src/crypto/peer-signalling.ts](../src/crypto/peer-signalling.ts). The envelope is signed by the Mycelium P-256 signing key and encrypted to a peer encryption key; it carries sender, recipient, negotiation ID, message type, expiry, message ID, nonce, ciphertext, and signature. The receiver checks the identity/profile binding, destination, negotiation/type, expiry, signature, and replay guard.
- [mycelium-server/server.py](../mycelium-server/server.py) registers online fingerprints and forwards or queues both legacy plaintext signaling and validated encrypted envelopes. It does not decrypt the encrypted signaling envelope and does not carry the established WebRTC application's data channel.

There is a current browser/Python negotiation mismatch to address independently of the POC. `connectToSignalling()` rejects plaintext `offer`, `answer`, and `ice-candidate` messages. The current Python `PeerNode.run()` / `PeerNode.handle_signal()` path in [mycelium-peer/bot/peer.py](../mycelium-peer/bot/peer.py) handles those plaintext message types and does not dispatch `encrypted-signal` to the browser envelope decryption path. The signaling server can forward encrypted envelopes, but the Python peer does not currently consume them. Therefore, the isolated WebRTC Direct POC's success must not be read as proof that the existing production browser and Python peers already negotiate with each other.

### 4.2 Mycelium packet, identity, and object layers

- Browser and Python application packets use `protocol: "mycelium"`, version 1, packet ID, type, timestamp, sender, recipient, payload, and signature. Browser definitions and canonicalization are in [src/p2p/protocol.ts](../src/p2p/protocol.ts); Python's matching contract and cross-language canonicalization are in [mycelium-peer/bot/protocol.py](../mycelium-peer/bot/protocol.py).
- Browser identities use ECDSA P-256 and SHA-256 signatures in [src/crypto/identity.ts](../src/crypto/identity.ts). `deriveFingerprint()` hashes the whitespace-stripped base64 SPKI public-key text and uses the first eight digest bytes as the colon-separated Mycelium fingerprint. `loadOrCreateLocalIdentity()` persists the browser identity and encryption key records via [src/identity-lifecycle.ts](../src/identity-lifecycle.ts) and [src/storage/idb.ts](../src/storage/idb.ts).
- Python's current Mycelium `Identity` and `fingerprint()` in `mycelium-peer/bot/protocol.py` use the compatible P-256 public key/fingerprint and signature semantics. `PeerNode._authenticate_profile()` in `mycelium-peer/bot/peer.py` checks that the signed profile public key fingerprints to the claimed peer, verifies its signed packet, and records the remote P-256 key for subsequent packet verification.
- The POC libp2p Peer ID is a separate transport identity. Neither a Peer ID nor a WebRTC certificate hash is a Mycelium author key, object ID, or signature.
- Mycelium objects are validated and signed by the existing object layer: [src/object-layer/envelope.ts](../src/object-layer/envelope.ts), [src/object-layer/identity-object.ts](../src/object-layer/identity-object.ts), and [src/object-layer/transport.ts](../src/object-layer/transport.ts). Browser objects are stored in IndexedDB by [src/object-layer/local-store.ts](../src/object-layer/local-store.ts); the Python peer uses [mycelium-peer/bot/store.py](../mycelium-peer/bot/store.py) and SQLite.
- `FIND`, `FIND_RESPONSE`, object batches, organic replication, delete-request objects/tombstones, and storage garbage collection remain Mycelium application semantics. Relevant code includes [src/object-layer/find-client.ts](../src/object-layer/find-client.ts), `respondToFindPacket()` / `receiveAndReplicate()` in [src/object-layer/transport.ts](../src/object-layer/transport.ts), [src/object-layer/deletion.ts](../src/object-layer/deletion.ts), and [src/object-layer/storage-gc.ts](../src/object-layer/storage-gc.ts).

### 4.3 Existing adapter seam and its limit

`ObjectTransport` in [src/object-layer/types.ts](../src/object-layer/types.ts) exposes `connectedPeers()`, `send(peerId, packet)`, and `onPacket(handler)`. `PeerConnectionObjectTransport` in [src/p2p/object-transport.ts](../src/p2p/object-transport.ts) implements it over current `PeerConnectionManager`s and passes `OBJECT_STORE`, `OBJECT_BATCH`, `FIND`, and `FIND_RESPONSE`. `wrapFindTransport()` in [src/object-layer/find-transport-adapter.ts](../src/object-layer/find-transport-adapter.ts) adapts this to the FIND client.

This is a strong seam for the object-distribution subsystem, but **not yet the whole networking boundary**. `PeerConnectionManager` and `App.tsx` also directly own or route `HELLO`, PING/PONG, profiles, identity-profile requests, `POST_REQUEST`, connection observations, liveness, feed sync, and peer recovery. A migration must provide a broader authenticated peer-session/packet adapter and then expose its object subset as `ObjectTransport`; replacing only `PeerConnectionObjectTransport` would leave substantial behavior coupled to the old data channel.

## 5. Proposed integration architecture

### 5.1 Keep Mycelium identity authoritative

**Recommendation:** Keep the existing P-256 identity as the sole Mycelium author and social identity. Keep object signatures, IDs, key bindings, sequence behavior, trust/blocked-peer semantics, and historical verification unchanged.

Give each libp2p host a separate, persistent transport key. A Noise handshake should authenticate the remote libp2p Peer ID; then the application should verify a Mycelium-signed transport binding that associates:

- the Mycelium public key and derived fingerprint;
- the libp2p Peer ID;
- binding schema/version and network namespace;
- a monotonic revision or sequence;
- validity/expiry and, if the transport address is included, its address lease.

The signature must be made by the existing Mycelium P-256 identity and verified against a valid signed Mycelium identity object/profile. The binding is not itself a replacement author identity. Transport-key rotation should publish a new binding signed by the unchanged P-256 identity; peers must handle revocation, stale records, rollback, and key recovery. The existing Mycelium fingerprint is only 64 bits, so the binding and identity validation should also compare the full P-256 public key rather than relying on fingerprint equality alone.

Do not derive or substitute Mycelium authorship from the POC's Ed25519 Peer ID. Reusing the P-256 key as a libp2p key is a possible research question, not an assumption: key encoding, signature support, browser/Python compatibility, and the existing identity's semantics would all require explicit validation. Separate keys plus a signed binding match the POC's demonstrated model and reduce migration risk.

### 5.2 Use a peer-session adapter; keep object semantics above it

**Recommendation:** Add a libp2p-backed authenticated session implementation beneath existing Mycelium packet handling:

1. Resolve a Mycelium peer to its signed transport binding and current WebRTC Direct multiaddress.
2. Dial using the libp2p Peer ID and verify the Noise-authenticated remote Peer ID matches the binding.
3. Verify the binding's P-256 signature and policy before marking the session as an authenticated Mycelium peer.
4. Negotiate a versioned Mycelium application stream protocol. Send existing signed Mycelium packets over a documented framing format with explicit size limits, backpressure, cancellation, and stream lifecycle rules.
5. Dispatch the same packet types to existing Mycelium handlers. Preserve object validation and storage behavior.
6. Implement `ObjectTransport` as a view over authenticated sessions so FIND and replication callers do not depend on WebRTC or libp2p APIs.

A single long-lived framed packet stream per peer is a reasonable minimal first experiment; additional streams should be introduced only where they improve isolation or large-object flow control. Do not assume one stream write equals one packet read. Frame parsing must support split and coalesced reads.

The existing Mycelium packet envelope and P-256 signatures should remain the authority for Mycelium packet/application authenticity. The libp2p secure connection supplies transport authentication and confidentiality; it does not replace application-level validation.

### 5.3 Discovery and reachability

WebRTC Direct itself needs a dialable UDP address, certificate hash, and libp2p Peer ID. The existing peer pool and candidate recovery mostly identify Mycelium peers; they will need an authenticated mapping to current transport addresses.

**Recommendation:** First reuse existing Mycelium discovery/peer-candidate mechanisms as optional address-distribution helpers. Publish signed, expiring transport bindings/address records and refresh them when the listener restarts or its address/certificate changes. A discovery server may store or forward those records and help peers find one another; it must not terminate or relay application streams. Connected peers and manually shared signed records can also provide contacts. No mandatory central fallback is needed for a peer that already has a valid address.

Do not add Kademlia or PubSub for object discovery. Mycelium FIND and organic replication remain unchanged. Do not add Circuit Relay or TURN to this direct-only integration.

The existing signaling service can continue to help the legacy WebRTC path during migration. The POC does not remove that dependency for browser-to-browser connections. If the requirement is that browsers must establish new browser-to-browser connections without any signaling helper, that is a separate unresolved transport/discovery problem; this POC does not solve it. A browser can dial a public Python/native WebRTC Direct listener but cannot itself become a WebRTC Direct listener.

## 6. Parallel migration and staged implementation

Keep the old network available until the new path has proven application-level compatibility, recovery, and data continuity. Isolate libp2p host configuration, transport keys, advertised addresses, peer-session state, and feature flags from the old WebRTC managers. The application object model and signatures should remain the same; duplicate object reception across two paths should remain safe through existing validation, object-ID deduplication, and tombstone rules.

| Stage | Objective and likely code areas | Acceptance criteria / main risk |
|---|---|---|
| 0. Design agreement | Document peer-ID binding, browser-to-browser scope, address leases, packet framing, and network namespace. No code changes. | Explicit go/no-go on the browser-listener limitation and identity-binding authority. |
| 1. Freeze POC baseline | Record exact package lockfiles, selected WebRTC Direct dial version, sanitized desktop/iPhone diagnostics, and persistent Python Peer ID behavior. POC [README](../browser-python-webrtc-direct-poc/README.md), [main.js](../browser-python-webrtc-direct-poc/browser/main.js), [peer.py](../browser-python-webrtc-direct-poc/python/peer.py). | Reproduce browser-to-Python echo and reverse stream on both external paths with no broker/relay; record ICE/DTLS and connection IDs. This is a baseline, not application integration. |
| 2. Identity binding and persistence | Add transport identity persistence and a signed P-256 binding in browser identity/profile lifecycle and Python identity/profile code; add shared cross-language fixtures/tests. Likely areas: [src/crypto](../src/crypto), [src/identity-lifecycle.ts](../src/identity-lifecycle.ts), [src/object-layer/identity-object.ts](../src/object-layer/identity-object.ts), [mycelium-peer/bot/protocol.py](../mycelium-peer/bot/protocol.py). | Reject wrong Peer ID, wrong Mycelium key, expired/replayed/rolled-back binding, and changed transport key without a valid P-256 update. Preserve historical object verification. |
| 3. Address discovery and recovery | Add current multiaddr/binding publication and expiry, transport-aware candidate resolution, and stale-address refresh. Likely areas: [src/p2p/peer-recovery.ts](../src/p2p/peer-recovery.ts), [src/p2p/signalling.ts](../src/p2p/signalling.ts), [mycelium-server/server.py](../mycelium-server/server.py), Python peer-pool code. | A known Mycelium candidate resolves to a valid binding/address; restart refreshes the certificate hash without changing the author identity. Server carries metadata only, not application traffic. |
| 4. Browser peer-session adapter | Add an opt-in browser libp2p host and authenticated Mycelium packet stream; bridge it to peer status, metadata, liveness, and recovery. Likely areas: new adapter under [src/p2p](../src/p2p), [src/App.tsx](../src/App.tsx), and the session/ObjectTransport interfaces. | Browser connects to the public Python listener, verifies both identity layers, exchanges packet-contract fixtures, and cleans up on timeout, disconnect, page shutdown, and retry. Existing WebRTC path remains usable. |
| 5. Python peer-session adapter | Add py-libp2p host/stream handling alongside the existing `aiortc` PeerLink path; adapt packet handling without changing object semantics. Likely areas: [mycelium-peer/bot/peer.py](../mycelium-peer/bot/peer.py), [protocol.py](../mycelium-peer/bot/protocol.py), tests and requirements isolated to the experimental deployment. | Python and browser exchange signed P-256 Mycelium packets over the libp2p stream; malformed, unauthenticated, oversized, and rate-limited traffic is rejected. No production cutover. |
| 6. Object transport integration | Implement the libp2p-backed `ObjectTransport`; exercise object store/batch and FIND through existing object-layer functions. Likely areas: [src/p2p/object-transport.ts](../src/p2p/object-transport.ts), [src/object-layer/types.ts](../src/object-layer/types.ts), [src/object-layer/transport.ts](../src/object-layer/transport.ts), matching Python handlers. | Cross-language object round trip, duplicate delivery, recursive FIND, replication, tombstone propagation, and GC behavior preserve existing fixtures and invariants. |
| 7. Parallel/shadow operation | Run old and new transports under separate configuration and connection-state namespaces. Compare peer reachability and object continuity; avoid changing the canonical object format or author key. | Existing production sessions continue unaffected; replicated objects validate identically; shutting down the experimental network does not lose local objects or alter identities. |
| 8. Canary and migration decision | Enable a small opt-in peer set. Keep rollback to the old path. Measure churn, resource use, stale-address frequency, reconnection, and browser support. | Only consider wider migration after sustained operation and data continuity are demonstrated. Do not retire the old path based only on the POC tests. |

## 7. Open decisions and test gaps

1. Is browser-to-browser connectivity without a signaling helper a requirement for this integration, or is the first scope browser-to-public-native-peer only?
2. Which peers can reliably offer a public, stable UDP WebRTC Direct listener? What is the expected success rate for peers behind carrier-grade NAT or restrictive firewalls?
3. What is the signed transport-binding schema, its storage/distribution mechanism, expiry, revocation, and conflict resolution?
4. Should browser transport keys remain stable across reloads, and what recovery/export policy protects them? How are Python listener keys backed up and rotated?
5. Should one framed Mycelium packet stream carry all control/object packets, or should large object transfer use separate protocol streams?
6. What per-peer/global limits, flow-control policy, and connection/resource-manager settings are required for hostile public traffic?
7. Which version of the WebRTC Direct dial flow was selected in the reported external runs? The UI defaults to v2, and the Python listener accepts v1 and v2, but the run report did not record the selection.
8. What user-visible policy applies when a peer's libp2p key changes but its Mycelium P-256 identity remains valid?
9. How should the existing signaling server's peer-pool and online-peer views coexist with signed multiaddr records and decentralized candidate gossip?
10. The POC did not test large Mycelium objects, FIND/replication, long-lived connections, churn, resource exhaustion, browser sleep/wake, or the current production Python/browser signaling mismatch.

## Recommendation

Proceed to Stage 0 and then a separately authorized integration experiment, not a wholesale network replacement. The transport result is strong enough to justify implementation work for browser-to-public-native-peer connectivity. It is not evidence that every Mycelium peer can listen, that browser-to-browser connection establishment no longer needs signaling, or that libp2p identity can replace Mycelium identity.

The lowest-risk direction is to preserve Mycelium's existing P-256 and object/application layers, introduce a signed transport-identity binding, add a libp2p peer-session adapter, and make the existing `ObjectTransport` operate over that adapter. Keep the existing network and signaling service intact during parallel operation. No Kademlia, PubSub, TURN, Circuit Relay, or application-data relay is required by this proposal.
