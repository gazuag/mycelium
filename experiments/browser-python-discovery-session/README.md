# Browser/Python HTTPS bootstrap direct-session test

This is the cross-runtime bootstrap and application-session test. It starts an isolated discovery service, a temporary HTTPS static binding source, the real Python `PeerNode` with py-libp2p WebRTC Direct, and Chromium using the production browser transport, bootstrap fetcher, peer-session adapter, and existing `PeerConnectionManager`.

Run from the repository root:

```bash
node experiments/browser-python-discovery-session/run.mjs
```

Both peers create P-256-signed transport bindings. The HTTPS source serves both exact signed records. After publishing the records, the runner shuts down discovery. Python then fetches the browser's binding through its production `fetch_bootstrap_sources()` path and loads the Peer ID-to-Mycelium-identity mapping from its persistent cache. Chromium independently fetches Python's binding through `fetchBootstrapSources()`. Neither peer uses discovery for bootstrap lookup or for the application session.

Chromium uses the production `BrowserLibp2pPeerSessionAdapter` to open the real `/mycelium/peer-session/1.0.0` stream. The adapter verifies the signed binding, selects the active address lease, authenticates the remote transport Peer ID, and attaches the framed stream to the existing application `PeerConnectionManager`. The manager performs the normal HELLO/capability exchange, verifies Python's P-256-signed profile, sends the browser's signed profile, and receives Python's normal `POST_REQUEST` callback. Python independently authenticates the browser's actual Mycelium public key.

The local HTTPS host uses a temporary test CA; Python trusts that CA for this test process and Chromium ignores its test certificate error. This verifies the HTTPS fetch path and signature checks against a static-host-style endpoint, but not a public certificate chain or public hosting availability.

For local execution only, the signed Python lease uses synthetic `8.8.8.8` and a test-only node proxy translates the selected address back to Python's actual loopback listener. Chromium uses a test-only `createNode` factory with a permissive connection gater so the proxy can reach loopback; production address policy is unchanged. The browser advertises a Circuit Relay `/webrtc` address, not a public `/webrtc-direct` listener. Python verifies and maps that binding, but its production direct-address selector deliberately excludes relay-only addresses. The browser is therefore the direct dialer in this test. This is not a public-internet or NAT-traversal test.

After authentication, Python opens ten sequential outbound Identify streams over the established connection. It parses every browser response and requires a public key; all ten succeed. This proves that Python can initiate new libp2p streams back to the browser once the application session is established. An additional early-stream probe during initial connection setup was rejected by the browser, so the test intentionally waits for application authentication before opening these streams.

The runner then exercises the existing object packet path over the same session. Chromium sends valid signed v3 objects through `OBJECT_STORE` and `OBJECT_BATCH`; Python verifies and stores them. Python sends those packet types back, and Chromium validates the received objects. Both peers also complete a real `FIND` / `FIND_RESPONSE` round-trip. Finally, the runner closes the session and verifies clean Python-side link cleanup. Reconnect is deliberately not part of this source-bootstrap test.

True Python-initiated connection establishment to a browser behind NAT remains unsupported by the pinned py-libp2p 0.8.2 dependency: its `WebRTCPrivateTransport.dial()` currently raises `NotImplementedError` because the relay-based SDP/ICE signaling path is not wired up. This is separate from the working reverse stream test above. A real reverse-dial/NAT matrix needs a completed private WebRTC transport or another supported relay path.

All services, certificates, keys, stores, and browser state are temporary and local. The runner does not contact, restart, or modify production discovery services, release keys, endpoints, or VPS infrastructure. It does not test multi-peer FIND aggregation, replication across several libp2p peers, or tombstone/GC behaviour under network churn; those still need multi-peer canary coverage before cutover.
