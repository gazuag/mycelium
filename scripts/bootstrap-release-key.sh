#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'EOF'
Generate an encrypted P-256 bootstrap release-signing key.

Usage:
  scripts/bootstrap-release-key.sh [new-output-directory]

The private key is encrypted PKCS#8 PEM. OpenSSL prompts for its passphrase.
The directory must not already exist. Never put the private key in the app,
repository, web server, Cloudflare Pages, or CI.
EOF
  exit 0
fi

if ! command -v openssl >/dev/null 2>&1; then
  echo "Error: OpenSSL is required." >&2
  exit 1
fi

OPENSSL_VERSION="$(openssl version | awk '{print $2}')"
OPENSSL_MAJOR="${OPENSSL_VERSION%%.*}"
if [[ ! "$OPENSSL_MAJOR" =~ ^[0-9]+$ ]] || (( OPENSSL_MAJOR < 3 )); then
  echo "Error: OpenSSL 3.0 or later is required (found $OPENSSL_VERSION)." >&2
  exit 1
fi

OUTPUT_DIR="${1:-$HOME/.mycelium-bootstrap-release}"
if [[ -e "$OUTPUT_DIR" ]]; then
  echo "Error: refusing to overwrite existing path: $OUTPUT_DIR" >&2
  exit 1
fi

umask 077
mkdir -m 700 -p "$OUTPUT_DIR"
PRIVATE_KEY="$OUTPUT_DIR/release-private-key.pem"
PUBLIC_DER="$OUTPUT_DIR/release-public-key.spki.der"
PUBLIC_BASE64="$OUTPUT_DIR/release-public-key.spki.base64"
FINGERPRINT="$OUTPUT_DIR/release-public-key.sha256"

cleanup() {
  if [[ -f "$PRIVATE_KEY" && ! -s "$PUBLIC_DER" ]]; then
    rm -f "$PRIVATE_KEY"
  fi
}
trap cleanup EXIT

echo "Generating an encrypted P-256 release-signing key."
echo "Choose a strong, unique passphrase. OpenSSL will ask you to confirm it."
openssl genpkey \
  -algorithm EC \
  -pkeyopt ec_paramgen_curve:P-256 \
  -aes-256-cbc \
  -out "$PRIVATE_KEY"

openssl pkey -in "$PRIVATE_KEY" -pubout -outform DER -out "$PUBLIC_DER"
openssl pkey -pubin -inform DER -in "$PUBLIC_DER" -pubcheck -noout >/dev/null
base64 < "$PUBLIC_DER" | tr -d '\n' > "$PUBLIC_BASE64"
printf '\n' >> "$PUBLIC_BASE64"
openssl dgst -sha256 "$PUBLIC_DER" | awk '{print $2}' > "$FINGERPRINT"

chmod 600 "$PRIVATE_KEY"
chmod 644 "$PUBLIC_DER" "$PUBLIC_BASE64" "$FINGERPRINT"
chmod 700 "$OUTPUT_DIR"

echo
echo "Release key material created:"
echo " Private key: $PRIVATE_KEY"
echo " Public SPKI: $PUBLIC_DER"
echo " Base64 SPKI: $PUBLIC_BASE64"
echo " SHA-256: $FINGERPRINT"
echo "Private key permissions: 600"
echo "Directory permissions: 700"
echo "Keep the encrypted private key and passphrase secure. Only public material is distributed."
