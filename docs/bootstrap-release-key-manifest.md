# Bootstrap release-key trust

## Trust chain

The application pins the offline P-256 root public key in
`src/services/bootstrap-release-trust.ts`. Its SHA-256 fingerprint is:

`f107c3b1361df648d47549f866e40d8f2541344b6b061c35e1eb2f9af145cc6d`

The root private key is never used by the application and must remain offline.
It signs a short-lived release-key manifest. A release private key signs seed
lists; the app trusts that key only while it appears in a valid root-signed
manifest.

The root public key is a source-controlled trust anchor. Replacing it requires
an authenticated application update and a separately designed root-rotation
procedure. Do not change the pin just to recover from a lost or compromised
root key.

## Manifest format

The manifest is exact-schema JSON:

```json
{
  "domain": "mycelium.bootstrap-release-key-manifest",
  "schema_version": 1,
  "network_namespace": "mycelium-mainnet",
  "sequence": 1,
  "issued_at": "2026-11-30T00:00:00Z",
  "expires_at": "2026-12-30T00:00:00Z",
  "keys": [
    {
      "key_id": "<lowercase SHA-256 of DER SPKI bytes>",
      "public_key_spki": "<Base64 DER SPKI>",
      "not_before": "2026-11-30T00:00:00Z",
      "expires_at": "2026-12-30T00:00:00Z"
    }
  ],
  "signature": "<Base64 64-byte IEEE-P1363 ECDSA signature>"
}
```

The root signs:

`mycelium.bootstrap-release-key-manifest.v1\n` + canonical JSON of every
field except `signature`. Canonical JSON sorts object keys recursively,
preserves array order, and supports only strings, booleans, null, arrays,
objects, and safe integers.

Validation rules:

- Exact fields only; unknown fields are rejected.
- Domain, schema version, and network namespace must match.
- Root signature must verify as P-256 ECDSA/SHA-256 (IEEE-P1363).
- Manifest lifetime is at most 90 days.
- At most 8 release keys may be listed.
- Every release key must be P-256 SPKI and its key ID must match its DER SPKI
  SHA-256 fingerprint.
- Each key must be valid within the manifest period and for no more than 30
  days.
- At least one release key must be active at verification time.
- The highest accepted manifest sequence is persisted in a separate IndexedDB
  database, per network namespace. Lower sequences and different payloads at
  the same sequence are rejected.

Browser site-data deletion also deletes this local high-water mark. The optional
build-time minimum sequence provides an additional floor, but cannot protect a
fresh browser profile by itself. A future authenticated application update
should raise the minimum when revoking a compromised release key.

## Generate a release key

Run:

```sh
scripts/bootstrap-release-key.sh
```

The utility creates an encrypted P-256 PKCS#8 private key and public SPKI files
under `~/.mycelium-bootstrap-release/` by default. It refuses to overwrite an
existing directory. Store the private key securely on a controlled signing
machine; never put it in the app, repository, web server, Cloudflare Pages, or
CI. Keep the passphrase separate.

## Authorize a release key with the offline root

Copy only the release public SPKI file to the offline root-signing environment.
Then run:

```sh
node scripts/create-bootstrap-release-manifest.mjs \
  --namespace mycelium-mainnet \
  --sequence 1 \
  --release-public-key /path/to/release-public-key.spki.base64 \
  --root-private-key /path/to/root-private-key.pem \
  --output bootstrap-release-key-manifest.json
```

OpenSSL prompts for the root passphrase interactively. The script does not
accept passphrases in arguments or environment variables. It refuses to
overwrite the output file. The manifest and release key expire after 30 days.
Increment the sequence for every new manifest. Keep the root private key
offline after signing.

The resulting manifest contains public information only. It can be copied into
the application's build configuration. The root private key and release
private key must never be included.

## Sign a seed-list artifact

Prepare a JSON file containing an array of signed transport-binding records.
The records themselves must already be valid, current, and appropriate for the
specified network namespace. The signer enforces the 128-record cap; clients
perform the authoritative binding verification.

Run on the controlled release-signing machine:

```sh
node scripts/sign-bootstrap-seed-list.mjs \\
  --namespace mycelium-mainnet \\
  --sequence 1 \\
  --records-json records.json \\
  --release-private-key /path/to/release-private-key.pem \\
  --output bootstrap-seed-list.json
```

OpenSSL prompts for the release-key passphrase. The artifact expires after 7
days and is signed with the release key using the existing seed-list v1
canonical payload and P-256/SHA-256 IEEE-P1363 signature format. Increment the
seed sequence for every new artifact. Upload only the public JSON artifact to
the HTTPS mirrors; never upload the release private key.

## Application configuration

Seed mirrors are disabled unless a valid manifest is configured.

- `VITE_BOOTSTRAP_RELEASE_KEY_MANIFEST`: the complete compact, single-line
  JSON manifest.
- `VITE_BOOTSTRAP_MINIMUM_RELEASE_MANIFEST_SEQUENCE`: optional non-negative
  minimum manifest sequence, raised through a trusted application update when
  necessary.
- `VITE_BOOTSTRAP_SEED_MIRRORS`: comma-separated HTTPS seed mirror URLs.
- `VITE_BOOTSTRAP_MINIMUM_SEQUENCE`: optional minimum seed-list sequence.

The old direct-key setting `VITE_BOOTSTRAP_RELEASE_KEYS` is no longer used by
the application. A public release key must not be trusted merely because it
appears in environment configuration; it must be authorized by the pinned root.

No production release key, seed artifact, mirror, or endpoint is currently
configured. The existing peer bootstrap endpoints and local verified cache
remain separate from signed seed-list trust.

## Operational notes and limitations

- Use the offline root only to authorize or revoke release keys, not to sign
  routine seed lists.
- Keep release private keys encrypted and separate from the root key.
- Publish identical seed-list bytes to independent mirrors. Mirrors distribute
  data; they are not trust authorities.
- A release manifest is namespace-specific. A key authorized for one network
  namespace cannot authorize seed lists for another.
- A root-signed manifest authenticates the release key, not the truth,
  availability, or benevolence of peers in a seed list.
- Local sequence persistence protects existing browser profiles against
  rollback while site data remains intact. It is not hardware-backed and can
  be reset by clearing browser data.
- Root rotation and recovery after root compromise are not implemented. They
  require a separately authenticated trust-anchor transition.
