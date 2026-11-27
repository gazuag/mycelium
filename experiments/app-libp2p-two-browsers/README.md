# Full Mycelium app: two-browser libp2p smoke test

Run from the repository root with Node.js 22+:

```sh
node experiments/app-libp2p-two-browsers/run.mjs
```

The runner launches two isolated browser contexts loading the actual Mycelium Vite application, an isolated local TLS discovery/signalling server with a temporary SQLite database, and a separate local WSS Circuit Relay v2 process. It enables `VITE_LIBP2P_RUNTIME_ENABLED` and the existing development E2E API only for that temporary Vite process. All test services, identities, databases, TLS material, and browser storage are temporary and removed on exit.

The test waits for both app instances to publish signed transport bindings, discovers each other through the isolated peer list, establishes direct browser-to-browser libp2p application sessions using the relay only for connection setup, sends a signed post through the normal application object transport, and retrieves it through the normal FIND client. It then reloads one browser page, verifies that its Mycelium identity and libp2p transport Peer ID persist, observes the other browser's session close and reconnect, and sends another signed post over the recovered session. The reconnect must use libp2p without falling back to legacy WebRTC.

Use `npm run test:libp2p-app -- --headed` to inspect the two live application windows. Press Enter in the terminal to stop the isolated services.

The default run performs one browser reload. To verify startup while discovery is unavailable, use `--discovery-start-delay-ms=10000`; both browsers must first observe failed signalling attempts, then connect and establish libp2p sessions after the isolated discovery service starts. For a longer alternating-peer reconnect test, use `npm run test:libp2p-app -- --reload-cycles=6` (1–20 cycles supported). Each cycle reloads one browser, verifies that its Mycelium identity and transport Peer ID persist, waits for both peers to reconnect without legacy fallback, and sends/finds another signed post over the recovered session. To pace a long run below the discovery server's real 10-publications-per-IP-per-minute limit, add `--reload-delay-ms=7000`; the delay defaults to zero. For a continuous-session soak without reloads, use `--soak-duration-ms=120000 --soak-interval-ms=10000`; it repeatedly checks both live sessions and sends/finds signed posts for the requested duration. To test helper outages after connection setup and reload recovery, use one of `--discovery-outage-duration-ms=60000`, `--relay-outage-duration-ms=60000`, or `--helper-outage-duration-ms=60000`, together with `--soak-interval-ms=5000`. These respectively stop only discovery, only the circuit relay, or both helpers while keeping both browser pages alive. The runner alternates signed post delivery in both directions and requires FIND to succeed without legacy fallback. Discovery-only and combined-helper runs then restart the stopped service(s), wait for signalling and signed-binding refresh to recover, and verify another post/FIND round trip over the existing peer sessions. Only one outage mode may be selected per run.

The relay is not allowed to carry Mycelium application streams: the session adapter accepts only direct WebRTC connections. The runner does not use production discovery, the Strato VPS, or the deployed relay.
