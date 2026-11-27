# Browser–Python WebRTC Direct interop POC

This is an isolated interoperability experiment. It does not import or modify
Mycelium application code, the external-signaling POC, or production services.
The browser and Python peer each enable only the standard libp2p WebRTC Direct
transport. There is no WebSocket signaling broker, HTTP SDP harness, TURN,
Circuit Relay, or application-data fallback.

## Pinned versions

- Browser: `libp2p` 3.5.1 and `@libp2p/webrtc` 7.0.2.
- Python: `libp2p[webrtc]` 0.8.2.
- Vite: 6.4.6. This is kept separate from the libp2p version pins.
- Python 3.11 is recommended. py-libp2p 0.8.2 requires Python 3.10 or newer.
- Node 22.12+ is recommended for the newest transitive package engine ranges.
  The local browser build and smoke test also passed on Node 18.20.8, though
  npm reported engine warnings for some transitive packages.

The Python 0.8.2 release includes a WebRTC Direct STUN-path loopback/stream
echo test. Current upstream py-libp2p interop tests additionally pin the same
JavaScript libp2p and WebRTC versions above and test both WebRTC Direct protocol
versions. Those upstream tests are useful compatibility evidence, but are not a
claim that this local browser-to-Python POC has been tested across the public
Internet.

## Install

Run from this directory. The Python virtual environment, npm dependencies,
identity key, and generated files remain inside this POC directory.

```sh
python3.11 -m venv .venv
.venv/bin/python -m pip install --upgrade pip==26.2.2
CFLAGS='-I/usr/local/include' LDFLAGS='-L/usr/local/lib' \
  .venv/bin/python -m pip install -r python/requirements.lock.txt
npm ci
```

`python/requirements.in` records the direct Python pin. The lock file records
the resolved Python dependency set used for the verified run. The GMP flags
above point to headers and libraries already present on the validation Mac; on
another host, use the paths for its existing GMP development files.

## Local same-machine smoke test

Start the Python peer in one terminal:

```sh
.venv/bin/python python/peer.py --listen-host 127.0.0.1 --port 0
```

The process prints `PEER_ID` and one or more `LISTEN_MULTIADDR` lines. Keep it
running. Start the UI in another terminal:

```sh
npm run dev
```

Open `http://localhost:4174`, start the browser peer, paste a complete Python
`LISTEN_MULTIADDR`, and select **Connect and exchange**. The browser validates
the authenticated remote Peer ID against the `/p2p/` component, negotiates
`/mycelium-interop-test/1.0.0`, and checks the echo payload and both Peer IDs.
For the loopback address, check **Allow private/loopback target for local
testing only** before starting the browser peer. js-libp2p blocks private
addresses by default; this opt-in only permits WebRTC Direct dials and should
remain unchecked for public-network tests. After the browser-initiated echo
passes, Python opens `/mycelium-interop-reverse/1.0.0` as a second stream on
the authenticated connection. The browser verifies the same remote Peer ID
and connection ID, returns a response, and reports both exchanges in the UI.

The Python identity is stored at `data/webrtc-direct-identity.key` with
owner-only permissions on Unix-like systems. Keep this file to preserve the
Python Peer ID across restarts. Do not share it. Deleting it intentionally
creates a new transport identity.

For a public deployment, pass `--data-dir` pointing outside the browser's
document root. The default `data/` directory is suitable for local testing but
should not be placed under a publicly served project directory.

If pip must compile `fastecdsa` from source, GMP development headers and library
files are required. The validation machine already had GMP installed; the POC
install used its existing `/usr/local/include` and `/usr/local/lib` paths and
did not install or change a system package. On another machine, provide the
appropriate GMP development package and set `CFLAGS`/`LDFLAGS` to its include
and library directories before installing. Do not install system dependencies
on a server without explicit authorization. `cbor2==5.6.5` is pinned to use a
prebuilt wheel rather than requiring a Rust build toolchain.

## Separate-network test (manual; requires authorized infrastructure)

No public ports, DNS, firewall, certificates, or services are configured by
this project. For a public test, an operator must provide a publicly reachable
Python host and separately authorize the required UDP ingress.

Run Python on that host using a fixed UDP port:

```sh
.venv/bin/python python/peer.py \
  --listen-host 0.0.0.0 \
  --port 41000 \
  --advertise-ip PUBLIC_IPV4
```

Omit `--advertise-ip` only if the host's public IPv4 address is already among
the listener's advertised interface addresses. If behind NAT, the selected
public UDP port must be mapped to the same local UDP port, and the supplied
public IPv4 address must be verified manually. The POC does not open ports or
configure NAT/firewalls.

The browser UI must be loaded from a secure context on the remote device.
Use a certificate trusted by that device and whose names cover the UI hostname:

```sh
VITE_HOST=0.0.0.0 \
VITE_ALLOWED_HOST=UI_HOSTNAME \
TLS_CERT_FILE=/absolute/path/to/fullchain.pem \
TLS_KEY_FILE=/absolute/path/to/private-key.pem \
npm run dev
```

For a production build, serve only the generated `dist/` directory with Vite
Preview instead of exposing the development server:

```sh
npm run build
VITE_HOST=0.0.0.0 \
VITE_PORT=4175 \
VITE_ALLOWED_HOST=UI_HOSTNAME \
TLS_CERT_FILE=/absolute/path/to/fullchain.pem \
TLS_KEY_FILE=/absolute/path/to/private-key.pem \
npm exec -- vite preview --host 0.0.0.0 --port 4175 --strictPort
```

The Vite configuration applies the allowed-host and TLS settings to both
development and preview servers. Keep certificate files outside the project.

Open `https://UI_HOSTNAME:4174` for development or
`https://UI_HOSTNAME:4175` for the production preview on the browser device,
then paste the Python peer's printed multiaddress. A self-signed certificate
must be trusted by the device/browser; plain HTTP on a LAN address is not a
suitable secure context. Do not put certificates or private keys in this
directory.

No remote-network result is claimed until a browser on a separate network
connects and the UI reports the matching Peer IDs, WebRTC Direct address,
and successful stream exchange. The POC has no fallback if direct connectivity
is blocked by NAT or firewall policy.

## Diagnostics and limits

- `DIAL_STARTED` / `ATTEMPT_FAILED` identify the failing stage and preserve the
  browser error stack.
- `CONNECTION_OPEN` reports the authenticated remote Peer ID, remote
  multiaddress, transport, connection-establishment time, ICE/DTLS states, and
  selected candidate-pair details where the browser exposes them.
- `WEBRTC_STATE` and `ICE_CANDIDATE_ERROR` log gathering, ICE, DTLS, and
  signaling-state changes. A failed dial is classified from the observed
  peer-connection state; if ICE and DTLS are connected but libp2p dialing fails,
  the reported stage is Noise authentication or connection upgrade.
- `STREAM_OPEN` confirms application-protocol negotiation.
- `APPLICATION_EXCHANGE_OK` confirms the request/response; Python logs the
  authenticated remote Peer ID, direct connection type, and transport
  addresses when exposed by py-libp2p.
- `REVERSE_STREAM_OPEN`, `REVERSE_REQUEST_SENT`,
  `REVERSE_RESPONSE_RECEIVED`, and `REVERSE_EXCHANGE_OK` report the Python-
  initiated stream lifecycle and validated browser response. The UI reports
  `pythonInitiatedStream` separately from the browser-initiated echo.
- `PYTHON_STREAM_OPEN`, `PYTHON_STREAM_RECEIVED`,
  `PYTHON_STREAM_RESPONSE_SENT`, and `PYTHON_STREAM_EXCHANGE_OK` report the
  browser handler's view of the reverse stream. It verifies both the remote
  Peer ID and that the stream arrived on the original connection.
- The browser is configured with exactly one transport, `webRTCDirect()`;
  Python registers exactly one `WebRTCDirectTransport`. The printed address
  must contain `/webrtc-direct/`, `/certhash/`, and `/p2p/`.
- The Python listener's experimental HTTP SDP harness is explicitly disabled.
  The listener binds locally by default to `127.0.0.1`; public binding requires
  explicit command-line arguments.
- In the local run, py-libp2p also attempted a nonfatal `/ipfs/id/1.0.0`
  protocol probe, which this minimal host does not register. The authenticated
  WebRTC Direct connection and echo stream still completed. py-libp2p 0.8.2
  returned an empty transport-address list for the inbound stream, so use its
  `ConnectionType.DIRECT` and the browser's `/webrtc-direct` remote address as
  transport evidence rather than treating that empty list as a fallback.
