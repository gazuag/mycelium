# Public browser/VPS discovery-bound session test

This test uses the Strato VPS as a publicly reachable Python WebRTC Direct listener and the actual production discovery service on `wss://discover.unfilter.ing:8443`. The VPS peer runs the current Mycelium `PeerNode` and optional py-libp2p adapter on UDP 32000. Chromium uses the production browser transport, signed-binding lookup, and `BrowserLibp2pPeerSessionAdapter` to fetch the signed VPS lease and open a direct session. It then exchanges Mycelium packets and authenticates the P-256 profiles.

The browser publishes a signed placeholder loopback lease only so the Python peer can map the browser's incoming transport Peer ID to its Mycelium fingerprint. Python never dials that placeholder. The browser dials the real public VPS address from the verified Python binding. The placeholder is test-only and is not used by production code.

Run `node experiments/browser-python-vps-session/run.mjs` from the repository root while the temporary VPS peer is running. The VPS peer launcher and deployment steps are documented in the project handover notes. The runner does not alter the production discovery schema beyond the additive transport-binding protocol already deployed, and it does not alter unrelated VPS services.


## Verified result (27 November 2026)

The public VPS test established a direct browser-to-VPS WebRTC Direct stream using the production signed-binding lookup and `BrowserLibp2pPeerSessionAdapter`. Both directions authenticated the remote Mycelium P-256 identity and exchanged application packets. The same browser/VPS pair then closed and re-established the direct session successfully, with a second successful P-256 authentication. The final runner's last assertion initially referenced a non-existent helper field (`publicKeyMatchesExpected`); the captured authentication event contains the actual public key and fingerprint, matching the browser identity. This was an assertion-only mismatch, not a transport or authentication failure.

The VPS test peer and its temporary state were removed after testing. The old standalone WebRTC Direct POC UI/peer services were disabled; their source remains on the VPS, but generated dependencies, virtual environments, caches and build output were removed.
