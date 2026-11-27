# Mixed browser/Python multi-hop integration

Run from the repository root with the project's Node version and Python peer dependencies installed:

```sh
npm run test:libp2p-mixed
```

Use `npm run test:libp2p-mixed -- --headed` to open the actual Mycelium app in a visible browser window. Press Enter in the terminal to stop the isolated network and close the browser.

The runner starts an isolated local TLS discovery/signalling server, a local WSS Circuit Relay v2 helper, one real Mycelium Vite application, and two independent Python `PeerNode` processes. The discovery wrapper returns an empty peer list so the browser can be explicitly followed to Python A without also connecting directly to Python B.

The browser publishes its signed transport binding. Python A retrieves and verifies that binding and maps the browser transport Peer ID to the browser's Mycelium fingerprint. Python A and Python B retrieve and verify each other's signed bindings and map the remote transport Peer ID to the correct Mycelium identity. Python A establishes a direct WebRTC Direct session to Python B; the browser establishes a direct WebRTC Direct session to Python A. Both edges perform the normal P-256 application-profile authentication. Python cannot dial the browser because the browser has no public UDP WebRTC Direct listener; the browser initiates the direct session to Python A.

The browser sends a signed post to A. A stores it and replicates it to B. The runner then removes the local copy from A and the browser and issues a FIND specifically to A. A forwards the request to B, receives B's FIND_RESPONSE, aggregates it, and returns the object to the browser. The runner verifies that the same request ID reached B, that the response contains the requested object, and that the browser's normal FIND client validates and retrieves it.

For loopback testing, Python bindings advertise a public-shaped `8.8.8.8` address and the browser's E2E-only session-node proxy rewrites it to loopback. The Python-to-Python edge uses the verified discovery mapping but the runner supplies the actual loopback dial address directly; this does not prove public address selection for Python-to-Python dialing. The production browser node factory, private-address connection gater, discovery service, VPS, and deployed relay are not modified or used. The relay helper is used only for browser transport setup, not application payloads.

This test covers a mixed browser/Python application topology and multi-hop object replication/FIND. The separate three-Python-peer integration test covers duplicate delivery and offline deletion/tombstone recovery. Long-duration GC scheduling, sustained churn, and broader NAT combinations remain separate soak-test work.
