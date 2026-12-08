# Python private-WebRTC dial integration plan

Status: implemented in the Mycelium working tree behind the existing libp2p opt-in and an explicit local relay allowlist. Not committed, enabled on production peers, or deployed.

## Evidence

- Browser-initiated WebRTC Direct to the Python PeerNode passes.
- Python can open Identify streams after the Mycelium application session is authenticated.
- Python can initiate a new private-to-private WebRTC connection to a browser through the configured Circuit Relay v2 service.
- The reverse session authenticates the P-256 Mycelium identity and passes signed object, object-batch, FIND and FIND_RESPONSE traffic.
- The cross-network Mac ↔ Google VPS test passes with server-reflexive ICE candidates at both ends and a selected non-relay ICE pair.
- The revised prototype invokes its private transport directly and registers the completed muxed connection with `Swarm.add_conn()`. It does not patch py-libp2p's global relay filter.
- Current Mycelium Python peer suite: **112 passed, 1 skipped, 35 subtests passed**.
- Production-adapter cross-network harness: **18 checks passed** with Chromium on the Mac behind NAT and the production Python adapter on the Google staging VPS using the public relay for rendezvous/signaling.
- The public-relay reverse session selected a direct server-reflexive ICE pair (82.209.182.48 ↔ 35.208.190.107:45537), not a relay candidate; the latest repeat reported 7,088 bytes sent and 7,516 received.
- Both directions authenticated the P-256 Mycelium identity and completed signed object/object-batch and FIND/FIND_RESPONSE round trips. Clean shutdown and remote cleanup were verified.
- Isolated-relay outage harness: **19 checks passed**. It stopped and restarted a loopback-only Circuit Relay v2 service while Chromium and Python ran on separate networks. The browser automatically reconnected and re-reserved; Python retried through the production adapter, re-authenticated the browser, and completed another signed object/FIND round trip.
- Mobile-hotspot isolated-relay soak (2026-12-07): **5 consecutive runs passed, 19/19 checks each**. Each run forced a relay stop/restart across the Mac hotspot (`95.194.130.38`) and staging VPS (`35.208.190.107`); the browser re-reserved, Python retried and re-authenticated, and signed object/object-batch plus FIND/FIND_RESPONSE traffic passed. All five recovered sessions selected srflx-to-srflx ICE pairs, not relay candidates.
- The production harness now waits for and reads `RTCIceTransportStats.selectedCandidatePairId` before asserting the selected ICE pair; this fixes an intermittent early-stats false negative. The temporary browser-identity election retry limit was raised to avoid exhausting a small random retry window.
- Harness: run-production.mjs with run-production-vps-peer.sh. SSH reverse tunnels expose only isolated local discovery and HTTPS bootstrap endpoints; production discovery/services are not used.

## First production milestone

The first milestone is implemented: Python can initiate a relay-assisted WebRTC session to a browser behind NAT while retaining the existing public WebRTC Direct listener and browser-initiated direct path. Python does not reserve its own relay slot.

Both gates remain explicit:

- Existing `libp2p_enabled` remains opt-in.
- Private dialing is enabled only when `MYCELIUM_LIBP2P_RELAY_MULTIADDR` is explicitly configured and validates at startup. Missing or invalid relay configuration prevents private dialing.

## Implemented design (working tree)

1. **Local relay trust configuration**
   - MYCELIUM_LIBP2P_RELAY_MULTIADDR is implemented in Python configuration and startup validation.
   - The full secure WSS relay multiaddr is parsed at startup. The configured host, port and Peer ID form a local allowlist; a remote signature alone never authorizes an arbitrary relay.
   - A signed relay-WebRTC lease is eligible only when its relay prefix matches this configured relay exactly, allowing only equivalent TLS-WebSocket spellings.

2. **Binding/address selection**
   - Production address selection accepts both direct WebRTC Direct and relay-WebRTC leases.
   - Relay leases are parsed, checked against the configured relay allowlist, and checked against binding/lease expiry.
   - Direct addresses are returned first. Relay dialing is the fallback when direct dialing fails or no direct lease exists.
   - The existing transport-Peer-ID ordering rule is retained so only one peer initiates a connection.
   - Relay leases are consumed only after the signed binding has been verified for the expected Mycelium fingerprint and transport Peer ID.

3. **Transport startup and shutdown**
   - Libp2pTransport registers the configured WSS WebSocket transport and custom Mycelium private-WebRTC dialer after host startup, attaching the WebSocket transport to the live Swarm background nursery.
   - Registration is behind the existing libp2p opt-in and explicit relay configuration; the existing WebRTC Direct transport and listener remain intact.
   - The stock py-libp2p 0.8.2 WebRTCPrivateTransport.dial() remains unimplemented; production uses the tested custom dialer.
   - The adapter creates a Circuit Relay v2 HOP CONNECT path and WSS transport. Python does not reserve its own relay slot in this first milestone; the browser target owns the reservation.
   - The py-libp2p CircuitV2Transport HOP exchange is covered for explicit CONNECT rejection and its built-in response timeout; both paths close the HOP stream. Cancellation is deferred only across this bounded HOP exchange. Cancellation during relay WebSocket dialing propagates, and cancellation during the initial relay connection upgrade closes the raw socket. A raw peer connection returned by HOP CONNECT is also closed if its subsequent upgrade fails or is cancelled.
   - Relay client reservations are disabled with RelayConfig(roles=RelayRole(0)); explicit HOP CONNECT remains usable.
   - TLS verification remains enabled. The default trust bundle is certifi; an explicit MYCELIUM_LIBP2P_RELAY_CA_FILE can override it for a private/test relay CA. The isolated outage harness uses this only for its temporary self-signed loopback relay certificate.
   - The private dialer's asyncio bridge, WebSocket transport and related resources are closed through the existing Libp2pTransport.stop() lifecycle.

4. **Connection registration and policy**
   - No process-global py-libp2p relay-filter patch is used.
   - The production private-dial path uses host.upgrade_outbound_connection() for the normal security/muxer upgrade and connection registration through Swarm.add_conn(), retaining resource-manager and connection-lifecycle admission.
   - The custom private-dial path does not go through Swarm.dial_peer(). It bypasses that method's connection-gate, negative cache, address backoff and Happy Eyeballs. The adapter currently acquires a per-peer dial lock before a bounded global semaphore, so duplicate waiters do not consume global slots. Unit tests cover same-peer deduplication, unrelated-peer progress, 60 concurrent requests across 12 peers (one underlying dial per peer, maximum five active), and connection closure if Swarm registration fails. The remaining policy/lifecycle implications still need review and longer stress testing.
   - The upstream Swarm fix is a separate contribution. Mycelium's current adapter does not require that PR because it invokes the tested private dialer directly.

5. **Fallback and behaviour**
   - Direct leases are tried before relay leases.
   - Failed private dials close tested partial relay/WebRTC resources and allow the existing application fallback path. Targeted coverage includes HOP rejection/timeout, cancellation, relay outage, retry/backoff and full session recovery; exhaustive failure-path testing remains outstanding.
   - A peer is not marked connected until the Mycelium application identity/profile handshake succeeds.
   - The default transport, discovery role, production relay configuration and deployed services remain unchanged.

## Remaining tests before enabling this on real peers

- Relay multiaddr parser: malformed, wrong Peer ID, wrong host/port, non-TLS, non-WebSocket, extra protocols and oversized input.
- Signed lease policy: wrong namespace, wrong transport Peer ID, wrong Mycelium fingerprint, expired lease, unconfigured relay, mismatched relay Peer ID and tampered signature.
- Dial coordination: deterministic initiator election and longer simultaneous-dial soak tests. Unit tests cover same-peer deduplication, global-slot fairness and the 1,000-request/40-peer stress case, repeated ten times (10,000 scheduled requests total); retry/backoff, timeout and cancellation have targeted coverage.
- Resource/security lifecycle: connection-gate denial, resource-manager denial, TLS failure, ICE failure, shutdown during relay connection establishment, and longer outage/churn soaks. Unit tests cover HOP CONNECT rejection/timeout cleanup in the actual py-libp2p CircuitV2Transport, cancellation at relay socket dial/upgrade boundaries, and cleanup of raw sockets/connections. A live loopback-relay test now covers relay outage, browser reservation recovery, Python retry, application re-authentication and successful signed-object/FIND traffic after restart.
- Regression: direct WebRTC Direct remains unchanged; legacy WebRTC fallback still works; default configuration never attempts private dialing.
- Integration/resilience: unit tests verify direct failure followed by allowlisted relay fallback, failure of both paths followed by legacy WebRTC fallback, HOP CONNECT rejection/timeout cleanup, controlled relay outage/recovery, exponential retry backoff, and cancellation cleanup. A 1,000-request stress test across 40 peers, repeated ten times (10,000 scheduled requests total), confirms one dial per peer and a maximum of five simultaneous dials. The isolated loopback-relay harness passes **19 checks**, including a complete browser/Python application-session recovery after the relay is stopped and restarted: the browser re-reserves, Python retries, both authenticate, and signed object/FIND traffic succeeds. Longer simultaneous-dial soaks and additional NAT configurations (symmetric/endpoint-dependent NAT, IPv6-only and restrictive enterprise networks) remain outstanding; one mobile-hotspot configuration is now validated.

## Out of scope for the first milestone

- Python reserving a relay slot and publishing its own `/p2p-circuit/webrtc` lease.
- Python behind NAT accepting new private WebRTC connections.
- Multiple relay providers, relay selection/failover, IPv6-only networks, symmetric/endpoint-dependent NAT, other mobile-network configurations and restrictive enterprise firewalls.
- Making libp2p the default transport or changing any production service.

## Decision gate

The code is implemented and the cross-network production-adapter test now passes, but **do not enable it on production peers yet**. Complete the failure, retry, connection-coordination and resource-lifecycle tests above first. No production service, peer, default transport or deployment has been changed.

## Upstream contribution preparation

- Draft title, rationale, scope and validation summary: `experiments/python-webrtc-private-dial/UPSTREAM-PR.md`.
- Pull request: https://github.com/libp2p/py-libp2p/pull/1646 (open; CI status should be checked before merging).
- The PR includes `newsfragments/1646.bugfix.rst`.
- The auto-connector's direct-only address policy is intentionally unchanged; this patch only affects explicit `Swarm.dial_peer()` calls.

### Upstream contribution status (2026-12-04)

- Fork: `https://github.com/gazuag/py-libp2p`.
- Branch: `fix/relay-aware-swarm-dial`.
- Commits: `3512142` (Swarm fix) and `fc0c565` (required newsfragment).
- Pull request opened: https://github.com/libp2p/py-libp2p/pull/1646.
- The PR is separate from the Mycelium production adapter changes in this working tree.
