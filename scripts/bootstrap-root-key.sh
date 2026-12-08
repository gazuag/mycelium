#!/bin/bash
set -euo pipefail

# Generate an encrypted P-256 bootstrap root key outside the application tree.
# OpenSSL requests the passphrase interactively; it is never accepted through
# an argument, environment variable, or file.

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'USAGE'
Usage: scripts/bootstrap-root-key.sh [output-directory]

Creates an encrypted P-256 root private key and public SPKI files.
The output directory must not already exist. Default:
  $HOME/.mycelium-bootstrap-root

OpenSSL prompts interactively for a strong passphrase.
USAGE
  exit 0
fi

if [[ "$#" -gt 1 ]]; then
  echo "Error: expected zero or one output-directory argument." >&2
  exit 2
fi
if ! command -v openssl >/dev/null 2>&1; then
  echo "Error: OpenSSL is required." >&2
  exit 1
fi

OPENSSL_VERSION="$(openssl version)"
if [[ ! "$OPENSSL_VERSION" =~ OpenSSL\ ([3-9]|[1-9][0-9])\. ]]; then
  echo "Error: OpenSSL 3.0 or later is required; found: $OPENSSL_VERSION" >&2
  exit 1
fi

OUTPUT_DIR="${1:-"$HOME/.mycelium-bootstrap-root"}"
if [[ -z "$OUTPUT_DIR" ]]; then
  echo "Error: output directory must not be empty." >&2
  exit 2
fi
if [[ -e "$OUTPUT_DIR" || -L "$OUTPUT_DIR" ]]; then
  echo "Error: refusing to use an existing path: $OUTPUT_DIR" >&2
  exit 1
fi

PARENT_DIR="$(dirname "$OUTPUT_DIR")"
if [[ ! -d "$PARENT_DIR" ]]; then
  echo "Error: parent directory does not exist: $PARENT_DIR" >&2
  exit 1
fi

umask 077
mkdir -m 700 -- "$OUTPUT_DIR"
OUTPUT_DIR="$(cd -P "$OUTPUT_DIR" && pwd)"

PRIVATE_KEY="$OUTPUT_DIR/root-private-key.pem"
PUBLIC_DER="$OUTPUT_DIR/root-public-key.spki.der"
PUBLIC_BASE64="$OUTPUT_DIR/root-public-key.spki.base64"
FINGERPRINT="$OUTPUT_DIR/root-public-key.sha256"

cleanup_on_error() {
  status=$?
  if [[ $status -ne 0 ]]; then
    echo "Key generation did not complete successfully. Inspect and securely remove: $OUTPUT_DIR" >&2
  fi
}
trap cleanup_on_error EXIT

echo "Generating an encrypted P-256 root key."
echo "Choose a strong, unique passphrase. OpenSSL will ask you to confirm it."
openssl genpkey \
  -algorithm EC \
  -pkeyopt ec_paramgen_curve:P-256 \
  -aes-256-cbc \
  -out "$PRIVATE_KEY"
chmod 600 "$PRIVATE_KEY"

# Export only the public key in DER SubjectPublicKeyInfo format.
openssl pkey -in "$PRIVATE_KEY" -pubout -outform DER -out "$PUBLIC_DER"
chmod 644 "$PUBLIC_DER"
openssl base64 -A -in "$PUBLIC_DER" -out "$PUBLIC_BASE64"
printf '\n' >> "$PUBLIC_BASE64"
chmod 644 "$PUBLIC_BASE64"

# Full SHA-256 fingerprint of the DER SPKI bytes.
openssl dgst -sha256 "$PUBLIC_DER" | awk '{print $NF}' > "$FINGERPRINT"
chmod 644 "$FINGERPRINT"

# Confirm the exported public key is parseable and valid.
openssl pkey -pubin -inform DER -in "$PUBLIC_DER" -text -noout >/dev/null
if ! openssl pkey -pubin -inform DER -in "$PUBLIC_DER" -pubcheck -noout >/dev/null 2>&1; then
  echo "Error: exported public key failed validation." >&2
  exit 1
fi

echo
echo "Root key material created:"
echo "  Private key:  $PRIVATE_KEY"
echo "  Public SPKI:  $PUBLIC_DER"
echo "  Base64 SPKI:  $PUBLIC_BASE64"
echo "  SHA-256:      $FINGERPRINT"
echo
echo "Private key permissions: $(stat -f '%Lp' "$PRIVATE_KEY" 2>/dev/null || stat -c '%a' "$PRIVATE_KEY")"
echo "Directory permissions:   $(stat -f '%Lp' "$OUTPUT_DIR" 2>/dev/null || stat -c '%a' "$OUTPUT_DIR")"
echo
echo "IMPORTANT: Keep the private key offline. Back it up securely before relying on it."
echo "The public key and fingerprint are safe to distribute."
echo "No application configuration has been changed."
trap - EXIT
