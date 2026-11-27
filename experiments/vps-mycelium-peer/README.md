# Isolated Node WebRTC Direct peer

This is an integration-test peer, not a production bootstrap service. It implements the Mycelium application-session framing, P-256 profile authentication, signed transport bindings, validated object storage, and FIND responses needed to test a real browser app against a Node libp2p peer.

The peer refuses to start in the production mycelium:mainnet namespace. The harness uses mycelium:libp2p-vps-e2e, a temporary discovery database, and a separate peer identity/data directory.

Run npm run test:libp2p-vps-local for the local end-to-end test. It starts the peer on loopback and uses the E2E-only browser address rewrite to exercise the real direct WebRTC session path without a relay or production services. The Node peer runtime uses Node 22; set MYCELIUM_PEER_NODE if Node 22 is installed somewhere other than the default nvm path.

Run npm run test:libp2p-vps for the public VPS test. Set VPS_PUBLIC_IP and VPS_ALLOWED_SOURCE_IP to the VPS public IPv4 address and the Mac's current public IPv4 address. The test uses UDP 43091 and requires a temporary ingress rule restricted to the Mac address with the existing mycelium-vps-poc target tag. The runner copies a temporary peer script and data directory to the isolated VPS test workspace and removes them when the test ends.

The test peer stores objects in a bounded local JSON store. It does not implement full peer replication, tombstone propagation, production bootstrap registration, or production lifecycle management. No production discovery service, deployed relay, or VPS configuration is changed by either test runner.
