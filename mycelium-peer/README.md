# Mycelium Peer

This is a portable distribution of the Mycelium Python WebRTC peer. It uses
the existing Mycelium signalling service, validates and relays peer objects,
and stores its identity and cache in SQLite under `data/` by default.

## Install and start

Copy the complete `mycelium-peer/` directory to a Unix/Linux-compatible
computer. The scripts locate the installation from their own path, so they
work from any current directory. Run:

```sh
./install.sh
./start.sh
```

The installer creates a local `.venv`, installs `requirements.txt`, verifies
aiortc and its PyAV dependency, and creates `data/` and `runtime/`. It does not
leave the peer running. If a copied `.venv` cannot run on the target computer,
the installer recreates it there.

The requirements file is self-contained so a copied distribution does not
depend on files outside `mycelium-peer/`. This directory is the canonical
location for the Python peer implementation; it has no source or runtime
dependency on `mycelium-server/`.

## Configuration

Edit `config.env` before starting. It defaults to hoarder mode, display name
`Hyphae`, bio `I'm an automatic cache node.`, a 4096 MiB object cache, 16
peers, and a `data/` directory inside this distribution. The display name and
bio are published in a signed `mycelium.identity` object. Relative data paths
are resolved from this directory; absolute data paths and `~/...` are also
accepted. Do not put machine-specific paths in the distributed config file.

The settings map to the bot's existing `MYCELIUM_*` environment variables.
Optional entries can set the signalling URL, identity file, log level,
automatic follow-back, or ICE-server JSON; see the commented examples. Config
lines are read as literal assignments, not sourced as shell code. Use whole-
line comments, and quote values containing spaces if desired. Changes apply on
the next start. The signing key and its persistent P-256 encryption-key
sidecar are stored in `data/` with owner-only permissions; keep both when
backing up or moving the peer identity. If the optional libp2p transport is
enabled, also preserve `data/libp2p/` to retain its separate Ed25519 transport
identity and stable Peer ID.

## Experimental libp2p transport (optional)

The existing aiortc/WebRTC transport remains the default. An experimental
py-libp2p WebRTC Direct adapter can be enabled alongside it; it uses the same
P-256 Mycelium identity for signed packets and a separate persistent Ed25519
transport identity. Application packets are length-prefixed and delivered to
the existing Python packet handlers. Failed or unavailable libp2p connections
retain the existing aiortc signalling fallback. The experimental adapter is
disabled unless explicitly enabled.

Install its isolated optional dependencies into this distribution's virtual
environment:

```sh
.venv/bin/python -m pip install -r requirements-libp2p.txt
```

Then add these settings to `config.env` (or export the equivalent environment
variables) to enable a publicly reachable listener:

```sh
MYCELIUM_LIBP2P_ENABLED=true
MYCELIUM_LIBP2P_LISTEN_HOST=0.0.0.0
MYCELIUM_LIBP2P_PORT=41000
MYCELIUM_LIBP2P_ADVERTISE_IP=YOUR_PUBLIC_IPV4
```

Replace `YOUR_PUBLIC_IPV4` with the machine's actual public IPv4 address and
forward/allow the chosen UDP port through its firewall and NAT. The peer does
not change firewall or router settings. The port must be fixed when an
advertised address is configured. Without a public address, the listener
defaults to loopback with an OS-assigned port and will not publish a dialable
address; aiortc remains available.

The binding is signed by the existing Mycelium P-256 identity, published in
the `mycelium:mainnet` discovery namespace, and leased for 24 hours. The live
discovery service must support the additive transport-binding messages before
this can connect through discovery; that server change is a separate controlled
deployment and is not performed by installing or enabling this option. Keep
this feature disabled until the discovery service is updated and the
browser/Python interoperability tests have passed.

## Manage the peer

```sh
./start.sh
./stop.sh
./restart.sh
if [ -f runtime/peer.pid ]; then ps -p "$(cat runtime/peer.pid)" -o pid=,command=; else echo 'Peer is not running'; fi
tail -f runtime/peer.log
```

`runtime/peer.pid` records the running process, and `runtime/peer.log` receives
stdout and stderr. Check status with the `ps` command above; `./stop.sh` removes
a stale PID file without signaling a process when the recorded PID is no longer
running. To clear a large log while the peer is running, use
`> runtime/peer.log`; for a retained copy, stop the peer, rename the log, and
start it again.

To update or reinstall dependencies, run `./install.sh` again. To remove the
installation completely, stop it with `./stop.sh`, then delete the entire
`mycelium-peer/` directory. Back up `data/` first if the peer's signing or
encryption identity or cached objects must be retained.

## Requirements

- Unix/Linux-compatible shell utilities: `sh`, `ps`, `kill`, `nohup`, `sed`,
  and standard file utilities.
- CPython 3.10 or newer, with `venv` support.
- Outbound network access to install packages from PyPI and to reach the
  configured Mycelium signalling service.

aiortc installs its declared WebRTC dependencies, including PyAV (`av`). On
platforms with compatible prebuilt wheels, no separate FFmpeg installation is
needed. If pip reports that no compatible wheel exists, its error identifies
the missing platform support; a source build may require platform-specific
compiler and FFmpeg development libraries. The default aiortc peer does not open a listening port; network restrictions
or restrictive NAT may require operator-provided TURN configuration. The
optional experimental libp2p mode is the exception and requires explicit UDP
listener configuration as described above.