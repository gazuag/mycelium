# Mycelium Self-Organising Network Architecture Proposal

**Status:** Read-only architecture proposal; no implementation changes are included.
**Scope:** Networking, peer knowledge, connection coordination, bootstrap, and multi-hop Mycelium Object Transport and Storage (MOTS).
**Recommendation:** Keep MOTS authoritative and transport-independent. Make discovery and connection coordination replaceable, allow direct peer sessions to form through existing peers, and treat object store-and-forward as an explicit MOTS responsibility rather than a transparent transport relay.

## Evidence labels

- **[Code]** Verified in the checked-in Mycelium implementation or its tests.
- **[Upstream]** Supported by a current primary specification or implementation document.
- **[POC]** Demonstrated by the isolated browser–Python POC, or reported by the operator. Operator-reported external results are identified as such because raw logs were not supplied.
- **[Inference]** A technically grounded conclusion, not a result demonstrated by this repository.
- **[Recommendation]** Proposed future design, not existing behavior.

The design deliberately does not treat an earlier proposal or a narrow POC as evidence for untested topologies. Existing signed object formats, FIND semantics, stores, replication, tombstones, and garbage collection remain authoritative.

## 1. Executive summary

Mycelium should be built as a **mesh of peers with changing capabilities**, not as a client/server system with a decentralized feature added. A peer can be a browser, a native process, or both over time. Reachability, storage, availability, and willingness to assist are optional capabilities, not permanent peer classes.

The recommended architecture has five separable responsibilities:

1. **Peer identity and capability records:** Mycelium’s P-256 identity remains authoritative for authorship and social identity. It signs short-lived bindings to transport identities, addresses, and capability claims. A transport identity authenticates a connection but does not confer trust.
2. **Peer discovery and local knowledge:** Peers exchange bounded, expiring peer records through whichever channels are available: existing peers, independent bootstrap sources, caches, or manually shared introductions. No source owns membership or is authoritative.
3. **Connection coordination:** Prefer direct connections. A peer with an existing direct session may forward end-to-end authenticated signalling or coordinate a simultaneous connection attempt. It can observe and suppress that exchange, but cannot change a correctly authenticated offer or answer. The helper is not an application-data path.
4. **Transport sessions:** Browser WebRTC, WebRTC Direct to public native listeners, and native transports are adapters that provide authenticated sessions. The session layer carries Mycelium packets, not MOTS policy.
5. **MOTS:** FIND, object validation, durable storage, replication, deletion, and garbage collection remain in the object layer. When a path A–B–C exists but A–C does not, B may store and forward Mycelium objects under MOTS rules. That is intentionally different from tunnelling arbitrary A-to-C application traffic through B.

**Minimum architecture that materially improves resilience:** keep the existing signaling/discovery service as an optional convenience; add multiple replaceable bootstrap and manual-introduction paths; use publicly reachable peers as ordinary peers that happen to accept inbound connections; and add bounded peer-assisted signalling over already-established peer sessions. Begin with a single forwarding hop and direct WebRTC connection establishment. Do not add a mandatory relay, TURN-like peer forwarding, Kademlia, or PubSub. Later, formalise durable multi-hop object queues in MOTS with explicit per-object policy, quotas, deduplication, and expiry.

This architecture still cannot guarantee a connection between every pair. A direct path may be impossible under the endpoint’s network and firewall conditions. A new peer with no contacts, cached records, signed invitation, or accessible bootstrap source cannot discover the network. These are physical and informational limits, not missing protocol tricks.

## 2. Current implementation: verified boundaries and gaps

### 2.1 Identity and authenticated sessions

- **[Code]** Mycelium packets and signed objects use P-256 ECDSA. The peer fingerprint is the first eight bytes of SHA-256 over the whitespace-stripped base64 SubjectPublicKeyInfo text. `PROFILE_UPDATE` and `PROFILE_RESPONSE` carry a public key; the receiver verifies its signature and recomputes the fingerprint. See [docs/network-protocol.md](network-protocol.md), `src/p2p/protocol.ts`, and `mycelium-peer/bot/protocol.py`.
- **[Code]** A fingerprint is a routing identifier, not a person’s identity. Its 64-bit length is too short to use as the only cryptographic binding field. Any future transport binding must compare the complete P-256 public key as well as the Mycelium fingerprint. A signed identity object binds display metadata and encryption-key material, but does not currently bind a libp2p Peer ID to a Mycelium identity.
- **[Code]** `HELLO` has a `capabilities` string array, but the current contract does not define signed, typed transport addresses, capability evidence, or address leases.
- **[Code]** `ObjectTransport` in [src/object-layer/types.ts](../src/object-layer/types.ts) exposes only `connectedPeers`, `send`, and `onPacket`. `PeerConnectionObjectTransport` in [src/p2p/object-transport.ts](../src/p2p/object-transport.ts) considers an open WebRTC data channel a connected peer. Broader session behaviour—HELLO, PING/PONG, profile exchange, POST_REQUEST, liveness, feed sync, connection lifecycle, and recovery—is still orchestrated by [src/App.tsx](../src/App.tsx) and `PeerConnectionManager` in [src/p2p/webrtc.ts](../src/p2p/webrtc.ts).

### 2.2 Signalling, discovery, and recovery

- **[Code]** The browser `connectToSignalling` in [src/p2p/signalling.ts](../src/p2p/signalling.ts) opens a WebSocket using a default configured WSS endpoint and registers the local Mycelium ID. `PeerConnectionManager` in [src/p2p/webrtc.ts](../src/p2p/webrtc.ts) creates an `RTCPeerConnection`, elects one offerer deterministically, creates an SDP offer, and sends encrypted signalling envelopes. It emits trickled ICE candidates and an end-of-candidates marker through the same signalling callback.
- **[Code]** Incoming candidates are checked against the active negotiation ID. Candidates that arrive before the remote description are buffered for that negotiation and flushed after the remote description is installed. Answers and candidates from abandoned or stale negotiations are ignored. The browser signalling envelope is signed, end-to-end encrypted, time-limited, and includes origin, destination, negotiation ID, message ID, nonce, and ciphertext.
- **[Code]** The server validates outer routing metadata and the registered sender, then forwards the envelope or queues it best-effort. The queue is time-limited (default 60 seconds) and bounded per recipient (default 32 messages). It cannot decrypt or verify the browser envelope. The browser rejects the Python peer’s legacy plaintext offer/answer/ICE form; the Python peer does not currently consume the browser encrypted-envelope form. See [docs/network-protocol.md](network-protocol.md) and `handle_client` in [mycelium-server/server.py](../mycelium-server/server.py).
- **[Code]** Once the WebRTC data channel is open, Mycelium packets travel directly between endpoints, not through the signalling server. An already-open browser data channel survives loss of its signalling WebSocket. A new negotiation cannot proceed over that lost WebSocket unless another signalling path is added.
- **[Code]** `PeerRecoveryCoordinator` in [src/p2p/peer-recovery.ts](../src/p2p/peer-recovery.ts) prioritises previously connected peers when they appear in its discovered online list, then considers other discovered IDs. In [src/App.tsx](../src/App.tsx), `discoverOnlinePeers` calls `requestOnlinePeerList` on the signalling WebSocket. Python recovery combines its online list, persisted peer IDs, and a server-provided peer pool in [mycelium-peer/bot/peer.py](../mycelium-peer/bot/peer.py).
- **Important source discrepancy:** The current checked-in v1 packet contract lists no P2P peer-candidate exchange message, and the reviewed recovery wiring obtains candidates from the server’s online list plus prior local contacts. I found no checked-in protocol path by which two already-connected peers gossip new peer addresses. The earlier project premise that candidate gossip is implemented is therefore **not verified by the current source inspected for this proposal**. If it refers to an uncommitted branch or separately deployed code, that code was not available here. The design below treats peer-to-peer exchange of signed candidate records as future work.
- **[Code]** The server’s online list is a transient view of registered WebSocket clients, not authoritative membership. `PEER_POOL_GET` and `POPULAR_PEERS_GET` return suggestions derived from stored discovery data; they do not prove reachability or authorise a connection. See `broadcast_peer_list`, `load_peer_pool`, `load_popular_peers`, and `handle_peer_pool_get` in [mycelium-server/server.py](../mycelium-server/server.py).

### 2.3 MOTS and storage

- **[Code]** `ObjectTransport` carries `OBJECT_STORE`, `OBJECT_BATCH`, `FIND`, and `FIND_RESPONSE` only. Distributed objects are individually signed and validated; the transport packet signature does not replace object verification. The existing object format and Mycelium P-256 authorship must remain independent of a future transport identity.
- **[Code]** FIND already has request IDs, expiry, a TTL, optional origin, request de-duplication, fanout, and per-request aggregation/routing state. Browser routing and aggregation are implemented in `handleObjectPacket` in [src/App.tsx](../src/App.tsx) and helpers in [src/object-layer/transport.ts](../src/object-layer/transport.ts). Python implements corresponding logic in `_handle_find`, `_handle_find_response`, and `_complete_find` in [mycelium-peer/bot/peer.py](../mycelium-peer/bot/peer.py).
- **[Code]** A FIND response can carry an object through intermediate peers, but this proves only that the request/response path existed at that time. It does not prove that the endpoints have a direct connection. Browser aggregation relays child results upstream; the Python peer also stores validated child results while aggregating. These are not equivalent to a general durable object-forwarding service.
- **[Code]** Replication currently behaves differently across code paths and runtimes. TypeScript `replicateObject` sends directly to a bounded list of currently connected peers; it logs that an accepted transport send does not confirm remote storage. Browser feed-batch and some received-post paths call `receiveBatchAndReplicate`/`receiveAndReplicate`, while the generic `OBJECT_STORE` handler uses `receiveObjectPacket` to store and validate without recursively replicating. Python `receive_object_from` stores validated accepted objects and then calls `_replicate_object` to send to adjacent peers. Neither implementation has a global replica count or can prove that a recipient durably stored an object.
- **[Code]** The browser outbox stores object IDs and retry metadata, resolves the object from local storage, and retries direct sends/replication on later flushes. It is not a general multi-hop per-route forwarding queue. Browser object GC uses storage watermarks and retention priority; tombstones have defined grace periods. Python stores objects and tombstones in SQLite, caps the object cache, and prunes old objects. Relevant sources: [src/object-layer/outbox-service.ts](../src/object-layer/outbox-service.ts), [src/object-layer/transport.ts](../src/object-layer/transport.ts), [src/object-layer/storage-gc.ts](../src/object-layer/storage-gc.ts), [src/object-layer/deletion.ts](../src/object-layer/deletion.ts), and [mycelium-peer/bot/store.py](../mycelium-peer/bot/store.py).

## 3. Conceptual architecture

In the diagram, solid lines are established direct peer sessions; dotted arrows carry only coordination; dashed arrows represent explicit MOTS object movement and storage.

```mermaid
flowchart LR
  Sources["Replaceable entry sources<br/>cached peers • signed lists<br/>QR / invitation • optional services"]
  A["Peer A<br/>browser or native"]
  B["Peer B<br/>currently connected helper"]
  C["Peer C<br/>browser or native"]
  Coord["Connection coordinator<br/>direct attempts • ICE<br/>bounded signalling forward"]
  MOTS["MOTS<br/>FIND • validation<br/>storage • replication • expiry"]
  Direct["Direct endpoint-to-endpoint<br/>WebRTC / native session"]

  Sources -. "signed, expiring peer records" .-> A
  A ---|"direct authenticated session"| B
  B ---|"direct authenticated session"| C
  A -. "opaque, end-to-end protected offer / candidates" .-> B
  B -. "forward; no authority over SDP" .-> C
  C -. "answer / candidates via B" .-> B
  B -. "return to A" .-> A
  A -->|"ICE succeeds"| Direct
  Direct --> C
  A ==>|"MOTS FIND / object transfer"| B
  B ==>|"MOTS validate, store, and forward"| C
  MOTS -. "policy runs at each peer; not a tunnel" .-> B
```

The coordinating peer is not on the final direct connection. If direct ICE fails, this proposal does not silently keep application traffic on B. MOTS can still move objects A→B→C if those peers accept that object under storage and forwarding policy; that is an object-layer action, not an arbitrary network tunnel.

## 4. Layer responsibilities

| Layer | Responsibility | Must not become |
|---|---|---|
| Mycelium identity | Sign authorship, social identity records, and transport-identity bindings with the existing P-256 key. | A transport key or a global trust score. |
| Transport adapter | Establish and maintain authenticated point-to-point sessions using an available transport; expose framing, backpressure, and lifecycle. | Object storage, content discovery, or an implicit multi-hop tunnel. |
| Peer session | Run existing Mycelium application packet handling: HELLO, liveness, profiles, feed sync, object transport, and bounded connection requests. | A new source of truth for object IDs or object authorship. |
| Peer discovery and knowledge | Exchange signed, expiring identity-to-transport bindings, candidate addresses, and claims. Track local provenance and observations. | A trusted, globally complete topology map or MOTS content index. |
| Connection coordination | Choose an initiator; exchange SDP/ICE or native hole-punch information; route short-lived coordination messages; enforce request and resource limits. | A mandatory central authority, a TURN-like fallback, or a permanent application relay. |
| MOTS | Validate, find, store, replicate, delete, forward, expire, and garbage-collect Mycelium objects according to current object semantics. | A libp2p DHT, PubSub, or transport-specific storage scheme. |
| Bootstrap source | Offer an optional initial set of signed peer records. | An authority that decides membership, trust, or object validity. |

`ObjectTransport` is a useful seam for object packets, but it does not cover the whole session layer. A gradual migration should add a transport/session adapter beneath the existing packet and object handlers rather than forcing all application behaviour through the current object-only interface.

## 5. Capability and evidence model

### 5.1 Signed claims and address leases

**[Recommendation]** Define a versioned signed record, authored by the full Mycelium P-256 public key, containing:

- network/protocol namespace and schema version;
- full Mycelium public key plus derived fingerprint;
- one or more transport Peer IDs and the transport-key algorithm;
- dialable multiaddresses or WebRTC endpoint descriptors;
- self-claimed capabilities, such as `webrtc-direct-listener`, `native-quic-dial`, `browser-webrtc-dial`, `coordination-forwarder`, `mots-store-forward`, or `local-discovery`;
- a monotonically increasing revision, creation time, short expiry, and optional previous-record hash/revocation marker.

The signed record asserts that the Mycelium identity authorises the named transport identity and advertises the address. It does **not** prove the address is current, reachable, safe, or trustworthy. A successful Noise/libp2p or Mycelium-authenticated session verifies control of the transport key and Mycelium key respectively; it still does not establish permission to store content or trustworthiness.

Transport address changes should produce short-lived leases. A WebRTC Direct certificate hash can change across listener restarts even when its Peer ID is stable unless the certificate is persisted; the POC handover documents this limitation. A stale record should expire rather than cause indefinite retries. Key rotation should be a new P-256-signed binding, not a change to historical object authorship.

### 5.2 Keep observed evidence local and distinct

Each peer should keep a bounded local evidence ledger with category, source, confidence, age, and expiry. Recommended separate categories:

1. **Direct session evidence:** this node authenticated and connected to that peer at a time; include duration and failure history.
2. **Reachability evidence:** a specific address or capability succeeded from a specific vantage point. It is not proof that all other peers can reach it.
3. **FIND forwarding evidence:** a peer forwarded a request or returned a useful result. This demonstrates responsive forwarding, not a direct link between the FIND origin and result supplier.
4. **Validated object-supply evidence:** a peer supplied a signature-valid, non-expired object. This demonstrates useful supply, not permanent availability or honesty outside that object.
5. **Self-asserted capability:** signed by the peer but not independently verified.

**[Code]** Mycelium already distinguishes direct connection observations, FIND forwarding observations, and validated object-supply observations in [src/p2p/local-observations.ts](../src/p2p/local-observations.ts). It expires and caps these records. `estimatePeerUsefulness` in [src/p2p/peer-usefulness.ts](../src/p2p/peer-usefulness.ts) computes local, decayed estimates; `prioritizePeerCandidates` in [src/p2p/peer-recovery.ts](../src/p2p/peer-recovery.ts) rotates exploration and useful candidates. These are good priors, not a global reputation oracle or proof of address quality.

**[Recommendation]** Keep evidence local initially. If observations are later gossiped, include observer, timestamp, evidence type, and signature; cap influence per observer and per identity; decay old evidence; and never let a single source dominate. Preserve exploration of unfamiliar peers and network/path diversity. Identity signatures prevent unauthorised attribution but do not prevent Sybil identities from manufacturing claims.

## 6. Connectivity and coordination strategy

### 6.1 What the mechanisms do—and do not do

- **ICE** gathers candidate addresses and checks candidate pairs. It uses STUN for server-reflexive address discovery and can use TURN relay candidates. ICE is not a guarantee of direct connectivity. See [RFC 8445](https://www.rfc-editor.org/rfc/rfc8445).
- **STUN** can reveal an address mapping from the perspective of a server. It does not itself relay application traffic and does not guarantee that another peer can use the mapping.
- **TURN** forwards packets between endpoints when a direct path cannot be established. It is an application-traffic relay, not merely a signalling channel; Mycelium should not rely on TURN or an equivalent peer relay for its stated direct-communication goal. See [RFC 8656](https://www.rfc-editor.org/rfc/rfc8656).
- **UDP/TCP hole punching** may work when both peers can make coordinated outbound attempts and their NAT/firewall behaviour permits it. Endpoint-dependent mappings, strict filtering, UDP blocking, carrier-grade NAT, and multiple layers of NAT can make it fail. See [RFC 5128](https://www.rfc-editor.org/rfc/rfc5128).
- **DCUtR** coordinates simultaneous native TCP/QUIC attempts over an existing libp2p relayed connection, then upgrades to direct when possible. The protocol is a coordination mechanism, but its bootstrap connection is a Circuit Relay connection. It is not a browser-native hole-punching mechanism and does not promise that the relay can be removed if the direct attempt fails. See the [DCUtR specification](https://github.com/libp2p/specs/blob/master/relay/DCUtR.md).
- **WebRTC Direct** lets a browser dial a publicly reachable native WebRTC Direct listener without an SDP signalling server. A browser cannot itself listen on a WebRTC Direct UDP address. See the [WebRTC Direct specification](https://github.com/libp2p/specs/blob/master/webrtc/webrtc-direct.md).
- **Browser-to-browser libp2p WebRTC** uses a Circuit Relay path to exchange SDP and trickled ICE candidates, then closes the signalling stream when a direct connection succeeds. If the direct attempt fails, application behaviour over the remaining relay is out of scope of that WebRTC spec and is a policy choice. The relay transport itself can carry application streams; it is not inherently limited to signalling. See the [WebRTC specification](https://github.com/libp2p/specs/blob/master/webrtc/webrtc.md) and [js-libp2p WebRTC documentation](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webrtc/README.md).

### 6.2 Topology and feasibility matrix

| Participants / conditions | Likely available path | Evidence and limitations |
|---|---|---|
| Browser → public native WebRTC Direct listener | Direct WebRTC data channel. No signalling broker, TURN, or Circuit Relay is required for the demonstrated POC topology. | **[POC]** Local loopback tests passed; the operator reported successful external desktop and cellular iPhone tests. The external raw negotiation logs were not supplied. The test did not use Mycelium packets or identities. |
| Public native peer ↔ public native peer | Direct native TCP/QUIC/UDP or WebRTC Direct where both implementations and firewall rules support the chosen transport. | **[Inference]** Technically straightforward when addresses and protocol support align; not validated by the browser–Python POC. |
| Native peer behind NAT → public native listener | Outbound connection to a published public listener; alternatively ICE/STUN and native hole punching where available. | Mycelium Python currently configures an ICE server by default and permits environment configuration. A public listener remains the simplest path. NAT/firewall conditions still govern success. |
| Browser A ↔ browser B | WebRTC with an authenticated signalling path and exchanged candidates; STUN may help discover candidates. A currently connected peer could forward signalling while endpoints attempt direct ICE. | Browser WebRTC needs browser-supported APIs; it cannot expose arbitrary UDP/TCP listeners. The current Mycelium implementation uses the WebSocket server; the peer-assisted approach is plausible but not implemented or tested. |
| Two NAT-confined native peers, no public third peer | Sometimes direct UDP/TCP hole punching if both know useful observed addresses and coordinate simultaneous attempts over an existing path or side channel. | **[Inference]** No guarantee. Without a path to exchange the candidate/timing information they cannot coordinate. Endpoint-dependent mapping/filtering or blocked protocols can defeat the attempt. |
| Browser and restrictive-NAT peer, no reachable listener and no coordination path | No dependable direct connection. | There is no protocol-only solution when packets cannot reach either endpoint and the peers have no shared route for coordination. A relay would change the design and is explicitly not assumed. |

The POC is narrowly useful evidence: pinned js-libp2p and py-libp2p versions interoperate over WebRTC Direct for a browser dialing a public Python UDP listener. Its echo and reverse-stream tests do not establish browser-to-browser connectivity, general NAT traversal, complete libp2p interoperability, or Mycelium application compatibility. See [docs/browser-python-webrtc-direct-handover.md](browser-python-webrtc-direct-handover.md) and the isolated [POC README](../browser-python-webrtc-direct-poc/README.md).

### 6.3 Peer-assisted signalling feasibility

**[Inference]** Existing authenticated peer sessions can carry a small coordination protocol without carrying application payloads for the new pair:

1. A creates an offer and a fresh negotiation ID for C.
2. A signs and encrypts the SDP/ICE message end-to-end for C, including immutable origin, destination, negotiation ID, message ID, and expiry.
3. A sends a short-lived forwarding request to directly connected B, identifying C and a bounded forwarding budget.
4. B forwards the opaque envelope only if policy, quotas, and destination checks allow it. It records a temporary return route from request ID to A.
5. C authenticates A’s signing identity, checks the destination, expiry, replay state, and active negotiation, then returns its answer and ICE candidates in end-to-end protected envelopes through B.
6. A and C attempt a direct ICE connection. Once open, their application packets flow directly. B is not retained in the data path. If ICE fails, the coordinator reports failure; it must not turn the failed attempt into a permanent relay.

Use the existing signed/encrypted envelope design as prior art, not as proof that it can be routed through peers today. Current envelopes already bind origin/destination, negotiation ID, signal type, expiry, and message ID; an intermediary can forward the opaque envelope while seeing routing metadata and traffic timing.

**Protocol changes required before implementation:**

- a versioned `SIGNAL_FORWARD_REQUEST` / `SIGNAL_FORWARD` / `SIGNAL_FORWARD_RESULT` family or equivalent stream protocol;
- destination transport/Mycelium identity binding and full-key verification;
- end-to-end origin authentication and encryption for SDP, ICE, and native coordination details;
- hop limit, request ID, expiry, duplicate cache, bounded return-route state, and deterministic cleanup on completion, rejection, disconnect, or timeout;
- explicit forwarding authorisation, per-origin and per-neighbour rate limits, maximum pending negotiations, envelope-size limits, and backpressure;
- response routing through the stored upstream route, without trusting a response’s claimed sender until the destination verifies its signature;
- safeguards for simultaneous initiation, glare, retries, and stale candidates, preserving the existing active-negotiation-ID semantics.

Start with **one forwarding hop**. Multi-hop signalling increases route state, loop handling, latency, abuse surface, and the number of peers that learn that A is trying to reach C. Add it only if measured connectivity gaps justify the complexity.

The helper can still delay, drop, duplicate, or refuse a message. End-to-end cryptography prevents it from silently changing the authenticated offer or answer, but cannot prevent denial of service or conceal all metadata. It must not be trusted to assert that A and C connected; only A and C’s authenticated direct session can establish that fact.

## 7. MOTS multi-hop object distribution

### 7.1 Keep content and networking separate

MOTS remains the authority for object IDs, P-256 signatures, schema validation, FIND, object stores, replication, deletion requests, tombstones, and garbage collection. Do not replace FIND with Kademlia or distribute Mycelium objects through generic PubSub. A networking layer may supply sessions and candidate peers; MOTS decides whether an object can be stored, returned, or forwarded.

The desired topology is:

```text
A wants object X for C
A ──direct session── B ──direct session── C
   FIND/transfer     validate + optionally store     transfer
```

B’s role is explicit MOTS participation. B may validate X, decide whether local policy permits storage, retain it under storage-pressure rules, and later forward it. B is not a transparent packet router for every application message between A and C.

### 7.2 Proposed store-and-forward rules

**[Recommendation]** Introduce durable, bounded forwarding as a MOTS feature in small stages:

- **Validate before admission:** enforce packet/object size limits, object signature and ID validation, expiry, deletion/tombstone state, recipient rules, and policy before durable queueing.
- **Queue references, not duplicate payload copies:** persist object IDs and delivery/forwarding metadata; retrieve the immutable signed object from the existing store. Do not put plaintext private-message content into a new queue. Existing encrypted-object policy and recipient restrictions remain in force.
- **Separate replica targets from hop limits:** the current signed `replication_budget` is not a reliable global replica count and must not be reinterpreted as a hop counter. Define a distinct, bounded forwarding policy. If the policy affects object semantics, version it and preserve the signed-object compatibility contract; otherwise start with conservative local forwarding quotas and transient transfer metadata.
- **Bound every resource:** per-peer pending requests, per-object retry count, bytes and object count per queue, aggregate storage quota, max hop count, max age, object-type eligibility, and per-connection bandwidth. Reject or defer work when limits are reached; do not silently claim it was stored.
- **Deduplicate by immutable object ID:** repeated delivery must be idempotent. Persist recent transfer/receipt state only as long as needed for retry and loop suppression. Expire this state independently from the object’s own lifetime.
- **Prioritise and evict by MOTS policy:** user-owned, followed, explicitly valuable, and deletion-related data can receive higher local retention priority according to existing rules. Make storage pressure visible and deterministic. A peer’s storage policy is local; it does not guarantee a network-wide replica count.
- **Retry opportunistically:** retry when a suitable direct peer becomes available, use backoff and jitter, and cancel when the object expires, is tombstoned, or no longer satisfies policy. A direct send accepted by a transport is not proof of durable remote storage. If acknowledgements are added, define them as evidence of a particular receiver’s acceptance, not permanent availability.
- **Keep query and transfer semantics distinct:** forwarding a FIND request is not an object transfer. Receiving a FIND response through B does not prove A–C connectivity. A later direct route may be used for subsequent transfers, while data already stored at B remains available if a peer disappears.
- **Respect privacy:** a forwarder can see object IDs, authorship metadata, timing, and possibly recipient metadata even where payloads are encrypted. Recipient-specific objects should not become broadly replicated merely because the network can forward them. Default forwarding eligibility should be conservative and consistent with existing object policy.

**[Code]** Mycelium already has pieces to reuse: FIND aggregation and route expiry; object-ID validation; idempotent stores; browser outbox retry metadata; Python’s persistent SQLite object cache; deletion tombstones; and bounded/priority-based browser garbage collection. The important gap is a common, explicit policy for durable multi-hop forwarding across browser and Python peers. Current behaviour is partly opportunistic and differs by code path/runtime.

### 7.3 Partitions and recovery

In a partition, each connected component can continue serving locally stored objects and performing local operations. Objects queued for other peers wait for an available path and expire under policy. If B disappears, A’s queued work should be retried through another neighbour; any validated copy already stored by another peer remains useful. On reconnection, ordinary object-ID deduplication, validation, and tombstone rules reconcile duplicate deliveries. There is no global consensus or guarantee that every partition has every object.

FIND can discover available data only through the peers reachable over the active graph. A FIND result is an observation at a time, not proof of durable global availability. This preserves current MOTS meaning and avoids a new global content index.

## 8. Bootstrap and peer discovery

### 8.1 Redundant, replaceable entry routes

**[Recommendation]** Support these independent, optional entry mechanisms:

1. **Cached/previously known peers:** persist a bounded set of last-known signed records and retry with expiry/backoff.
2. **Multiple independently operated bootstrap endpoints:** query several sources without designating one authoritative endpoint. Accept only correctly signed records; compare overlapping records and retain source provenance.
3. **Replaceable application seed lists:** ship a small default list for convenience, signed by the release/update authority and refreshable. Treat each entry as a hint and permit users to replace or disable it. The list must never be mandatory for an already-connected network.
4. **Mirrored signed lists:** mirrors can distribute bytes, but a Mycelium identity must sign its own binding/record. A mirror’s signature proves who published the list, not that every listed peer is trustworthy or reachable.
5. **Peer introductions:** a connected peer can forward a signed record or invitation. The receiver verifies the subject’s identity and then independently attempts a connection.
6. **QR/manual exchange:** export a short-lived signed invitation or peer record with the current address/transport ID and a fingerprint/checksum. This permits first contact without an online bootstrap service.
7. **Local discovery:** useful on a LAN, but optional and scoped; it does not solve Internet-wide bootstrap.

An introduction is authentic only to the extent that the record is signed by the identity it claims to represent or is vouched for by a known introducer. Neither form proves benign behaviour. A new peer must validate identity binding and authenticate a connection before accepting the endpoint as that peer. The network should not treat an online peer, a popular peer, or a signed address as globally trusted.

Libp2p Rendezvous is designed for generalized discovery and supports signed peer records and expiring registrations, but its specification labels Sybil/spam mitigation as unresolved. Treat it as one replaceable discovery option, not a complete trust or anti-abuse design. See the [Rendezvous specification](https://github.com/libp2p/specs/blob/master/rendezvous/README.md).

### 8.2 Irreducible bootstrap limit

A device with no cached peer, no signed address/invitation, no accessible bootstrap endpoint, and no person or device from which it can receive peer information has no information from which to identify the network. No decentralized protocol can discover an existing disconnected network without some external input. Redundant signed sources, cached records, peer-to-peer introductions, QR exchange, and replaceable application lists reduce the likelihood of isolation; they cannot eliminate this limit.

After a peer has joined, it can learn from the available mesh and continue operating if individual bootstrap services disappear. If all peers and services have disappeared, stale lists and old signatures cannot recreate a live network. If censorship or physical isolation blocks all usable channels, software cannot guarantee connectivity.

## 9. Security, privacy, and abuse model

### 9.1 Protections to preserve or add

- **Identity impersonation:** current Mycelium packet/object signatures and full public-key checks authenticate Mycelium authorship. A future libp2p Peer ID must be signed into a transport binding and verified at session establishment. Do not equate transport identity with Mycelium social identity.
- **Redirected signalling:** origin, destination, negotiation ID, type, expiry, message ID, and ciphertext must be end-to-end signed/encrypted. The destination verifies all of them before applying SDP or ICE. The helper must not be able to change the destination without invalidating the signature.
- **Replay and stale negotiation:** retain unique negotiation IDs, short expiry, duplicate-message cache, active negotiation checks, and per-negotiation ICE queues. Reject candidates for a closed or superseded negotiation.
- **Request flooding/resource exhaustion:** rate-limit before expensive parsing/crypto where possible; cap pending negotiations, forwarding routes, candidate counts, envelope sizes, connection attempts, object sizes, FIND states, and storage. Enforce quotas per authenticated peer and global process. Use backpressure and timeouts.
- **Loops and duplicates:** request IDs plus expiry/hop bounds and bounded duplicate caches stop repeated signalling routes. Object IDs and idempotent storage suppress duplicate MOTS objects. Do not rely on TTL alone: a malicious intermediary can reset unauthenticated hop metadata.
- **False addresses/capabilities:** signatures prove who made a claim, not whether it is currently reachable. Verify with a direct authenticated dial from the observing peer; expire claims and store observation provenance locally.
- **Suppression/denial:** a malicious helper can drop or delay signalling, advertise false records, or refuse to forward. Retry through another independent path/source. There is no cryptographic remedy for a peer that controls the only route.
- **Sybil identities:** creating many public keys is cheap; P-256 signatures, libp2p Peer IDs, and signed records do not prove one human or one device per identity. Use local quotas, relationship-based policy, bounded influence, diverse sources, and optional invitations; do not claim Sybil resistance from signatures alone.
- **Privacy:** direct WebRTC connections expose network-address information to the remote endpoint; a signalling helper may observe that A is trying to contact C, message timing, sizes, and routing metadata even if the SDP/ICE payload is encrypted. Peer graph and object-supply observations can reveal relationships. Keep records local by default, minimise metadata, use expiry, and offer user controls where relevant.
- **Object spam:** validate before storage/forwarding; limit storage and forwarding per identity/session; preserve object expiry, tombstone checks, and GC. A valid signature is not permission to consume unlimited resources.

### 9.2 Failure scenarios

| Scenario | Recovery / remaining limit |
|---|---|
| One bootstrap or signalling service disappears | Use another source, cached peer records, manual invitations, or the connected mesh. New candidate discovery falls back only to configured alternatives; no source is mandatory. |
| All known bootstrap services disappear | Existing connected peers can continue exchanging knowledge and MOTS objects. A newcomer needs a cached record, invitation, QR, or another reachable source; otherwise it cannot join. |
| A large group of always-online peers goes offline | Reconnect using other locally known candidates; partitioned groups continue locally. Data with no surviving copy is lost. No persistence guarantee exists without a surviving replica. |
| Peer advertises false address/capabilities | Treat as a hint; perform bounded dial attempts and expire failures. A signature does not make the address true. |
| Peer creates many fake identities | Apply per-session/global quotas, diversity and local trust policy. Signatures alone cannot solve Sybil attacks or identity scarcity. |
| Network splits into partitions | Each component continues with local objects and peer knowledge. Queues wait or expire. Reconciliation happens when paths return; no global ordering/consensus is promised. |
| Direct connection between A and C fails | Try other candidate addresses and permitted direct coordination. If an overlay path exists, MOTS may still store/forward objects. If no direct path and no allowed relay, arbitrary live A–C traffic cannot proceed. |
| Intermediate MOTS forwarder disappears | Retry through another connected peer; use any other surviving validated object copies. If the only copy or queue was on the lost peer, data is unavailable. |
| Malicious peer floods FIND, signalling, or objects | Enforce per-peer rate and size caps, finite state/queue/storage, timeouts, admission policy, and blocking. A reachable attacker can still consume some resources before identification or enforcement. |
| Network operator blocks known endpoints, ports, or protocols | Try other independently operated sources and transports where policy and platform allow. Do not promise evasion of broad blocking, endpoint blocking, protocol fingerprinting, legal restrictions, or physical disconnection. |
| First-time user has no peer information | Use a replaceable seed list, independent source, local QR/manual introduction, or friend invitation. If all are absent/inaccessible, discovery is impossible. |

## 10. Implementation feasibility and choices

### 10.1 Current implementations

| Implementation | Relevant evidence | Assessment for Mycelium |
|---|---|---|
| js-libp2p | `@libp2p/webrtc` documents browser WebRTC and WebRTC Direct; the latter supports browser dialling to a public listener but browsers cannot listen. Its browser-to-browser WebRTC flow exchanges signalling over a Circuit Relay connection before direct ICE. | Promising for browser transports, but WebRTC Direct does not solve browser-to-browser by itself. The POC pins `libp2p` 3.5.1 and `@libp2p/webrtc` 7.0.2. |
| py-libp2p | Upstream README currently marks browser-to-server and private-to-private WebRTC as prototype/unstable, while listing TCP, QUIC, WebSocket, Circuit Relay v2, AutoNAT, hole punching, Rendezvous, and bootstrap support. It describes ongoing work toward production readiness. | Demonstrated interoperability is useful; do not infer production maturity from the POC. Native Python peer support needs reliability, resource, and cross-version evaluation. |
| go-libp2p | Upstream js-libp2p WebRTC documentation states Node.js, Go, and Rust libp2p can listen on/dial WebRTC Direct addresses. The go-libp2p repository contains a WebRTC transport implementation and tests. | A plausible option for always-on native participants, subject to testing the precise wire versions, address discovery, persistence, and Mycelium adapter. Do not require all peers to use one language. |
| rust-libp2p | The js-libp2p documentation also states Rust can listen on/dial WebRTC Direct; rust-libp2p maintains native transport and hole-punching test infrastructure. | Viable native alternative, but no Mycelium interoperability test is demonstrated here. |
| Current Mycelium browser/Python network | Custom browser `RTCPeerConnection`/data channel and Python `aiortc`; central server handles current WebRTC signalling/discovery. Current wire formats differ: browser encrypted signals, Python legacy plaintext signals. | Preserve it in parallel until a new adapter passes identity, session, and object-continuity tests. Do not assume the POC can replace it automatically. |

**[Upstream]** The libp2p WebRTC Direct v2 flow avoids SDP credential munging used by v1; browser implementations should prefer v2 as browser support for munging is being removed. The Python POC listener accepts both versions, but the operator-reported external runs did not record the selected dial version. See the [WebRTC Direct specification](https://github.com/libp2p/specs/blob/master/webrtc/webrtc-direct.md) and [POC handover](browser-python-webrtc-direct-handover.md).

**[Recommendation]** Do not choose an implementation based on language uniformity. Keep a wire-compatible Mycelium application protocol above transport adapters. Evaluate py-libp2p for current Python integration, and consider Go or Rust for persistent native participants only if operational maturity materially improves. Browser clients remain constrained by browser APIs. No implementation’s transport authentication replaces Mycelium’s P-256 identity and object signatures.

### 10.2 Why not Kademlia or GossipSub now?

Kademlia would introduce a new peer/content routing structure; GossipSub would introduce topic-based dissemination. Neither is required to establish direct peer sessions or to preserve Mycelium FIND and MOTS. Mycelium needs bounded peer knowledge and object-specific forwarding, not a second authority for content location or global message broadcast. Reconsider them only if measured scale and failure tests show a concrete gap that existing peer exchange and FIND cannot meet.

## 11. Architecture comparison

| Option | Complexity | Resilience | Security/operational trade-offs | Limitations |
|---|---:|---|---|---|
| A. Central signalling/discovery only | Lowest; already deployed | Existing direct sessions survive server loss; new connections and server-backed candidate discovery do not. | Central service sees relationship/timing metadata and is a bootstrap/signalling dependency; easy to operate and debug. | Fails the goal of independent new connections after the service disappears. |
| B. Opportunistic signalling via one directly connected peer | Low-to-medium; bounded route state and a forwarding protocol | Removes the signalling-server requirement when A can reach B and B can reach C. | End-to-end encryption/signatures limit tampering; B can still observe metadata, suppress, or flood. Requires quotas and route expiry. | One hop only; direct ICE may still fail; no bootstrap for a peer with no contacts. |
| C. Multi-hop signalling through the overlay | Highest; routing, loop prevention, route lifecycle, privacy and abuse controls | Works across longer connected paths and can avoid a dedicated server while a path exists. | More peers observe relationship metadata; more latency/state and denial points; easy to amplify malicious requests without strict budgets. | Does not improve NAT reachability by itself. A path for signalling is not a direct media path. |
| D. Multiple independent signalling/bootstrap services | Medium; client configuration, record validation, and service diversity | Survives individual service outages and reduces single-operator dependence. | Operators can still censor, return stale/poisoned data, or correlate users. Signed records reduce authority but not service availability or Sybils. | Still depends on some available source for newcomers; does not eliminate service dependency or guarantee direct connections. |

**Recommendation:** Combine D’s optional redundancy with B’s one-hop peer-assisted signalling and direct transports. Keep C as a later, evidence-driven extension. Continue A as the convenient default during migration, but do not build a mandatory central fallback. Keep MOTS multi-hop separate: object forwarding may be multi-hop even when signalling forwarding starts as one hop.

## 12. Migration and development stages

Each stage should be independently reviewable and retain a rollback path. No stage requires changing existing object IDs, signed object bytes, FIND meaning, or storage semantics.

1. **Baseline and contract agreement.** Reconcile the current-source candidate-gossip discrepancy. Record actual packet types, current ICE server configuration, transport identity model, and supported peers. Define direct-only application traffic and the evidence categories before protocol work.
2. **Identity binding and address leases.** Specify cross-language fixtures for a P-256-signed binding to a transport Peer ID and current address, including full public key, revision, expiry, rotation, and revocation. Test wrong-key, stale, rollback, and transport-key-rotation cases. Preserve historical objects.
3. **Transport adapter in parallel.** Extend the isolated browser–Python POC into an opt-in Mycelium session adapter. Verify the binding, negotiate an explicitly versioned packet stream, and dispatch current Mycelium packet types without altering object semantics. Keep the existing WebRTC managers available.
4. **Redundant bootstrap and manual introductions.** Support multiple non-authoritative sources and signed, expiring export/import (QR/manual). Store provenance and validate records independently. Prove joining when any one source is unavailable and when all but a cached/manual source are unavailable.
5. **Peer candidate exchange and local evidence.** Introduce bounded exchange of signed peer records over authenticated sessions. Expire records, cap list sizes and source influence, and keep direct-connection, FIND-forwarding, and validated-object-supply observations separate. Test poisoned lists and Sybil pressure.
6. **One-hop signalling assistance.** Forward only short-lived, end-to-end protected signalling messages through a directly connected helper. Add explicit accept/reject policy, duplicate/replay protection, cleanup, rate limits, and a direct-connection-only success criterion. Do not carry application data on the helper path.
7. **Native hole-punch experiment.** Only if native peers need it, test current DCUtR/native transports with public and NATed peers. Keep relay use optional and explicitly temporary for coordination; never silently retain application streams on a relay. Do not claim browser DCUtR support.
8. **Formal MOTS store-and-forward.** Agree on forwarding eligibility, hop/age bounds, persistence, retry, acknowledgements, storage priority, tombstone handling, DM/privacy policy, and quotas. Add cross-language tests with A–B–C where A and C have no direct connection. Avoid changing object semantics unless a versioned signed-policy change is approved.
9. **Shadow/canary migration.** Run old and new transports separately for a small opt-in peer set. Verify duplicate safety, object continuity, deleted-object/tombstone propagation, reconnection, browser sleep/wake, load, and rollback. Retire old paths only after sustained measured evidence.

## 13. Testing plan

### Connectivity and identity

- Browser→public Python WebRTC Direct, with v2 explicitly selected, then versioned browser→Go/Rust listener tests if those options are considered.
- Public→public native; native behind NAT→public listener; browser↔browser with central signalling; browser↔browser with one-hop peer assistance.
- A–B–C where A–C direct signalling is initially unavailable; verify the helper forwards offers, answers, and trickle candidates, then verify the selected ICE pair is direct and the helper is not used for application packets.
- Two NATed native peers with synchronised hole punching across endpoint-independent and endpoint-dependent mappings, CGNAT, UDP-blocked, multiple-NAT, IPv6, and firewall-restricted cases. Record failure as valid output, not a test failure in itself.
- Wrong Mycelium key, wrong transport Peer ID, expired/stale binding, address change, record rollback, replayed offer/answer/candidate, and identity/transport-key rotation.
- Drop the signalling WebSocket before offer, mid-SDP, and after data-channel open. Confirm existing session survival and that a new session requires another available path.

### Discovery and bootstrap

- Shut down one bootstrap source, then all online sources; join via cached record and via QR/manual introduction.
- Feed expired, malformed, unsigned, wrongly signed, stale-revision, and poisoned address records. Assert bounded attempts and no identity mismatch acceptance.
- Use many generated identities to measure quota enforcement and selection diversity; do not describe the result as Sybil-proof.
- Partition the network and verify that each component remains locally useful, then reconnect and observe bounded candidate and object convergence.

### MOTS multi-hop and abuse

- A requests an object from C through B; test B stores and forwards only when policy allows, then disappears before and after queue persistence.
- Verify duplicate object IDs, cyclic graph, route expiry, bounded hop count, queue byte limit, object expiry, invalid signature, expired object, tombstoned object, GC pressure, and outbox restart recovery.
- Verify object send acceptance is not reported as durable storage without an explicit receiver acknowledgement.
- Test public posts and recipient-specific encrypted objects separately; confirm metadata and payload policy do not unintentionally widen DM distribution.
- Flood FIND, signalling requests, invalid signatures, large envelopes, and object offers from one peer and many Sybil identities. Assert caps on pending negotiations, CPU-bound verification, route state, storage, and bytes.

**Acceptance principle:** demonstrate direct application transport only when the endpoint pair itself reports an authenticated direct session. Demonstrate MOTS forwarding only when the receiving peer validates/stores the object under the stated policy. Do not infer direct connectivity from a FIND response or object transfer via an intermediate.

## 14. Open decisions

1. Which Mycelium identity key signs transport bindings, and what exact full-key, revision, expiry, and revocation format is interoperable across TypeScript and Python?
2. Should browser transport identities persist across reloads? What user recovery/export process applies if browser storage is cleared?
3. Which transports are initial targets: browser→public WebRTC Direct only, browser-to-browser WebRTC, or native TCP/QUIC hole punching as well?
4. Which current ICE/STUN/TURN configuration is permitted during migration? A requirement to avoid TURN-like relaying must be enforced at connection and session policy, not merely described.
5. Should a peer forward signalling automatically, only after an explicit local setting, or only for known contacts? What per-neighbour and global budgets apply?
6. Is one hop sufficient for signalling, or is multi-hop a measured requirement? How much relationship metadata may helpers observe?
7. Which object types may be stored and forwarded by third-party peers? How do recipient-specific encrypted messages opt in or out without changing current semantics?
8. What does `replication_budget` mean across current runtimes, and should any future signed forwarding policy be added to the object format or remain a transfer-layer rule?
9. What minimum durable queue/storage capacity is expected from a peer, and how should low-storage or intermittent browser peers advertise willingness?
10. Which independent bootstrap operators, release-signing model, manual invitation format, and refresh channels are acceptable without giving any one source authority?
11. What compatibility horizon and evidence threshold are required before changing or decommissioning the current browser/Python signalling path?

## 15. Primary references

### Mycelium source and project documentation

- [Current network protocol contract](network-protocol.md)
- [Browser–Python WebRTC Direct POC handover](browser-python-webrtc-direct-handover.md)
- [Isolated browser–Python WebRTC Direct POC README](../browser-python-webrtc-direct-poc/README.md)
- [Browser signalling and online peer-list client](../src/p2p/signalling.ts)
- [Browser WebRTC peer manager](../src/p2p/webrtc.ts)
- [Application orchestration and FIND route state](../src/App.tsx)
- [Peer recovery coordinator](../src/p2p/peer-recovery.ts)
- [Local topology observations](../src/p2p/local-observations.ts)
- [Peer usefulness estimates](../src/p2p/peer-usefulness.ts)
- [Object transport interface](../src/object-layer/types.ts)
- [FIND, aggregation, replication, and object transport helpers](../src/object-layer/transport.ts)
- [Browser persistent outbox](../src/object-layer/outbox-service.ts)
- [Browser storage GC](../src/object-layer/storage-gc.ts)
- [Deletion and tombstone validation](../src/object-layer/deletion.ts)
- [Python peer, FIND, and replication](../mycelium-peer/bot/peer.py)
- [Python object and peer store](../mycelium-peer/bot/store.py)
- [Server signalling and discovery](../mycelium-server/server.py)

### Transport, NAT traversal, and discovery

- [libp2p WebRTC specification](https://github.com/libp2p/specs/blob/master/webrtc/webrtc.md)
- [libp2p WebRTC Direct specification](https://github.com/libp2p/specs/blob/master/webrtc/webrtc-direct.md)
- [libp2p DCUtR specification](https://github.com/libp2p/specs/blob/master/relay/DCUtR.md)
- [libp2p Circuit Relay v2 specification](https://github.com/libp2p/specs/blob/master/relay/circuit-v2.md)
- [libp2p Rendezvous specification](https://github.com/libp2p/specs/blob/master/rendezvous/README.md)
- [js-libp2p WebRTC transport documentation](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webrtc/README.md)
- [py-libp2p implementation and feature breakdown](https://github.com/libp2p/py-libp2p)
- [RFC 8445: ICE](https://www.rfc-editor.org/rfc/rfc8445)
- [RFC 5128: P2P communication across NATs](https://www.rfc-editor.org/rfc/rfc5128)
- [RFC 8656: TURN](https://www.rfc-editor.org/rfc/rfc8656)
