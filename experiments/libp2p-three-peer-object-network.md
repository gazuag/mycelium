# Three-peer libp2p object-network test

Run from the repository root on a machine with the optional Python libp2p dependencies installed:

~~~sh
PYTHONPATH=mycelium-peer browser-python-webrtc-direct-poc/.venv/bin/python experiments/libp2p-three-peer-object-network.py
~~~

The runner starts three independent Python processes. Each process creates its own Mycelium P-256 identity, persistent peer store, libp2p Ed25519 transport identity, and real WebRTC Direct listener bound to loopback. The peers form an A-B-C chain, then A-C is added for the returning-peer tombstone-recovery scenario. Every direct session performs the normal Mycelium HELLO/profile exchange and P-256 peer authentication.

The runner checks signed v3 object replication from A through B to C, duplicate-delivery idempotency, and multi-hop FIND aggregation from A through B to C. It then disconnects C, sends a signed delete request while C is offline, reconnects and re-authenticates C, and uses a FIND request routed through C to retrieve the delete request from B. C applies the tombstone, runs an intentionally constrained object-cache prune, and rejects a stale replay of the deleted post.

All peer databases, transport keys, and process state live in a temporary directory and are removed when the runner exits. It does not start or contact the production discovery server, the Strato VPS, or the deployed relay.

Important scope limitation: this is a real three-process libp2p/WebRTC Direct transport test, but the test harness explicitly installs the transport-peer-ID to Mycelium-fingerprint mapping before dialing. It therefore tests authenticated stream transport and application identity binding, not discovery publication/retrieval or the production address-selection policy. Those are covered by the separate discovery-binding and browser/Python tests. The cache-prune step verifies that a tombstone and its signed delete request survive object-cache pruning; it is not a long-duration test of the production GC scheduler under churn.
