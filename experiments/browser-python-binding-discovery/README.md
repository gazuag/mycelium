# Browser/Python signed transport-binding discovery test

This runner exercises the real browser and Python transport-binding clients against an isolated instance of `mycelium-server/server.py`. It creates a temporary TLS certificate and SQLite database, starts a real optional Python `PeerNode` using the py-libp2p adapter, starts Chromium with the production `BrowserLibp2pTransport`, and connects both clients to the same local discovery WebSocket.

Run from the repository root:

```bash
node experiments/browser-python-binding-discovery/run.mjs
```

The runner checks that Python publishes a signed binding and reaches revision 1, Chromium publishes revisions 0 and 1, Chromium retrieves and verifies the Python binding (including its Mycelium fingerprint, Peer ID, and revision), and Python retrieves and verifies the browser binding. It also checks that Python maps the browser transport Peer ID to the expected Mycelium fingerprint and selects the address from the verified signed binding.

The advertised WebRTC Direct addresses deliberately use the documentation/test IP `8.8.8.8`; the Python listener itself binds to loopback. The runner does not dial either advertised address and does not establish public-network reachability. It validates discovery, signatures, revisions, and identity mapping only. The separate `experiments/browser-python-framed-direct-test/` runner validates the browser-to-Python direct stream and P-256 application-profile authentication, but uses a test-only transport Peer ID resolver rather than discovery. These two tests therefore cover complementary halves of the integration; they do not yet prove a single public-network connection using the production binding lookup path.

All server state, TLS material, and process data are temporary and cleaned up when the runner exits. It does not contact or modify the production discovery service on port 8443, and it does not deploy or restart any production service.
