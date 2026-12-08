# Mycelium P2P Social

A privacy-first peer-to-peer social app prototype.

## What this prototype does

- Generates a local cryptographic identity in the browser.
- Stores identity data locally in IndexedDB.
- Keeps bounded, expiring connection, FIND-forwarding, and validated object-supply observations in local IndexedDB. These observations are not shared or used for peer selection.
- Exports those local observations from **Settings → Diagnostics → Local observations** as JSON without modifying the stored records.
- Exports an identity backup file.
- Connects two peers via WebRTC using a minimal signalling server.
- Sends direct text messages over an RTCDataChannel.
- Publishes and fetches discovery posts via the Mycelium Protocol over WebSocket.
- Shows connection state: signalling, connecting, connected, disconnected.

## Markdown and external content

Posts, replies, and direct messages render paragraphs, bold, italic, underline,
blockquotes, explicit and pasted HTTP(S) links, and Markdown images. Raw HTML is
shown as text and is not executed. External links open only after the in-app
"You are now leaving Mycelium" interstitial, which displays the URL parser's
ASCII hostname (including punycode for internationalized domains) and the full
destination.

Markdown image URLs remain in the original text and image bytes are never added
to Mycelium objects or IndexedDB object storage. At publish/send time Mycelium
tries a CORS-governed HTTP HEAD request and stores only known/unknown byte-size
metadata. A blocked request or missing/invalid `Content-Length` leaves size
unknown. In **Settings → External images**, choose the maximum reported size
that may display automatically (decimal MB, where 1 MB is 1,000,000 bytes;
default 5 MB; 0 disables automatic display). Unknown or larger images require
an explicit load action. Image loads use a streamed client-side 10 MiB cap and
allow only supported raster formats; CORS, format, and network failures remain
placeholders with an error/retry action. Explicitly loaded images may be reused
from a 10 MiB, 32-entry in-memory cache; the cache is neither persistent nor
part of object storage. The cap bounds bytes read from the response stream,
though a browser may transiently provide an individual stream chunk larger
than the remaining allowance before the client can abort it.

## Project structure

- `src/crypto/identity.ts` — local keypair generation and fingerprint derivation.
- `src/storage/idb.ts` — IndexedDB storage for local identity.
- `src/p2p/local-observations.ts` — bounded local-only observations of direct connections, FIND forwarding, and validated object suppliers.
- `src/p2p/signalling.ts` — WebSocket signalling connection.
- `src/p2p/webrtc.ts` — WebRTC peer connection and data channel.
- `src/services/discovery.ts` — discovery publish/fetch over the signalling WebSocket.
- `src/services/web-push-encryption.ts` — browser-side RFC 8291 Web Push payload encryption.
- `src/services/web-push-sender.ts` — optional authenticated request to the Web Push sender.
- `public/service-worker.js` — registered PWA worker, including bounded untrusted Web Push staging.
- `src/markdown/external-content.ts` — safe URL handling, Markdown image-size metadata, and bounded raster image loading.
- `mycelium-server/` — self-contained Python WebSocket server for signalling and discovery.
- `mycelium-peer/` — self-contained Python WebRTC peer and portable deployment.
- `server_push.py` — separate TLS-only authenticated Web Push sender; it does not persist objects or subscriptions.

## Install dependencies

```bash
npm install
```

The root `requirements.txt` is for the optional Web Push sender. Install
signalling-server and peer dependencies separately from
[`mycelium-server/requirements.txt`](./mycelium-server/requirements.txt) and
[`mycelium-peer/requirements.txt`](./mycelium-peer/requirements.txt).

## Run locally

### Frontend

```bash
npm run setup-hooks
npm run dev
```

Run `npm run setup-hooks` once in each clone to enable the pre-commit check. It runs the production build and test suite before commits. Avoid bypassing it with `git commit --no-verify`.

Open the local URL printed by Vite.

### Server

```bash
cd mycelium-server
python3 -m pip install -r requirements.txt
TLS_CERT_PATH=/path/to/server.crt TLS_KEY_PATH=/path/to/server.key python3 server.py
```

The server listens for peer signalling and discovery on port `8443`. The deployed secure WebSocket endpoint is `wss://discover.unfilter.ing:8443`.
The server folder contains its own signalling validation and requirements; it
does not import bot code or depend on the peer installation.

### Standalone Python bootstrap peer

The optional cache/relay peer under [`mycelium-peer/`](./mycelium-peer/) uses
the existing WebRTC data-channel protocol and signalling endpoint. It has its
own persistent identity and SQLite store; it does not use a browser identity
or create social objects. See [`mycelium-peer/README.md`](./mycelium-peer/README.md)
for installation, VPS configuration, and tests.

### Experimental browser libp2p application transport

The browser libp2p runtime is opt-in and remains disabled by default. When
`VITE_LIBP2P_RUNTIME_ENABLED=true`, the app prefers libp2p for contacts with a
verified signed transport binding and falls back to the existing WebRTC path
if a libp2p session cannot be established. The existing Mycelium packet,
identity-authentication, object, FIND, and replication layers are reused.

Set `VITE_LIBP2P_RELAY_MULTIADDR` to a secure WSS Circuit Relay v2 multiaddr
when testing browser-to-browser discovery and connection setup. The relay is
not an application-data relay: Mycelium sessions are accepted only after the
connection upgrades to direct WebRTC with no relay limits. Set
`VITE_SIGNAL_SERVER_URL` to use an isolated discovery/signalling endpoint.

For a repeatable full-app test, install the discovery-server Python
dependencies and run:

```bash
python3 -m venv mycelium-server/.venv
mycelium-server/.venv/bin/python -m pip install -r mycelium-server/requirements.txt
(cd mycelium-peer && ./install.sh && ./.venv/bin/python -m pip install -r requirements-libp2p.txt)
nvm use
npm run test:libp2p-app
```

The mixed browser/Python test uses `mycelium-peer/.venv/bin/python` when it
exists. If using another peer environment, set `MYCELIUM_PEER_PYTHON`; for a
different discovery-server environment, set `MYCELIUM_SERVER_PYTHON`.

This launches two independent browser contexts running the actual Mycelium
app, a temporary local TLS discovery server, and a temporary local Circuit
Relay v2 helper. It verifies signed binding publication/discovery, direct
libp2p application sessions, signed post delivery, and FIND retrieval. It then
reloads one app, verifies that its Mycelium and transport identities persist,
and confirms that the other browser reconnects over libp2p without legacy
WebRTC fallback before another post is delivered. It does not contact
production discovery, the VPS, or the deployed relay. To open the two app
instances visibly instead of headlessly, run
`npm run test:libp2p-app -- --headed`; press Enter in the terminal to close the
browsers and stop the temporary services.

For the mixed browser/Python topology, run `npm run test:libp2p-mixed`. This
starts the actual Mycelium app plus two independent Python peers. The browser
connects directly to Python A, which connects directly to Python B. The test
verifies signed object replication from the browser through A to B, removes A's
copy, and retrieves the object through a multi-hop FIND. Use
`npm run test:libp2p-mixed -- --headed` to inspect the live app while the
isolated network runs. Press Enter to stop all temporary services. Python A/B
use signed discovery bindings for identity mapping; the test harness supplies
loopback dial addresses for their local direct connection. The test-only
loopback-permissive libp2p node factory and address rewrite are enabled only in
Vite development mode with the E2E test API flag and are never included in
production runtime selection.

Direct-only Node peer tests are also available. Run `npm run test:libp2p-vps-local` to exercise the actual browser app against an isolated Node WebRTC Direct peer on the same machine, without a relay or production services.

Run `npm run test:libp2p-vps` to run the same direct-only browser test against the isolated Google VPS on UDP 43091. Set `VPS_PUBLIC_IP` and `VPS_ALLOWED_SOURCE_IP`, and restrict temporary UDP ingress to the Mac public IPv4 /32. Add `--mobile` to expose a temporary production build and isolated WSS discovery endpoint through Cloudflare Quick Tunnels for phones on the same Wi-Fi.

## Testing with two browser windows or devices

1. Open the app in two browser windows or two devices.
2. Create a local identity in each instance.
3. Copy the displayed `Local ID` from one instance into the other's remote peer field.
4. Click `Connect`.
5. Wait until status changes to `Connected`.
6. Send a chat message.

## Multi-peer observation integration test

Run the four-peer Playwright test with:

```bash
npm run test:integration:observations
```

It launches a Vite development server with the test-only browser API enabled
and starts a separate local signalling server using a temporary SQLite
database and a temporary self-signed TLS certificate. It uses host-only ICE
candidates, so it does not depend on public signalling, discovery, or TURN
services. The test creates four independent browser contexts and fresh
identities, exercises live WebRTC, a replicated post retrieved from its cache
after its author disconnects, FIND forwarding, valid and tampered object
delivery, and the Settings observation export. Generated exports and
diagnostics are written to the ignored `test-results/topology-observations/`
directory; browser profiles and the temporary signalling database are removed
when the run ends.

To test against a separately started development server, set
`MYCELIUM_BASE_URL` to its URL and start it with
`VITE_E2E_TEST_API=true`. The hook is gated to Vite development builds and is
not enabled in production builds. Browser console errors and uncaught page
errors are captured in `peer-diagnostics.json`; each exported JSON is checked
against that browser's read-only IndexedDB records and export is verified not
to mutate them.

## Local peer usefulness estimates

The Stage B estimator reads the bounded Stage A observation stores and produces
a deterministic, local-only estimate with a confidence value. Stage C uses
credible estimates only to order recovery candidates: unseen or low-confidence
peers retain rotating exploration opportunities, and missing or failed
estimates preserve the existing order. Estimates cannot override availability,
retry backoff, active-attempt checks, or connection capacity. Explicit
connection records identify only peers this browser successfully connected
to; a FIND forwarding response is a responsive path observation, not evidence
that the incoming and child peers connect directly. Validated object supplies
can reveal overlap between suppliers, but only among objects observed by this
browser. Object evidence decays with a 30-day half-life, FIND response evidence
with a 14-day half-life, and contribution is capped per verified author. New or
unobserved peers start at a neutral estimate with zero confidence. These
observations cannot establish a peer's full inventory or its marginal reach
across the network. The score is a bounded heuristic, not a probability or a
claim of network-wide usefulness; confidence reflects the strongest decayed
evidence category to avoid summing correlated object and FIND evidence.

## Deploying the frontend to Cloudflare Pages

- Build the static site with `npm run build`.
- Deploy the generated `dist` folder as a static site.
- The app is a static PWA and does not need a server for the UI.
- The build generates `dist/_headers` with a report-only Content Security Policy by default. Set `VITE_CSP_ENFORCE=true` for a production build to enforce it. Check the browser DevTools Console for CSP violation reports before enabling enforcement; inspect the document response headers in the Network panel to confirm the policy was served.
- CSP cannot restrict WebRTC ICE/STUN traffic. The `connect-src` policy covers signalling and Metered HTTPS requests, not peer-connection ICE/STUN activity.
- Set `VITE_METERED_APP_DOMAIN` to the Metered app hostname when building. An optional `VITE_EXTRA_SIGNAL_ORIGIN` may add one additional `wss://` origin to `connect-src`.
- To enable the optional sender client, set `VITE_WEB_PUSH_PUBLIC_KEY` to the VAPID public key and `VITE_WEB_PUSH_SENDER_URL` to the HTTPS sender origin before building. The generated CSP adds only that exact sender origin. Leave the sender URL unset to keep the client sending path unavailable.

## Deploying the frontend to Cloudflare Workers

- `wrangler.toml` configures the existing Vite output in `dist` as static assets with SPA fallback and enables Workers Preview URLs. It intentionally declares no production route or custom domain; `unfilter.ing` remains dashboard-managed.
- Use `npm run build` as the Workers Build command, `npx wrangler deploy` as the production deploy command, and `npx wrangler preview` as the Preview command. The corresponding local scripts are `npm run deploy` and `npm run deploy:preview`.
- Wrangler 4.135.0 and later requires Node.js 22 or later; configure the Workers Build runtime and local deployment environment accordingly.
- Configure `main` as the production branch and enable Preview builds for other branches, including `dev`. Complete Cloudflare's one-time Worker Previews setup before relying on Preview builds for an existing Worker.
- Set `VITE_METERED_APP_DOMAIN` and `VITE_METERED_API_KEY` as Workers Build variables for both production and Preview builds. They are inputs to Vite and are embedded in the generated frontend bundle; Wrangler runtime variables do not replace them.
- Preview deployments are independently addressable through their Cloudflare `workers.dev` Preview URLs. This repository does not configure `dev.unfilter.ing`; if that hostname is desired, enable it for Preview traffic only in the Cloudflare dashboard, without enabling it for production.
- The `dev` branch uses a separate signalling/discovery database, namespace, and Circuit Relay v2 identity. Configure the branch's Preview build variables as described in [docs/dev-environment.md](docs/dev-environment.md); do not reuse the production endpoint or namespace.
- The dev backend uses separate TCP ports on the existing discovery host, so no additional Cloudflare port or DNS configuration is required.

## Server configuration

- The frontend defaults to `wss://discover.unfilter.ing:8443` for signalling and discovery.
- Set `VITE_SIGNAL_SERVER_URL` in the local Vite environment to override the signalling/discovery WebSocket. Vite injects this value into `globalThis.VITE_SIGNAL_SERVER_URL`; if unset, the frontend uses `wss://discover.unfilter.ing:8443`. Use a separate local discovery database and endpoint for isolated network testing.
- The generated CSP `connect-src` follows `VITE_SIGNAL_SERVER_URL` (or the production default) and adds the configured Circuit Relay origin. This avoids granting a dev build access to the production signalling endpoint when the Preview variable is set.
- `VITE_LIBP2P_RUNTIME_ENABLED` defaults to `false`. Keep it disabled unless deliberately testing the experimental transport. `VITE_LIBP2P_NETWORK_NAMESPACE` defaults to `mycelium:mainnet`; use a distinct value for isolated test networks so their signed bindings cannot mix with production discovery.
- `VITE_LIBP2P_RELAY_MULTIADDR` is an optional secure WSS Circuit Relay v2 multiaddr used for browser connection setup. The app validates it and still rejects application sessions that are not direct WebRTC connections.

### Optional Web Push sender

The sender is a separate process and TLS listener; it does not change the WebSocket signaling/discovery listener. Run it with `python3 server_push.py` only after setting the `WEB_PUSH_*` variables shown in `.env.example`. It requires:

- `WEB_PUSH_TLS_CERT_PATH` and `WEB_PUSH_TLS_KEY_PATH` for its HTTPS listener. The repository does not define the VPS certificate or deployment topology; configure these paths and expose the listener only in the deployment environment. The sender refuses to start without TLS.
- `WEB_PUSH_VAPID_PRIVATE_KEY` (URL-safe base64 P-256 private scalar), `WEB_PUSH_VAPID_PUBLIC_KEY` (matching URL-safe base64 uncompressed P-256 public point), and `WEB_PUSH_VAPID_SUBJECT` (`mailto:` or HTTPS contact URI). Keep the private key exclusively in server-side secret configuration. The public key must match build-time `VITE_WEB_PUSH_PUBLIC_KEY`.
- `WEB_PUSH_ALLOWED_ORIGINS`, a comma-separated exact list of push-service HTTPS origins, and `WEB_PUSH_CORS_ORIGINS`, a comma-separated exact list of application HTTPS origins. Both are required and fail closed when empty. Do not use wildcard values.
- `WEB_PUSH_BIND_HOST` and `WEB_PUSH_PORT` for the listener. The defaults are loopback and port 8444; bind/expose them according to the actual TLS deployment, not by assuming the signaling server’s certificate, address, or port.

The sender accepts one short-lived, identity-signed encrypted request at `POST /v1/push`. Its canonical request format is `mycelium-web-push-request-v1` and signs the method, path, public key, fingerprint, exact destination endpoint, timestamp, nonce, TTL, content headers, and SHA-256 hash of the exact encrypted body. Replay protection is in-memory, bounded, per process, and resets on restart. Requests are rate- and size-limited; DNS answers are checked and pinned for the connection, redirects are disabled, and upstream TLS verification remains enabled. The server sees the destination endpoint, request timing/size, source IP, and sender public identity, but not plaintext. It stores no subscription, message, ciphertext, or queue.

Identity signatures show possession of a Mycelium key; identities are permissionless and do not establish a unique person or recipient consent. Rate limits therefore cannot fully prevent Sybil abuse. Push acceptance is best-effort and is not proof that a recipient received, authenticated, stored, or processed a Mycelium object. The sender does not retry.

Incoming push payloads are currently accepted only in the versioned JSON forms `{ "version": 1, "type": "object", "object": <signed Mycelium object> }` and `{ "version": 1, "type": "reference", "object_id": "<64 lowercase hex characters>" }`. The service worker places at most 32 envelopes (each no larger than 3,900 UTF-8 bytes) in a dedicated Cache API staging cache, expiring entries after seven days; this staging is untrusted and is not the authoritative object store. When the app is open, inline objects are passed through the existing object receive and signature-verification path. References are looked up through existing FIND requests to currently connected peers and remain staged if unresolved.

The app can display fixed, privacy-conscious notifications for newly accepted direct messages addressed to the local identity, replies to locally authored posts, and posts by followed authors. Classification happens only after existing object verification and acceptance; duplicates, self-authored objects, tombstoned objects, and unrelated object types do not notify. The three local-only category preferences default to enabled, but changing them never enables Web Push or requests notification permission. Disabling a category affects notifications only; object verification, storage, and P2P synchronization continue normally. A notification is displayed only when browser permission is already granted. Notification text never includes message or post contents.

An incoming valid push also asks any open app client to attempt the existing bounded, coalesced object-outbox flush. The service worker does not duplicate signing, authorization, or P2P transport code. With no app client open, it cannot access the identity-backed outbox or classify an object, so neither outbound flushing nor event-specific notification is guaranteed. In particular, iOS/iPadOS Home Screen apps require a visible notification for each push and silent processing is unreliable; Mycelium will not violate a disabled category preference or notify based on an unverified payload to satisfy that platform requirement. Pushes may consequently be delayed or dropped on iOS when the app cannot safely display a category notification. Web Push remains opportunistic and does not guarantee delivery or background retrieval.

## What travels through the signalling server

The current cross-implementation networking contract, including signalling,
negotiation election, MYP packet envelopes, and compatibility requirements,
is documented in [`docs/network-protocol.md`](docs/network-protocol.md).

- `register` messages announce your peer ID.
- `encrypted-signal` envelopes carrying encrypted browser SDP and ICE messages.
- Legacy plaintext `offer` / `answer` / `ice-candidate` messages from the Python bot; browser clients reject these and never fall back to plaintext.
- `DISCOVERY_PUBLISH` packets to store public posts, recommendations, and signed identity profiles. Identity profiles are published independently when the local profile is created or updated.
- `DISCOVERY_GET` packets to fetch public posts; the server replies with a `DISCOVERY_RESULT` packet.
- `PEER_POOL_GET` / `PEER_POOL_RESULT` packets to fetch possible peers.
- `POPULAR_PEERS_GET` / `POPULAR_PEERS_RESULT` packets to fetch popular reply targets, optionally including their latest signed identity profiles.

## What travels directly between peers

- Mycelium application packets use the existing object and packet handlers, carried either by the legacy WebRTC `RTCDataChannel` or by the opt-in libp2p WebRTC stream.
- A Circuit Relay v2 helper may assist browser connection setup, but application sessions require a direct, unlimited WebRTC connection. The relay does not carry Mycelium application payloads.
- After a peer connection is established, application content is not sent through the signalling server.

## Notes

- Mycelium P-256 private keys remain on the device and are never sent to the server. The optional libp2p path uses a separate Ed25519 transport identity, authorized by a signed binding under the existing P-256 identity. Browser/Python libp2p sessions are supported by the optional adapters; the legacy WebRTC signalling path retains its existing compatibility limitations.

# Mycelium Protocol (MYP) v1 Draft

## Purpose

The Mycelium Protocol (MYP) is the peer-to-peer protocol used by Mycelium, a decentralized social network.
The protocol is designed around the following principles:
* No central authority.
* No central user database.
* Identities are cryptographic keypairs.
* Peers communicate directly whenever possible.
* Servers are only used for signalling and optional discovery.
* Every object is cryptographically signed.
* All private communication is end-to-end encrypted.
* The protocol should be versioned and extensible.

## General Principles

Everything exchanged between peers is a packet.
Packets transport one or more objects.
Examples:
* Profile
* Post
* Message
* Like
* Relay Envelope
Objects have their own structure.
Packets only transport them.


## Protocol Version

Protocol: mycelium
Version: 1
Future protocol versions must remain backward compatible whenever practical.



# Packet Format

Every packet follows the same outer 


~~~
structure.
{
  "protocol": "mycelium",
  "version": 1,
  "id": "<UUID>",
  "type": "<PACKET_TYPE>",
  "timestamp": "<UTC ISO8601>",
  "sender": "<Sender Node ID>",
  "recipient": "<Recipient Node ID|null>",
  "payload": {},
  "signature": "<Digital Signature>"
}
~~~

### Fields

| Field | Explanation |
| --- | --- |
| protocol | Always: mycelium |
| version | Current protocol version |
| id | Globally unique packet identifier.
Used for: deduplication, acknowledgements, relay, debugging |
| type | Packet type. |
| timestamp | Creation time. |
| sender | Node ID of sender. |
| recipient |  Target node. May be null for broadcasts or discovery. |
| payload | Packet-specific data. |
| signature | Digital signature covering the canonical representation of the packet. |

⸻

## Identity

Each node owns:

* private key
* public key


The private key never leaves the device.
The public key identifies the node.
Every identity also has a shorter Node ID.

Example:
myc:89A7D2317B5C

The Node ID is derived from the public key.
It is only a convenience identifier.
The full public key remains authoritative.

⸻

## Session Layer

These packets only exist during an active peer connection.

~~~
HELLO
~~~

Sent immediately after connection.

Payload:

- Node ID
- Nickname
- Software version
- Protocol version
- Capabilities
  
Purpose:

* verify compatibility
* exchange basic information

⸻

~~~
PING
~~~

Sent periodically.

Purpose:

* keep NAT mappings alive
* detect disconnects
* measure latency

⸻

~~~
PONG
~~~

Reply to PING.

⸻

~~~
GOODBYE
~~~

Optional clean disconnect.

⸻

## Capability Negotiation

HELLO contains:
capabilities = [
    "profiles",
    "posts",
    "messages",
    "relay-v1"
]
Peers should only use functionality supported by both sides.

⸻

## Profile Packets

~~~
PROFILE_REQUEST
~~~

Request profile information.

⸻

~~~
PROFILE_RESPONSE
~~~

Returns a signed Profile object.

⸻

~~~
PROFILE_UPDATE
~~~

Sent whenever the local profile changes while connected.

⸻

## Post Packets

~~~
POST_REQUEST
~~~

Request posts newer than a given timestamp.

Payload:
- since
- limit

or:

- [id-keys]

One or more ID keys of specific posts requested if the peer has them. These could be their own posts or any posts that they have stored.

⸻

~~~
POST_BATCH
~~~

Returns multiple posts.

Payload:
- posts[]
- recommendations[]

⸻

~~~
POST
~~~

Single new post.

⸻

## Encrypted direct messages

Direct messages are signed `mycelium.dm` objects stored and replicated through
the object transport. Their encrypted payload is opened only by the intended
recipient (or the author on the authoring device). Delivery status comes from
the local outbox and replication state; there is no separate plaintext chat
packet or receipt packet.

⸻

## Discovery

These packets are exchanged only between client and discovery server.
They are never used peer-to-peer.

~~~
DISCOVERY_PUBLISH
~~~

Submit a signed public post, recommendation, or identity profile. Identity profiles are retained separately as profile metadata and are not returned as discovery feed objects.

⸻

~~~
DISCOVERY_GET
~~~

Request discovery posts.

Parameters may include:
* limit
* optional tags

⸻

~~~
DISCOVERY_RESULT
~~~

Returns a collection of signed posts.

`POPULAR_PEERS_RESULT` keeps each peer's `peer_id` and `activity_score`, and may include its latest signed `identity_profile`. Clients validate the profile and peer-ID binding before storing or displaying its name.

⸻

## Relay (Version 2)
Relay functionality should be implemented after Version 1.

Proposed packets:

~~~
RELAY_OFFER
~~~

A relay node informs the recipient that it possesses an encrypted message.

~~~
RELAY_REQUEST
~~~

Recipient requests delivery.

~~~
RELAY_ALREADY_HAVE
~~~

Recipient already received it.
Relay node deletes its copy.

~~~
RELAY_DELIVER
~~~

Transfers encrypted message.
Every relayed message contains:

* destination Node ID
* TTL
* message ID

The relay cannot decrypt the message contents.
Only the intended recipient can.

⸻

## Presence

Future packet.
~~~
STATUS
~~~

Possible values:
* online
* away
* busy

Offline is implied by loss of connection.

⸻

## Objects

Objects are transported inside packets.

⸻

## Profile

- publicKey
- nodeId
- nickname
- bio
- updated
- signature

  
Signed by owner.

⸻

## Post

- id
- author
- timestamp
- content
- tags[]
- optional advisory `image_sizes[]` entries (`url` plus a known byte count or
  an explicit unknown state)
- signature
  
Posts are immutable.
Edits create new posts.

⸻

## Direct Message Object

A direct message is a signed object with an author, recipient, creation time,
and encrypted payload. The payload contains ciphertext and a nonce; the
plaintext is never stored in the object database. Markdown text and its
lightweight image-size metadata travel together only inside that encrypted
plaintext.

⸻

## Packet Signing

Every packet should be digitally signed.
The signature should cover the canonical serialized packet.
Do not sign arbitrary JSON formatting.
Use deterministic serialization.

⸻

## Encryption

Public objects:
* profiles
* posts
are signed only.

Private objects:
* direct messages
are encrypted for the recipient before transmission.
Relays must never be able to decrypt forwarded messages.

⸻

## Synchronization

Synchronization should avoid repeatedly transferring identical data.
Rather than blindly requesting all posts, peers should eventually exchange synchronization information.

Future versions may use:
* timestamps
* object counts
* hashes
* state vectors
  
to determine what each side is missing.
This should be designed so synchronization remains efficient as networks grow.

⸻

## Error Handling

Future packet types:
~~~
ERROR
~~~

Contains:
-code
-message
-relatedPacketId

Possible errors:
* unsupported protocol version
* malformed packet
* invalid signature
* unauthorized request
* unknown packet type

⸻

## Design Goals
The protocol should:
* remain human-readable during development
* be easy to debug
* remain extensible
* avoid unnecessary server involvement
* support offline operation where practical
* support future relay networking
* preserve user privacy
* minimize bandwidth
* support long-term compatibility
The protocol should never depend on a centralized account system or centralized social graph.
The cryptographic identity is the user’s identity.
