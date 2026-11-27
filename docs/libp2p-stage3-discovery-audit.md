# Stage 3: transport address discovery audit

**Status:** Historical read-only audit. Its proposed typed transport-binding discovery path has since been implemented additively in the local discovery server and verified against an isolated test server. The production discovery service on port 8443 has not yet been deployed. See `docs/libp2p-migration-progress.md` for the current implementation and verification status.

## Current source behavior

The current discovery system has three distinct paths:

- The live online-peer list returns syntactically valid Mycelium IDs from registered WebSocket clients. It does not authenticate ownership of those IDs or provide transport addresses.
- The peer-pool path returns IDs only. The Python peer polls it roughly every 60 seconds and uses those IDs with the existing WebRTC signalling flow. It does not consume libp2p bindings or multiaddresses.
- The discovery-object path stores and returns objects. Generic objects are not signature-validated by the server. Ordinary discovery objects have a 4,096-character serialized-size limit; identity objects have a 102,400-character limit. A retrieval returns at most 50 objects. Retention is count-based rather than age-based, and stored generic posts do not preserve submitter provenance.

Signed `mycelium.identity` profiles are structurally and cryptographically validated by the server and the newest profile per author is retained. The profile signature covers its JSON payload, so it can carry signed metadata. However, the server does not enforce the profile's `expires_at`; profile metadata is not a transport-address cache with lease expiry. Profiles can be included in popular-peer results, but the peer-pool result is IDs only, and the Python recovery path does not currently consume profile-bearing results.

Local topology observations record connection/session history, FIND forwarding, and validated object supply. They do not store or validate transport addresses.

## Transport address distinction

Browser-to-browser libp2p uses the browser `/webrtc` transport and can advertise an address containing a `/p2p-circuit` component for relay-assisted connection setup. The final application connection must independently pass the direct-path guard; the circuit route must not be treated as proof of either directness or relayed application traffic.

Browser-to-public-native-peer uses `/webrtc-direct/certhash/.../p2p/...`. This is a different address form and must not be normalized into the browser `/webrtc` form. The browser-to-Python POC configures no relay fallback.

## Original Stage 3 proposal (implemented locally; production deployment pending)

Keep discovery as an untrusted metadata distribution mechanism. Publish a P-256-signed transport binding containing the full Mycelium public key, Peer ID, transport kind, exact multiaddress, revision, issue/expiry times and revocation state. Clients must verify the record and reject expired, stale, revoked, malformed or wrong-identity addresses before dialing. Successful authentication and direct-path evidence remain separate from the signed address claim.

The generic discovery-object store was considered but not selected: its retention and lookup semantics are not appropriate for transport leases. The implemented design uses dedicated typed `TRANSPORT_BINDING_PUBLISH`, `TRANSPORT_BINDING_GET`, and correlated `TRANSPORT_BINDING_RESULT` messages, keyed by namespace and Mycelium fingerprint. The server verifies signatures and enforces per-Peer-ID revision/collision rules; clients independently verify every returned record and enforce their persisted highest-seen revision before treating an address as dialable.

Do not change the signalling offer/answer/ICE path to carry application data. Discovery may distribute signed metadata; only the direct libp2p session carries application packets.

## Original Stage 3 test checklist

The isolated implementation covers the original checklist: publishing and retrieving a signed binding; valid signature and matching Mycelium/Peer ID; tampered, unsigned, malformed, oversized, expired, revoked and stale-revision records; address-type mismatch; expiry filtering and refresh after WebRTC Direct certificate change; and poisoned candidate sources. Tests use controlled timestamps and temporary discovery databases. Browser Playwright tests cover binding publication/retrieval and direct-only stream guards; Python tests cover server-side validation and cross-runtime records. Real network reachability and IP privacy cannot be established by Playwright alone.

## Initial production policy selected

Address visibility is public by default: signed transport addresses are publicly discoverable because public IP/port information is required for connectivity. The retrieval mechanism is the dedicated typed binding protocol, not generic discovery objects or identity-profile metadata. The production server accepts only `mycelium:mainnet` unless explicitly configured for a separate deployment.

The initial defaults are a 24-hour maximum binding lifetime, up to eight address leases per binding, eight active transport Peer IDs per Mycelium fingerprint, 50,000 active bindings and 64 MiB of active serialized binding data per namespace, and 100,000 retained revision heads. Each remote IP is limited to 600 binding requests and 10 binding publications per minute. Active rows are pruned at startup, hourly and during publication processing; revision heads remain until every signed record they protect must have expired. UTC issue times are checked strictly with no future-clock-skew allowance, so server and clients must keep their clocks synchronized.

These are bounded-storage and basic abuse-control measures, not Sybil resistance: an attacker using many identities and IP addresses can still consume shared capacity. The server validates signatures and schema when accepting a record, but clients remain authoritative and independently verify signatures, identity, namespace, revision, expiry and revocation before dialing. A valid signed address is still only a claim; successful authentication and a direct WebRTC path must be established separately.

The P-256 Mycelium identity remains authoritative. The libp2p Peer ID is a separate transport identity bound to it by signature.
