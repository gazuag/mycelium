# libp2p independence feasibility audit — 2026-12-13

**Decision:** Continue the libp2p work as an isolated, opt-in parallel network. Do not switch the default transport or deploy it to real peers yet. The evidence supports continued development; it does not yet support a production cutover.

This is a read-only audit of the libp2p runtime and Python peer. No libp2p source, dependency pin, network configuration, relay, or deployment was changed.

## What is already demonstrated

The current project is further along than the original independence-project note implied:

- The browser/browser proof of concept established authenticated direct WebRTC sessions across separate networks. The project handover records that an established direct session survived loss of the relay/signalling service. That proves session survival, not that a fresh browser can always discover and join while the relay is down.
- The app-level browser tests cover authenticated sessions, object transfer, P2P FIND, encrypted DMs, reload recovery, and peer-only startup/reconnection using a cached verified signed binding.
- The mixed browser/Python work has exercised a public Python peer, a browser behind NAT, relay-assisted connection setup, and direct WebRTC data paths in the tested network configuration.
- The Python adapter has explicit relay allowlisting, address validation, per-peer dial coordination, bounded concurrency/backoff, and cleanup around failed HOP/WebRTC attempts.
- The libp2p transport remains opt-in. The existing transport remains the default. No Kademlia DHT or libp2p PubSub has been introduced; Mycelium's signed binding distribution, peer introductions, object layer, and FIND remain application-level.

The important bootstrap boundary remains: a completely fresh peer with no cached signed binding and no known peer still needs one seed route (a signed bootstrap source, a supplied peer address, or an already-known peer). Once it has a peer connection, ongoing content and peer discovery should be carried by the peer network rather than requiring the discovery service.

## Python implementation and upstream maturity

The current Python implementation is a Mycelium adapter around py-libp2p, not a drop-in use of every upstream WebRTC transport:

- mycelium-peer/requirements-libp2p.txt pins libp2p[webrtc]==0.8.2.
- The public Python peer uses WebRTC Direct. The custom private-WebRTC dial path uses Circuit Relay v2 HOP setup and then upgrades to WebRTC; it does not depend on upstream WebRTCPrivateTransport.dial().
- The private dial path is intentionally guarded by Mycelium's peer/address policy and relay allowlist. It is not a general-purpose relay fallback for arbitrary peers.
- A publicly reachable VPS is currently the best always-online Python peer shape. A Python peer behind NAT can initiate the custom private dial, but the current design does not make it a general inbound relay/reservation target.

PyPI lists py-libp2p 0.8.3, but its own feature matrix still marks browser-to-server WebRTC and private-to-private WebRTC as prototype/unstable. The 0.8.3 source wheel was inspected directly:

- WebRTCPrivateTransport.dial() is still unimplemented (NotImplementedError), so Mycelium's custom dial adapter is still needed.
- The WebRTC Direct listener still has an IPv6 wildcard-address resolution path that requests IPv4 addresses only. The IPv6 issue recorded in the existing experiment notes is therefore not automatically fixed by upgrading to 0.8.3.

### Isolated 0.8.3 compatibility check

A temporary Python 3.11 environment was created outside the repository. No project requirements or source files were changed.

- The existing project pin cryptography>=42,<47 conflicts with py-libp2p 0.8.3's aioquic>=1.9.1 dependency, which requires cryptography>=48.
- The temporary environment used libp2p 0.8.3, cryptography 48.0.1, aiortc 1.15.0, and a prebuilt cbor2 5.6.5 wheel.
- The first test run exposed two test-fixture failures: 0.8.3's CircuitV2Transport error path calls host.get_event_bus(), which the existing FakeHopHost test double does not implement. A temporary copy of that test double was updated; no repository test was edited.
- After that fixture-only adjustment: **50 libp2p/private-WebRTC/address/binding tests passed**, with 35 subtests; test_peer.py passed **49 tests**. Total: **99 passing tests** in the isolated 0.8.3 environment.

This is useful API-compatibility evidence, but it is not a full Python suite or a live browser/Python network test on 0.8.3. The dependency conflict and IPv6/private-dial limitations remain.

## Go/no-go assessment

| Area | Assessment | Reason |
|---|---|---|
| Browser/browser direct transport | Continue | Working proof of concept and app-level tests exist. |
| Browser/Python interoperability | Continue, opt-in | Controlled cross-network tests exist; Python WebRTC still needs custom adaptation. |
| Python as an always-online public VPS peer | Viable for further testing | Public WebRTC Direct plus the custom adapter has passed relevant tests. |
| Python peer behind NAT as an inbound seed | Not yet supported | Current private-WebRTC path is outbound-oriented. |
| py-libp2p 0.8.3 | Promising, not a drop-in upgrade | 99 relevant tests pass in a temporary environment, but dependency pins differ and live interop is untested. |
| IPv6-only / difficult NATs | Not yet proven | Upstream listener issue and a limited NAT matrix remain. |
| Production cutover | No-go | More cross-network, restart, and soak evidence is needed. |

A Go/Rust rewrite is not justified yet. Mycelium already has a working custom Python adapter and meaningful browser/Python test coverage. Revisit another implementation only if upstream churn, dependency constraints, or the remaining NAT matrix makes the Python adapter too expensive or unreliable to maintain.

## Parallel development plan

Keep the old transport untouched and split the work into independently testable tracks.

### Track A — Python transport compatibility

1. Keep 0.8.2 as the current baseline.
2. Maintain a separate 0.8.3 test environment. If upgrading, resolve the cryptography pin deliberately and update the CircuitV2Transport test double for get_event_bus().
3. Run the complete Python peer test suite on both versions.
4. Run the same isolated-relay browser/Python integration against both versions.
5. Keep the custom private-WebRTC dialer until upstream implements and passes the same tests. Do not remove Mycelium's relay allowlist, connection gate, or dial backoff.

### Track B — browser transport and peer-only operation

1. Keep browser/browser and browser/Python tests in the isolated namespace.
2. Test fresh peer bootstrap, cached-binding reconnect, peer introductions, and object FIND with the discovery WebSocket unavailable.
3. Test an established direct session during relay restart, then separately test whether a new peer can join during that outage. These are different guarantees.
4. Preserve the existing P-256 identity and signed transport-binding checks.

### Track C — network and failure matrix

Test at least:
- Public IPv4 VPS to browser.
- Browser to browser across separate residential networks.
- Mobile CGNAT/hotspot.
- Python-to-Python across separate public hosts.
- IPv6-capable and IPv6-only hosts.
- Endpoint-dependent/symmetric NAT and restrictive outbound firewalls.
- Relay restart, relay unavailable during cold start, peer process restart, browser reload, network change, and simultaneous reconnects.

For every successful data session, record the selected ICE candidate pair. Do not infer direct application traffic merely because signalling used a relay. If direct connectivity is unavailable, preserve the current fail-closed behavior rather than silently making the relay a data-plane dependency.

### Track D — Mycelium application parity

Before considering cutover, run the same signed-object and application behavior through the new transport:
- Authenticated identity binding and peer profile exchange.
- Object publish, receive, deduplication, and replication.
- FIND and multi-hop forwarding.
- Tombstones/deletion propagation and garbage collection.
- Encrypted DMs and reconnect recovery.
- Peer-only operation after the initial bootstrap connection.

No new DHT, PubSub, or replacement object protocol is required for this migration.

## Promotion gates

Do not change the default transport until all of these are true:

1. The full browser/browser, browser/Python, and Python/Python integration matrix passes repeatedly on an isolated network.
2. A sustained soak and restart/reconnect tests show no leaked sessions, duplicate object amplification, or persistent half-open connections.
3. Direct ICE paths are confirmed for the intended NAT configurations; unsupported configurations fail clearly and safely.
4. The complete Mycelium application test suite passes on the candidate runtime, including object deletion, GC, and DMs.
5. The old network remains independently usable and rollback is demonstrated.
6. The user explicitly approves the cutover.

Until then, keep libp2p opt-in, keep the current transport as default, and do not deploy or release the migration.

## References

- [py-libp2p on PyPI](https://pypi.org/project/libp2p/0.8.3/) — package version and transport feature maturity.
- [py-libp2p source](https://github.com/libp2p/py-libp2p) — upstream implementation.
- [libp2p Circuit Relay](https://docs.libp2p.io/concepts/nat/circuit-relay/) — relay-assisted connectivity model.
- [libp2p hole punching](https://docs.libp2p.io/concepts/nat/hole-punching/) — direct connectivity model.
- The local experiments/python-webrtc-private-dial/UPSTREAM-PR.md records PR #1646 as open at its last check on 2026-12-04. Its current upstream status was not independently confirmed in this audit; it is not a blocker for Mycelium's custom private-dial path.
