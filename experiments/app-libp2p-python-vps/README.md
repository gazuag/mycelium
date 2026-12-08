# Public browser/Python libp2p staging test

This opt-in experiment connects Chromium on the Mac to the real Python `PeerNode` running on the isolated Google test VPS. It does not deploy the app or change production services.

## One-time prerequisites

- Node 22, project dependencies, and Playwright Chromium installed locally.
- `cloudflared` installed locally. The runner creates a temporary Quick Tunnel to the isolated local discovery server and shuts it down afterward.
- SSH alias `google` (or `VPS_SSH_ALIAS`) configured for the test VPS.
- A Python 3.11 virtual environment at:
  `~/mycelium-shared-networking-poc-vps/python-staging-20261202/venv`
- That environment must contain `libp2p[webrtc]==0.8.2`, `aiohttp`, `cryptography`, `websockets`, and `fastecdsa==2.3.2`. The current Debian 13 test VM has no compiler, so its `fastecdsa` wheel was built separately for CPython 3.11/Linux x86_64 and installed into this venv.
- The test VPS firewall must allow UDP `43091` from the Mac's current public IPv4 `/32`, targeted to the `mycelium-vps-poc` network tag. The runner checks that the port is free but does not create firewall rules.
- The existing test relay multiaddr is required so the browser can publish a signed local binding. It is used for setup/addressability only; the application connection is asserted to be direct.

## Run

```sh
VPS_PUBLIC_IP=35.208.190.107 \
VPS_ALLOWED_SOURCE_IP=<mac-public-ipv4> \
VPS_UDP_PORT=43091 \
VPS_TEST_RELAY_MULTIADDR='/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie' \
npm run test:libp2p-vps-python
```

Optional overrides: `VPS_SSH_ALIAS`, `VPS_REMOTE_HOME`, and `MYCELIUM_SERVER_PYTHON`.

## What it verifies

- The current `mycelium-peer/bot` source is uploaded to the staging directory. Only that remote copy is changed to the isolated namespace `mycelium:libp2p-vps-e2e`.
- The Python peer publishes its signed identity profile and signed WebRTC Direct binding to a temporary discovery database.
- Chromium verifies the binding and profile, then opens a direct WebRTC Direct application session to the Python peer.
- Signed object storage, FIND retrieval, invalid-object-signature rejection, browser reload recovery, graceful peer restart, abrupt peer crash/restart, identity continuity, and object persistence.
- The selected ICE candidate pair must be direct, and the runner fails if the application connection uses the relay.

The runner stops the temporary peer, Cloudflare tunnel, browser, Vite server, and local discovery server. It removes the peer's temporary data/logs and uploaded source copy when cleanup succeeds. The Python venv is retained for repeat runs. If the peer cannot be stopped, its data directory is deliberately left in place rather than deleting files underneath a running process.

The firewall rule is not removed automatically; delete the temporary UDP ingress rule after staging is complete. Existing production discovery/relay services, keys, data, and runtime defaults are not modified.
