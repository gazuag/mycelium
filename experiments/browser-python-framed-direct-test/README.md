# Browser ↔ Python Mycelium peer-session test

This local experiment exercises the actual optional Python `Libp2pTransport` and `PeerNode` packet handlers from Chromium over loopback WebRTC Direct. It is separate from the production app and does not modify or deploy any service.

Run it from the repository root after installing the root Node dependencies and the optional py-libp2p dependencies in `browser-python-webrtc-direct-poc/.venv`:

```sh
nvm use default
node experiments/browser-python-framed-direct-test/run.mjs
```

The runner starts a temporary Python `PeerNode`, starts Vite, launches Chromium, and tears the processes down afterwards. It creates fresh temporary P-256 and Ed25519 identities for each run. The browser verifies the Python peer's signed `PROFILE_UPDATE`, sends its own P-256-signed `PROFILE_UPDATE`, and waits for the Python peer's `POST_REQUEST`, which is emitted only after the existing `_authenticate_profile` handler accepts the browser identity. The Python harness also confirms that the authenticated public key matches the generated test identity.

**Important test boundary:** the Python harness overrides the transport-peer resolver to map the incoming test Peer ID to the generated Mycelium fingerprint. This deliberately bypasses signed transport-binding discovery so the test isolates the stream adapter and application packet authentication. Production code resolves that mapping only from fetched, verified, unexpired signed transport bindings. The test uses loopback and must not be used as a production configuration.
