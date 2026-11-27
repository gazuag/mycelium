# Full Mycelium app: two-browser libp2p smoke test

Run from the repository root with Node.js 22+:

```sh
node experiments/app-libp2p-two-browsers/run.mjs
```

The runner launches two isolated browser contexts loading the actual Mycelium Vite application, an isolated local TLS discovery/signalling server with a temporary SQLite database, and a separate local WSS Circuit Relay v2 process. It enables `VITE_LIBP2P_RUNTIME_ENABLED` and the existing development E2E API only for that temporary Vite process. All test services, identities, databases, TLS material, and browser storage are temporary and removed on exit.

The test waits for both app instances to publish signed transport bindings, discovers each other through the isolated peer list, establishes direct browser-to-browser libp2p application sessions using the relay only for connection setup, sends a signed post through the normal application object transport, and retrieves it through the normal FIND client.

The relay is not allowed to carry Mycelium application streams: the session adapter accepts only direct WebRTC connections. The runner does not use production discovery, the Strato VPS, or the deployed relay.
