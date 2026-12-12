# Isolated development environment

The Cloudflare Preview deployment for the `dev` branch must use a separate
signalling/discovery database, transport-binding namespace, and Circuit Relay
v2 identity. It must not publish or retrieve bindings from the production
network.

## Current libp2p alpha Preview

On 2026-12-12, the Cloudflare Preview build for `dev` was switched to the
existing isolated IPv4 libp2p alpha network:

- Namespace: `mycelium:libp2p-mainnet`.
- Signalling and discovery: `wss://discover.unfilter.ing:8446`.
- Signed HTTPS bootstrap source: `https://discover.unfilter.ing:8447/bootstrap.json`.
- Circuit Relay v2 helper: TCP 9445, with the dev relay identity below.
- Dedicated always-on Python bootstrap peer: UDP 43092.
- Browser peer introductions are enabled for this alpha network.

The dev services at TCP 8444 and namespace `mycelium:dev` remain isolated and
available for earlier development experiments; the Cloudflare Preview no
longer targets them. The 8446 discovery service and 8447 signed source serve
the alpha namespace and are separate from production.

### Start with remote discovery disabled

Open `https://dev.unfilter.ing/?discovery=false` to start the page in peer-only
mode before any discovery signalling connection is opened. This overrides a
saved server-assisted setting for that page load and blocks the signalling
WebSocket on port 8446. The app still fetches the explicitly configured signed
HTTPS bootstrap source on port 8447; that separate source supplies the first
peer's signed dial address without using discovery signalling. This URL does
not erase or replace the browser's identity; use a fresh browser profile for a
new identity, or create one from Settings while this mode is active. Remove
the query parameter to restore full server-assisted startup on a later load.
A manually selected server-assisted mode can reconnect signalling for the
current page.

## Backend services

The isolated services run on the existing `discover.unfilter.ing` host, but
use independent processes and ports:

| Service | Production | Development |
| --- | --- | --- |
| Signalling + discovery | TCP 8443 | TCP 8444 |
| Circuit Relay v2 | TCP 9443 | TCP 9445 |
| Transport-binding namespace | `mycelium:mainnet` | `mycelium:dev` |
| Discovery database | `/home/ig/mycelium-server/discovery.db` | `/home/ig/mycelium-server-dev/discovery.db` |
| Relay identity | production relay key | `/home/ig/.local/share/mycelium-libp2p-relay-dev/identity.key` |

The dev services are managed by the user systemd units
`mycelium-discovery-dev.service` and `mycelium-libp2p-relay-dev.service`.
They use the existing TLS certificate for `discover.unfilter.ing`; neither
service shares the production database or relay identity. The relay is a
Circuit Relay v2 helper only and does not store Mycelium application data.
No DNS record, Cloudflare route, or Cloudflare port setting is needed: the
frontend connects directly to the existing host on the separate dev ports.

Dev relay Peer ID:

`12D3KooWS1eC5KpfGUx4tuQoJ4hhmh58L2B9wZCgqi6bRC2HmnEP`

## Cloudflare Workers Preview build variables

Set these for **Preview builds only** (the `dev` branch). Keep the Production
build variables and `main` branch configuration unchanged.

```dotenv
VITE_SIGNAL_SERVER_URL=wss://discover.unfilter.ing:8446
VITE_EXTRA_SIGNAL_ORIGIN=
VITE_LIBP2P_RUNTIME_ENABLED=true
VITE_LIBP2P_NETWORK_NAMESPACE=mycelium:libp2p-mainnet
VITE_LIBP2P_RELAY_MULTIADDR=/dns4/discover.unfilter.ing/tcp/9445/tls/ws/p2p/12D3KooWS1eC5KpfGUx4tuQoJ4hhmh58L2B9wZCgqi6bRC2HmnEP
VITE_BOOTSTRAP_ENDPOINTS=https://discover.unfilter.ing:8447/bootstrap.json
VITE_BOOTSTRAP_PEER_INTRODUCTIONS_ENABLED=true
```

Keep `VITE_METERED_APP_DOMAIN` and `VITE_METERED_API_KEY` available to both
build environments as already configured. Do not set a production
`VITE_EXTRA_SIGNAL_ORIGIN` in Preview. Leave the web-push sender unset in
Preview unless a separate dev push service is provisioned.

The Vite build generates `connect-src` from `VITE_SIGNAL_SERVER_URL` rather
than always allowing the production signalling endpoint. The configured
Circuit Relay address adds its own WSS origin. This keeps the dev build's
network policy aligned with its isolated backend.

## Operational notes

- Do not use `deploy.sh`; it merges `dev` into `main` and pushes `main`.
- Push development commits only to `origin dev` after tests and review.
- Do not copy production discovery data or relay identity into the dev
  directories.
- The user systemd units are enabled. The host currently has `Linger=no`;
  run `sudo loginctl enable-linger ig` once if these user services must start
  automatically after a reboot without an interactive login. This also makes
  other enabled user services for `ig` persistent.
- The backend currently shares the physical VPS and TLS certificate with
  production, but not its ports, service processes, discovery database,
  transport-binding namespace, or relay identity.
