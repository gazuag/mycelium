# Browser-to-browser libp2p direct POC: test record

**Status:** Passed on 2026-11-25. Isolated POC only; no Mycelium application integration.

## Scope

Two browser peers on separate networks used the isolated js-libp2p WebRTC transport and a temporary Circuit Relay v2 helper for discovery/connection establishment. After ICE selected a direct UDP path, the relay process was stopped. Both peers continued exchanging application-protocol echo payloads over the established direct connection.

This verifies relay-assisted establishment followed by direct application traffic. It does not establish that a new browser-to-browser connection can be created after the relay is unavailable.

## Initial direct exchange

The Mac browser peer was `12D3KooWB9EMN1rDZKPzNLHhby8RwouYhp3kQ4SxkFvysZjd5Vkf`; the iPhone Safari peer was `12D3KooWBCraeeJDKE6ev4jaNrhjFt4eT4jkSAzkoZPJ8eAizpNW`.

At 2026-11-25 21:53:11 UTC, the Mac reported `DIRECT_ECHO_SUCCEEDED` with:

- `libp2p.direct: true`
- ICE state `succeeded`
- local and remote candidate types `srflx`
- protocol `udp`
- round-trip time 34 ms
- 25-byte payload echoed exactly as `cross-network-direct-test`

The iPhone independently logged `INBOUND_APP_GUARD_PASSED` with `direct: true`, successful UDP ICE and server-reflexive candidates, followed by `INBOUND_ECHO_SENT` for 25 bytes.

## Relay shutdown and continued exchange

The relay process listening on TCP 9443 was stopped. The Mac and iPhone both logged the relay peer disconnecting at approximately 21:53:39 UTC.

At 21:53:53 UTC, the Mac sent `after-relay-shutdown` (20 bytes). It received the exact echo. Its diagnostic again reported `direct: true`, successful UDP ICE, server-reflexive candidates on both sides, and a 63 ms round-trip time.

The iPhone independently logged `INBOUND_APP_GUARD_PASSED` at 21:53:53.723 UTC with `direct: true`, successful UDP ICE and then `INBOUND_ECHO_SENT` at 21:53:53.834 UTC for 20 bytes. Its direct remote address was `/webrtc/p2p/<Mac-peer-id>`, with no relay circuit in that address.

## Conclusion

**Passed:** cross-network browser-to-browser direct WebRTC session establishment with relay-assisted coordination, followed by continued application-data exchange after the relay process was stopped. Both endpoints independently observed the direct connection and the second payload exchange.

**Not established:** new peer discovery or new browser-to-browser connection establishment while the relay is unavailable; long-duration soak, browser sleep/wake, reconnect, hostile-peer/resource limits, or production integration.

The earlier failed repeat may have involved iOS Safari background suspension, but this test does not prove that was the cause.

## Migration implications

Keep the relay strictly out of the application-data path. Treat it as an optional connection-setup helper only. Application streams must require a verified direct connection and fail closed if that condition is not met. Preserve Mycelium's P-256 identity independently of libp2p Peer IDs, and keep all existing object, FIND, replication, deletion and storage semantics above the transport adapter.
