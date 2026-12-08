#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PEER_SCRIPT="$1"
DISCOVERY_URL="$2"
LOCAL_DATA="$3"
BOOTSTRAP_PORT="$4"
LOCAL_PORT="$(printf '%s' "$DISCOVERY_URL" | sed -E 's#^wss://localhost:([0-9]+)$#\1#')"
if ! [[ "$LOCAL_PORT" =~ ^[0-9]+$ ]]; then
  echo "Unexpected discovery URL: $DISCOVERY_URL" >&2
  exit 2
fi

SSH_ALIAS="$(printenv MYCELIUM_TEST_VPS_SSH_ALIAS || printf 'google')"
VPS_IP="$(printenv MYCELIUM_TEST_VPS_PUBLIC_IP || printf '35.208.190.107')"
ALLOWED_SOURCE_IP="$(printenv MYCELIUM_TEST_ALLOWED_SOURCE_IP || printf '82.209.182.48')"
UDP_PORT="$(printenv MYCELIUM_TEST_VPS_UDP_PORT || printf '43091')"
REMOTE_SIGNAL_PORT=43892
REMOTE_BOOTSTRAP_PORT=43893
REMOTE_BASE=/home/joakimfannick/mycelium-shared-networking-poc-vps/python-staging-20261202
REMOTE_PYTHON="$REMOTE_BASE/venv/bin/python"
REMOTE_RUN="$REMOTE_BASE/production-adapter-$(date +%s)-$$"
REMOTE_APP="$REMOTE_RUN/app"
REMOTE_DATA="$REMOTE_RUN/data"
REMOTE_CERT="$REMOTE_RUN/cert.pem"
REMOTE_PID="$REMOTE_RUN/peer.pid"
REMOTE_SCRIPT="$REMOTE_APP/experiments/python-webrtc-private-dial/python-peer-production.py"
RELAY="$(printenv MYCELIUM_LIBP2P_RELAY_MULTIADDR || true)"
RELAY_TUNNEL="$(printenv MYCELIUM_TEST_RELAY_TUNNEL || printf '0')"
RELAY_PORT="$(printf '%s' "$RELAY" | sed -nE 's#^.*/tcp/([0-9]+)/.*#\1#p')"
NAMESPACE="$(printenv MYCELIUM_NETWORK_NAMESPACE || printf 'mycelium:production-adapter-vps-test')"
CERT="$(printenv SSL_CERT_FILE || true)"

quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

if [ -z "$RELAY" ] || [ ! -f "$CERT" ]; then
  echo "Missing relay multiaddr or local TLS certificate" >&2
  exit 2
fi
if [ "$RELAY_TUNNEL" = "1" ] && ! [[ "$RELAY_PORT" =~ ^[0-9]+$ ]]; then
  echo "Isolated relay tunnel requires a TCP relay multiaddr" >&2
  exit 2
fi

PUBLIC_IP="$(curl -4 --max-time 8 -fsS https://api.ipify.org)"
if [ "$PUBLIC_IP" != "$ALLOWED_SOURCE_IP" ]; then
  echo "Mac public IP $PUBLIC_IP does not match staging allowlist $ALLOWED_SOURCE_IP; no firewall changes made" >&2
  exit 2
fi

REMOTE_PORT_CHECK=""
if [ "$RELAY_TUNNEL" = "1" ]; then
  REMOTE_PORT_CHECK=" && ! ss -H -ltn 'sport = :$RELAY_PORT' | grep -q ."
fi
ssh -T -o BatchMode=yes -o ConnectTimeout=8 "$SSH_ALIAS" \
  "test -x '$REMOTE_PYTHON' && ! ss -H -lun 'sport = :$UDP_PORT' | grep -q . && ! ss -H -ltn 'sport = :$REMOTE_SIGNAL_PORT' | grep -q . && ! ss -H -ltn 'sport = :$REMOTE_BOOTSTRAP_PORT' | grep -q .$REMOTE_PORT_CHECK"

ARCHIVE="$(mktemp -t mycelium-production-vps-XXXXXX.tar.gz)"
tar czf "$ARCHIVE" --exclude=__pycache__ -C "$ROOT" \
  mycelium-peer/bot experiments/python-webrtc-private-dial
ssh -T -o BatchMode=yes "$SSH_ALIAS" "mkdir -m 700 -p '$REMOTE_RUN'"
scp -o BatchMode=yes -o ConnectTimeout=8 "$ARCHIVE" "$SSH_ALIAS:$REMOTE_RUN/source.tar.gz"
scp -o BatchMode=yes -o ConnectTimeout=8 "$CERT" "$SSH_ALIAS:$REMOTE_CERT"
ssh -T -o BatchMode=yes "$SSH_ALIAS" \
  "mkdir -m 700 -p '$REMOTE_APP' '$REMOTE_DATA' && tar xzf '$REMOTE_RUN/source.tar.gz' -C '$REMOTE_APP' && rm -f '$REMOTE_RUN/source.tar.gz'"
rm -f "$ARCHIVE"

REMOTE_RELAY_CA_ENV=""
if [ "$RELAY_TUNNEL" = "1" ]; then
  REMOTE_RELAY_CA_ENV="MYCELIUM_LIBP2P_RELAY_CA_FILE=$(quote "$REMOTE_CERT")"
fi
REMOTE_COMMAND="cd $(quote "$REMOTE_APP") && echo \\$\\$ > $(quote "$REMOTE_PID") && exec env PYTHONPATH=$(quote "$REMOTE_APP/mycelium-peer") PYTHONUNBUFFERED=1 SSL_CERT_FILE=$(quote "$REMOTE_CERT") MYCELIUM_NETWORK_NAMESPACE=$(quote "$NAMESPACE") MYCELIUM_LIBP2P_RELAY_MULTIADDR=$(quote "$RELAY") MYCELIUM_TEST_RETRY_RELAY=$RELAY_TUNNEL $REMOTE_RELAY_CA_ENV MYCELIUM_PRIVATE_DIAL_LISTEN_HOST=0.0.0.0 MYCELIUM_PRIVATE_DIAL_LISTEN_PORT=$UDP_PORT MYCELIUM_PRIVATE_DIAL_ADVERTISE_IP=$(quote "$VPS_IP") MYCELIUM_LOG_LEVEL=INFO $(quote "$REMOTE_PYTHON") $(quote "$REMOTE_SCRIPT") $(quote "wss://localhost:$REMOTE_SIGNAL_PORT") $(quote "$REMOTE_DATA")"

SSH_PID=""
cleanup() {
  if [ -n "$SSH_PID" ] && kill -0 "$SSH_PID" 2>/dev/null; then
    kill -TERM "$SSH_PID" 2>/dev/null || true
    wait "$SSH_PID" 2>/dev/null || true
  fi
  ssh -T -o BatchMode=yes -o ConnectTimeout=8 "$SSH_ALIAS" \
    "if [ -f '$REMOTE_PID' ]; then pid=\$(cat '$REMOTE_PID'); if [ -r /proc/\$pid/cmdline ] && tr '\\0' ' ' < /proc/\$pid/cmdline | grep -Fq '$REMOTE_SCRIPT'; then kill -TERM \$pid 2>/dev/null || true; sleep 2; kill -KILL \$pid 2>/dev/null || true; fi; fi; rm -rf '$REMOTE_RUN'" \
    >/dev/null 2>&1 || true
  rm -f "$ARCHIVE"
}
trap cleanup EXIT INT TERM

FORWARD_ARGS=(
  -R "127.0.0.1:$REMOTE_SIGNAL_PORT:127.0.0.1:$LOCAL_PORT"
  -R "127.0.0.1:$REMOTE_BOOTSTRAP_PORT:127.0.0.1:$BOOTSTRAP_PORT"
)
if [ "$RELAY_TUNNEL" = "1" ]; then
  FORWARD_ARGS+=(-R "127.0.0.1:$RELAY_PORT:127.0.0.1:$RELAY_PORT")
fi
ssh -T -o BatchMode=yes -o ConnectTimeout=8 -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  "${FORWARD_ARGS[@]}" \
  "$SSH_ALIAS" "$REMOTE_COMMAND" <&0 &
SSH_PID=$!
STATUS=0
wait "$SSH_PID" || STATUS=$?
SSH_PID=""
exit "$STATUS"
