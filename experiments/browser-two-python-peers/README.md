# Browser + two Python peers: discovery-bound multi-peer integration

Run from the repository root:

```bash
PYTHONPATH=mycelium-peer node experiments/browser-two-python-peers/run.mjs
```

The runner starts an isolated local discovery server with a temporary TLS certificate and SQLite database, two independent Python `PeerNode` processes, a Vite server, and a real headless Chromium browser. It then:

1. Has each Python peer publish a signed transport binding under its own P-256 identity and libp2p Peer ID.
2. Has the browser publish its own signed binding.
3. Has both Python peers independently retrieve and verify the browser binding and map its transport Peer ID to the browser's Mycelium fingerprint.
4. Has the browser retrieve and verify both Python bindings, then establish two simultaneous direct WebRTC Direct sessions through one browser libp2p node and two separate `PeerConnectionManager` instances.
5. Verifies both Python P-256 profile signatures in Chromium and confirms each Python peer authenticates the browser's P-256 public key.
6. Sends one signed post to each Python peer, then uses the existing `replicateObject` implementation to replicate a third signed post to both connected peers.
7. Runs the production `collectFindResults` client with fanout 2. Both peers answer the same FIND request; the browser validates and deduplicates the results, collecting all three distinct objects.

The runner has passed twice consecutively with all 10 assertions true.

## Scope and limitations

This exercises real Chromium, real Python `PeerNode` processes, real libp2p WebRTC Direct streams, the isolated discovery service, signed transport-binding verification, the production peer-session adapter, the existing `PeerConnectionManager`, `PeerConnectionObjectTransport`, `replicateObject`, and `collectFindResults`.

The Python peers are independent and are not directly connected to each other. Replication in this test is browser-originated fanout to both direct peers; it does not test Python-to-Python forwarding. FIND aggregation is the browser's real multi-peer fanout/aggregation client collecting responses from both direct sessions; it does not test multi-hop Python FIND forwarding. The separate three-Python-peer test covers multi-hop forwarding and offline deletion/tombstone recovery.

For local loopback, Python publishes a signed public-shaped address and the browser test node's dial proxy rewrites that address to the actual loopback listener. The browser publishes a non-dialable placeholder address so Python can verify its transport identity without implying that a browser has a public UDP listener. The production private-address filter and default node factory are not weakened. No production discovery, Strato VPS, or deployed relay is used.

The runner reuses the existing Python discovery-session peer fixture, which also emits a few additional test packets and waits for a reconnect that this test does not perform; the runner terminates those temporary peer processes after all assertions pass. All temporary databases, TLS material, and peer data are removed on exit.
