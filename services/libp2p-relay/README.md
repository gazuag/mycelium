# Mycelium libp2p Circuit Relay v2 helper

This is a standalone WSS Circuit Relay v2 process for the parallel libp2p network. It is deliberately separate from the Mycelium discovery/signalling server and the Web Push sender.

The process registers only libp2p Identify and Circuit Relay v2. It has no Mycelium application protocol, object store, FIND handler, PubSub, DHT, or application data storage. The browser uses it to reserve a relay address and coordinate WebRTC setup. A future Mycelium peer-session adapter must still verify that the resulting peer connection is direct before opening any application stream; this relay does not itself enforce that client-side rule.

## Identity and limits

The Ed25519 relay private key is persisted at `RELAY_IDENTITY_KEY_PATH`. Its file is created atomically with mode 0600. The Peer ID therefore remains stable across restarts. A missing key is generated once; a malformed or non-Ed25519 key fails startup rather than silently rotating the relay identity.

The default resource policy intentionally matches the already-tested isolated POC: at most 25 reservations, 30-minute reservation TTL, 10-minute reservation duration, 1 MiB default data limit, and bounded hop-stream counts. `RELAY_MAX_RESERVATIONS` may override the reservation count with an integer from 1 to 10,000; it defaults to 25. `RELAY_RESERVATION_TTL_MS` may override the TTL with an integer from 1,000 to 86,400,000 milliseconds; it defaults to 1,800,000 (30 minutes). These settings support constrained deployments and isolated capacity tests. Do not increase limits merely to make a failing test pass or shorten the TTL in production without understanding its effect on peer reachability. These are conservative initial limits, not a substitute for monitoring and abuse response.

## Local development

Use Node.js 22 or later:

```sh
npm ci
cp .env.example .env
npm test
npm start
```

The example TLS paths are for the existing Strato host and are not expected to exist on a developer machine. For local tests, supply a local certificate and key and set `RELAY_BIND_HOST=127.0.0.1`, `RELAY_PUBLIC_HOST=localhost`, and a free port.

## Strato deployment target

The existing certificate for `discover.unfilter.ing` can be reused on a separate port without changing the discovery server. The current proposal is TCP 9443, which is not currently occupied. No DNS change is needed because the relay uses the same hostname and certificate.

Suggested environment:

```dotenv
RELAY_BIND_HOST=0.0.0.0
RELAY_PORT=9443
RELAY_PUBLIC_HOST=discover.unfilter.ing
RELAY_TLS_CERT=/etc/letsencrypt/live/discover.unfilter.ing/fullchain.pem
RELAY_TLS_KEY=/etc/letsencrypt/live/discover.unfilter.ing/privkey.pem
RELAY_IDENTITY_KEY_PATH=/home/ig/.local/share/mycelium-libp2p-relay/identity.key
```

Install this package in `/home/ig/mycelium-libp2p-relay` on the VPS and run `npm ci --omit=dev`. The supplied user unit is suitable for an initial isolated trial under the existing non-root `ig` account, which already belongs to `tls-cert` and can read the existing certificate. Enable it with `systemctl --user daemon-reload` and `systemctl --user enable --now mycelium-libp2p-relay`. User services do not survive reboot unless lingering is enabled (`sudo loginctl enable-linger ig`); the supplied system unit is the more strongly sandboxed permanent alternative and requires root installation. Do not modify the running discovery process, the Web Push sender, or either POC.

After starting the relay, verify the logged `RELAY_DIAL_MULTIADDR` from an external browser, confirm the TLS certificate, and test reservation/address publication and browser-to-browser direct connectivity. Do not configure the browser app until the relay Peer ID and external reachability are verified. The service reads the TLS certificate at startup, so certificate renewal must trigger a relay restart.

The relay should be monitored for reservation count, connection churn, bandwidth and memory use. Do not increase limits merely to make a failing test pass.
