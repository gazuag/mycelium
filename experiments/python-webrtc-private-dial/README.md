# Python-initiated private WebRTC dial (experimental)

The original reverse-dial prototype remains isolated. The production adapter is now integrated in the Mycelium working tree behind the existing libp2p opt-in and an explicit relay allowlist; it is **not committed, enabled on production peers, or deployed**.

## What it exercises

- A real browser libp2p node with WebRTC, WebRTC Direct, Circuit Relay v2, WebSockets, Noise and Yamux.
- The existing Python PeerNode and signed Mycelium application-session protocol.
- A Python-initiated dial to the browser's signed /p2p-circuit/webrtc address through the existing relay.
- Authenticated incoming Mycelium sessions and bidirectional object/FIND traffic.

Run locally with:

```sh
node experiments/python-webrtc-private-dial/run.mjs
```

Run the cross-network browser/Python staging test with:

```sh
node experiments/python-webrtc-private-dial/run-vps.mjs
```

The VPS runner requires the existing `google` SSH alias, the retained staging Python 3.11 venv, `cloudflared`, and the temporary UDP 43091 ingress rule restricted to the Mac's current public IPv4 `/32`. It refuses to run if the observed Mac public IP differs from the configured allowlisted IP or if the VPS UDP port is occupied. It creates a unique namespace, identity, data directory and source copy, and removes its temporary remote workspace after a clean run. It does not create or change firewall rules.


Run the production-adapter cross-network test:

    MYCELIUM_TEST_NAMESPACE=mycelium:mainnet MYCELIUM_LIBP2P_RELAY_MULTIADDR=/dns4/discover.unfilter.ing/tcp/9443/tls/ws/p2p/12D3KooWJVXXUcMCnAYhCSSTw8bdJ2KcYNg22kpeMuktXWiU45ie node experiments/python-webrtc-private-dial/run-production.mjs

This runner places the production Python adapter on the Google staging VPS and Chromium on the Mac. It requires the existing google SSH alias, the retained staging Python 3.11 venv, the Mac's existing /32 allowlist, and the already-authorized UDP 43091 staging ingress. It uses SSH reverse tunnels for the isolated local discovery and HTTPS bootstrap endpoints, checks that the ports are free, makes no firewall changes, and removes its temporary remote peer/workspace and tunnels after the run.

For verbose browser libp2p diagnostics:

```sh
MYCELIUM_LIBP2P_DEBUG=1 node experiments/python-webrtc-private-dial/run.mjs
```

The runner uses the existing Strato relay as a client only. It does not modify the relay or any production service. It uses a temporary local discovery service and fresh browser/Python test identities. It does not require or alter the GCP UDP firewall rule.

## Experimental prototype result (2026-12-03)

**Experimental end-to-end pass**

**Four complete same-machine integration runs passed**, including three consecutive repeat runs and a final run after adding explicit relay-reservation preflight checks.

The test verifies:

1. The browser has an open connection to the expected relay.
2. The browser advertises a live /p2p-circuit/webrtc address and registers /webrtc-signaling/0.0.1.
3. Python reaches the relay over WSS with TLS certificate and hostname verification enabled.
4. Circuit Relay v2 HOP CONNECT reaches the browser successfully.
5. The relay circuit authenticates the destination peer; Python and browser exchange SDP and ICE signaling.
6. A private WebRTC connection is established and the relay circuit is closed.
7. The Python-initiated Mycelium session is accepted by the browser and the P-256 identity/profile is authenticated.
8. Ten Identify streams work in the original browser-initiated session.
9. Signed object storage, object batches, FIND and FIND_RESPONSE work in both directions over the reverse private WebRTC session.
10. Both peers shut down cleanly.

The test first establishes and closes the original browser-initiated WebRTC Direct session. Python then initiates a new private-to-private WebRTC connection through the relay. The browser accepts the incoming session, and the test exchanges signed objects and FIND responses over that reverse session.

### Interoperability findings and experiment-only workarounds

- The pinned py-libp2p 0.8.2 WebRTCPrivateTransport.dial() is unfinished. The prototype supplies the private signaling and connection-upgrade path separately.
- py-libp2p Swarm filters `/p2p-circuit` addresses before consulting the transport manager. The experiment avoids changing that global filter: it invokes the registered private-WebRTC dialer directly, then registers the completed muxed connection through `Swarm.add_conn()` so the normal Swarm connection lifecycle and resource limits still apply. The experiment verifies that the global relay filter remains unchanged.
- The browser uses /tls/ws; py-libp2p's WebSocket transport expects the equivalent /wss spelling.
- A WebSocket transport added after host startup needs the live Swarm background nursery.
- The peer process uses certifi's CA bundle for relay WSS; TLS verification remains enabled.
- The browser's protobuf decoder expects the zero-valued SDP_OFFER enum field to be present. Python's proto3 encoder omits default enum value zero, so the experiment explicitly emits the valid protobuf field encoding.
- The relay connection is upgraded and registered through the normal host path before opening the signaling stream. The WebRTC data-channel muxer is attached before SDP/ICE completes so early incoming data channels are not missed.
- The temporary init data channel is closed immediately when it opens, matching js-libp2p's private-WebRTC handshake timing.
- The experiment replaces the test PeerConnectionManager after closing the first session because closeConnection() permanently destroys that manager.

The earlier 204 / NO_RESERVATION result was caused by a test-harness wiring error: this experiment's HTML page loaded JavaScript from a different experiment. After correcting the script path, the intended browser node created a real reservation, the preflight check confirmed it, and HOP CONNECT succeeded. It was not evidence of a relay or py-libp2p HOP incompatibility.

## Cross-network staging result (2026-12-03)

The separate `run-vps.mjs` harness passed with the browser on the Mac and the Python PeerNode on the isolated Google Debian 13 staging VPS (`35.208.190.107`). The peers were on separate public networks and both selected ICE candidates were server-reflexive: the browser's observed public address was `82.209.182.48`, and the VPS-side candidate was `35.208.190.107:48973` in the successful run. The selected candidate pair was non-relay, with bytes sent and received in both directions. The runner explicitly rejects a selected relay candidate or a remote candidate address other than the expected VPS IP.

The cross-network run passed the initial browser-initiated direct WebRTC session, P-256 profile authentication, ten Python-initiated Identify streams, signed object storage and FIND traffic; then closed that session and passed the Python-initiated relay-assisted private WebRTC dial, browser acceptance, and a second signed object/FIND round trip over the resulting direct WebRTC connection. The relay therefore assisted rendezvous/signaling; it did not carry the application data-channel traffic in this tested path.

This is one successful independent-network NAT traversal configuration, not a complete NAT matrix. It does not establish behaviour across symmetric/endpoint-dependent NATs, restrictive enterprise firewalls, IPv6-only networks, mobile networks, or arbitrary relay failures.

After removing the prototype's earlier process-global Swarm relay-filter patch, both the local same-machine integration and the independent-network VPS integration passed again. The private transport is invoked directly and its completed muxed connection is added through `Swarm.add_conn()`; both test logs confirm `swarmRelayFilterUnmodified=true`. This preserves py-libp2p's ordinary relay-address filtering for all normal dials. The repeated VPS run again selected a non-relay server-reflexive ICE pair (`82.209.182.48` ↔ `35.208.190.107:47519`) and completed the reverse-session object/FIND round trip.

The original prototype did not change production PeerNode address selection. The separate production adapter now accepts signed relay-WebRTC leases only when their relay prefix matches the locally configured allowlist, tries direct leases first, and uses the private dialer as a relay fallback.

Before production integration, the Python peer needs an explicit configured relay allowlist (including the expected relay Peer ID), not permission to dial arbitrary relay hosts supplied by signed peer bindings. The direct `Swarm.add_conn()` path also bypasses `Swarm.dial_peer()`'s connection-gate, negative-cache, backoff and duplicate-dial controls; production code must apply address/relay policy and equivalent concurrency/backoff controls before invoking the private dialer. `Swarm.add_conn()` still applies connection lifecycle and resource-manager admission. The current experiment is not a production-ready policy implementation.

## Safety boundary

- The original prototype is isolated under this experiment directory; the production adapter implementation is in the Mycelium working tree and remains opt-in.
- No production service, identity, keys, discovery database, default transport selection, or deployed service was changed. Adapter source changes remain uncommitted in the working tree.
- No GCP firewall rule was added, removed, or modified. The temporary UDP 43091 staging rule remains in place as requested.
- Do not enable the integrated adapter on production peers until failure/retry, connection coordination, fallback, and resource-lifecycle testing is complete.


## Production-adapter cross-network result (2026-12-04)

The production Python adapter passed **18 checks** with Chromium on the Mac behind NAT and Python on the isolated Google staging VPS. The test covered the browser-initiated direct WebRTC Direct session, P-256 profile authentication, ten Python-initiated Identify streams, signed object/object-batch and FIND/FIND_RESPONSE traffic, closure of the first session, Python-initiated relay-assisted dialing to the browser, browser acceptance, and a second signed object/FIND round trip.

The reverse session selected a direct server-reflexive ICE pair: Mac public address 82.209.182.48 to VPS public address 35.208.190.107:45537. The latest repeat reported 7,088 bytes sent and 7,516 received on that non-relay pair. The relay therefore assisted rendezvous/signaling and connection setup; application traffic flowed directly for this tested NAT configuration.

The Mycelium Python peer suite passed **112 tests, 1 skipped, and 35 subtests**. Additional unit tests exercise the actual py-libp2p CircuitV2Transport and verify that explicit HOP CONNECT rejection and the built-in response timeout both close the HOP stream. Adapter tests verify those failures stop before WebRTC setup, cancellation is deferred while the bounded HOP exchange completes, cancellation during relay socket dialing propagates, cancellation during the initial relay connection upgrade closes the raw socket, and a returned raw peer connection is closed if the subsequent upgrade is cancelled or fails. Controlled relay-outage/recovery tests verify per-peer exponential retry backoff (2 seconds doubling to a 300-second cap) while direct dialing remains available. The runner verified clean shutdown and remote cleanup. After the dial-lock ordering and asyncio-to-Trio cancellation fixes, the full cross-network production-adapter run was repeated and all 18 checks passed again. This is one independent-network NAT configuration, not a broad NAT matrix. The isolated-relay mode now exercises a complete cross-network outage/recovery: the actual Node Circuit Relay v2 service runs on loopback, the Python VPS peer reaches it through an SSH reverse tunnel, the relay is stopped and restarted with the same identity, the browser automatically re-establishes its reservation, and Python retries through the production adapter. The recovered session re-authenticates the browser and completes signed object/object-batch and FIND/FIND_RESPONSE traffic. The isolated-relay run passes 19 checks. Its reverse application traffic used a direct server-reflexive ICE pair (82.209.182.48 ↔ 35.208.190.107:58395), not the relay. The harness uses MYCELIUM_LIBP2P_RELAY_CA_FILE to trust its temporary self-signed certificate; without this explicit setting, the production default remains the certifi trust bundle. A 1,000-request/40-peer stress test, repeated ten times (10,000 scheduled requests total), verifies per-peer deduplication and the global five-dial cap. Longer concurrency soaks and additional NAT conditions remain outstanding. Keep the adapter opt-in and do not deploy it yet.

## Current safety boundary

- Production adapter code exists in the Mycelium working tree behind the existing libp2p opt-in and explicit local relay allowlist.
- The existing WebRTC transport remains the default; no production cutover or deployment has occurred.
- No production discovery service, relay service, identity, or VPS service was changed.
- No firewall rule was added, removed, or modified during this test.
- Do not enable the adapter on production peers until failure/retry, connection coordination, fallback, and resource-lifecycle testing is complete.


### Reproducing the isolated relay outage/recovery test

Use Node 22 in PATH so Vite and the runner use the same runtime:

```bash
PATH="$HOME/.nvm/versions/node/v22.23.5/bin:$PATH" \
  TRANSPORT_BINDING_PUBLISHES_PER_MINUTE=100 \
  MYCELIUM_TEST_ISOLATED_RELAY=1 \
  MYCELIUM_TEST_NAMESPACE=mycelium:staging-test \
  node experiments/python-webrtc-private-dial/run-production.mjs
```

To exercise the ordinary cross-network direct path without deliberately stopping
and restarting the isolated relay, add `MYCELIUM_TEST_SKIP_RELAY_RESTART=1`.
The relay-outage/recovery scenario remains a separate test and is not counted as
passed when skipped.

This mode starts and stops its own loopback-only relay, opens a temporary SSH reverse tunnel to the staging VPS, and cleans up the relay, tunnel, Python peer, and temporary files on exit. It does not use or modify the public relay service.


## Mobile-hotspot isolated-relay stability soak (2026-12-07)

Set `MYCELIUM_TEST_ISOLATED_RELAY=1` to run the production adapter against a temporary loopback-only Circuit Relay v2 service instead of the shared public relay. The runner opens an SSH reverse tunnel to the staging VPS, stops and restarts the isolated relay during the test, waits for the browser to re-establish its reservation, and verifies Python retry/re-authentication and signed application traffic. Set `MYCELIUM_TEST_ALLOWED_SOURCE_IP` to the Mac's currently allowlisted public IPv4 address.

The Mac mobile-hotspot test passed **five consecutive runs, 19/19 checks per run**. All recovered reverse sessions selected server-reflexive ICE candidates at both endpoints (`95.194.130.38` and `35.208.190.107`), confirming that the relay handled rendezvous/connection setup while application traffic flowed directly.

The runner's ICE assertion now polls for the selected pair and uses `RTCIceTransportStats.selectedCandidatePairId`; its temporary browser identity election retries were increased to reduce random setup failures. The shared public relay returned `RESERVATION_REFUSED` during repeated temporary-identity setup, so the remaining soak used isolated relays. No shared relay or firewall configuration was changed.
