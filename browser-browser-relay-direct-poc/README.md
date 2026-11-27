# Browser-to-browser libp2p relay/direct POC

This isolated POC demonstrates two browser libp2p peers using a Circuit Relay
v2 connection only to exchange WebRTC signaling, then communicating over a
separate direct WebRTC connection. It uses `webRTC()`, not
`webRTCDirect()`. There is no DCUtR: this signaling flow does not need it.

The relay does not provide peer discovery. Copy and paste the relay address
into each tab, then manually exchange each browser's advertised WebRTC
multiaddr. Browser peers and the relay use ephemeral libp2p identities.

This directory is intentionally self-contained and does not integrate with
Mycelium or its application protocols. There is no Kademlia, PubSub, TURN,
application-data relay, Mycelium identity, MYP, FIND, storage, replication,
tombstones, garbage collection, or production integration.

## Requirements and install

Use Node.js 20.19.0 or newer. With the project-local nvm version installed,
run `nvm use 22.12.0` in the project terminal. The project pins libp2p 3.5.1,
`@libp2p/webrtc` 7.0.2, Circuit Relay 4.2.18, identify 4.1.19, websockets
10.1.26, noise 17.0.7, yamux 8.0.8, multiaddr 13.0.3,
multiaddr-matcher 3.0.2, and Vite 6.4.6.

From this directory:

```sh
npm ci
```

No system Node installation is changed.


## Isolated VPS WSS relay

The relay can optionally terminate TLS itself using the pinned libp2p
WebSockets listener. This is independent of the local default and does not
require a reverse proxy. The secure listener binds only the configured
address/port and advertises a `/dns4/<host>/tcp/<port>/tls/ws/p2p/<peerId>`
multiaddr. The installed `@libp2p/websockets` version explicitly supports this
`/tls/ws` form and accepts TLS certificate options through `webSockets({
https: { cert, key } })`.

For the dedicated Debian 12 development VPS, create a separate deployment
folder and install the locked dependencies with Node.js 20.19+:

```sh
mkdir -p ~/mycelium-browser-browser-relay-direct-poc
# Copy only this directory's source files there; do not copy node_modules or dist.
npm ci
```

Run the relay as the unprivileged account with the existing certificate for
`webrtc-poc.unfilter.ing` (do not copy or edit the certificate):

```sh
RELAY_MODE=wss \
RELAY_BIND_HOST=0.0.0.0 \
RELAY_PORT=9443 \
RELAY_PUBLIC_HOST=webrtc-poc.unfilter.ing \
RELAY_TLS_CERT=/home/ig/.local/share/browser-python-webrtc-poc/certbot/config/live/webrtc-poc/fullchain.pem \
RELAY_TLS_KEY=/home/ig/.local/share/browser-python-webrtc-poc/certbot/config/live/webrtc-poc/privkey.pem \
npm run relay
```

The process prints a WSS multiaddr. Paste that full address into both browser
peers. The local default still binds only to `127.0.0.1:9090/ws` and is used
when `RELAY_MODE` is unset. The secure mode uses port 9443 by default; confirm that the VPS provider
firewall permits inbound TCP 9443 before attempting external tests. For a
second browser on a phone or another network, the POC also includes a tiny
HTTPS-only static file server. Build the UI (`npm run build`), copy only `dist/`
and this POC source to the VPS, then start it separately:

```sh
POC_UI_BIND_HOST=0.0.0.0 \
POC_UI_PORT=9444 \
POC_UI_TLS_CERT=/home/ig/.local/share/browser-python-webrtc-poc/certbot/config/live/webrtc-poc/fullchain.pem \
POC_UI_TLS_KEY=/home/ig/.local/share/browser-python-webrtc-poc/certbot/config/live/webrtc-poc/privkey.pem \
npm run ui
```

Open `https://webrtc-poc.unfilter.ing:9444/` on the second device, use the
relay multiaddr printed by the relay process, and exchange the two advertised
WebRTC addresses. The UI server accepts only GET/HEAD for files inside `dist/`,
sets restrictive response headers, and has no application API. Confirm that
the VPS provider firewall permits inbound TCP 9444 before attempting the
phone test. No DNS, firewall, systemd, certificate, or existing service
changes are part of this POC. Stop both temporary processes with Ctrl-C; they
close their listeners and release the ports. Do not configure them as
persistent services until the cross-network experiment is complete.

## Local two-tab test

Start the relay and browser UI in separate terminals:

```sh
npm run relay
```

```sh
npm run dev
```

Open `http://127.0.0.1:4176` in two tabs. In each tab:

1. Start the browser peer.
2. Paste the relay's complete `RELAY_DIAL_MULTIADDR`, including `/p2p/<peerId>`.
3. Select **Connect to relay and advertise**. The UI shows the browser's Peer
   ID and complete WebRTC multiaddr.
4. Copy one browser's full advertised address and paste it into the other tab.
   Send an echo payload; then reverse the direction to test the other peer.

The test uses the browser WebRTC implementation's default STUN-only
configuration; no TURN server is configured. The app opens a stream only on
the exact connection returned by dialing the pasted WebRTC address, after
checking `direct === true`, `limits == null`, a WebRTC transport address,
and verified selected ICE candidates that are not `relay`. Inbound streams
apply the same checks before reading a payload. Requests and responses are
limited to 1 KiB and operations have finite timeouts.

The advertised WebRTC multiaddr can retain `/p2p-circuit` in its prefix: that
is the route used to carry SDP/ICE signaling. It does not mean the resulting
WebRTC data connection is relayed. The guard therefore relies on libp2p's
`direct` classification and absence of relay limits, requires the `/webrtc`
transport address, and independently verifies the selected ICE candidate pair.
A relay-only circuit connection has `direct === false` and relay limits, so it
is rejected before an application stream is opened.

After both peers have established a direct connection, stop the relay and
exchange more echo messages. Existing direct connections should continue.
Restart the relay, restart both browser peers, exchange their newly advertised
addresses, and reconnect; relay restarts change its ephemeral identity.

## Negative and failure tests

- **Relay-only application guard:** after exchanging browser addresses, press
  **Test relay-only guard**. It removes `/webrtc` from the address, hangs up
  any existing connection to that peer, and dials the circuit-only address.
  The test passes only if the resulting connection is indirect/limited and
  `assertDirectConnection` refuses it. It must not open an app stream or send
  a payload. Re-establish direct connectivity afterward by dialing the full
  WebRTC address.
- **ICE relay-only failure:** stop and refresh one tab, open it as
  `http://127.0.0.1:4176/?iceTransportPolicy=relay`, and start its peer. This
  sets `iceTransportPolicy: 'relay'` while leaving TURN unconfigured. Exchange
  the addresses and attempt an echo. The WebRTC dial should fail or the ICE
  guard should reject an unverified/relay candidate pair; in either case the
  app protocol must not receive payload. The UI marks this mode explicitly.
  Reload the tab without the query parameter to return to the default mode.

## Diagnostics and cleanup

The diagnostic log records relay/WebRTC addresses, peer connection lifecycle
and ICE state history, connection classification, candidate pair evidence
(both candidate types, protocol, state, RTT and byte counters), application
guard decisions, and echo outcomes. Application payload contents are not
logged. Browser stats that do not expose a selected succeeded pair or both
candidate types fail closed. A failed WebRTC dial reports its ICE state history
and explicitly records that no application stream or payload was created.

Stop the relay with Ctrl-C, stop Vite with Ctrl-C, and stop each browser peer
with **Stop browser peer** or close its tab. No keys or generated identity
files are written to disk.
