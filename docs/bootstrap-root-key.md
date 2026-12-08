# Mycelium bootstrap root key

## Purpose

The bootstrap root is the long-lived trust anchor intended to authorize shorter-lived release signing keys. It is separate from:

- users' Mycelium identity keys;
- transport-binding signing keys;
- TLS/server certificates;
- any key used to sign application releases today.

The root private key should normally remain offline. It should not be placed in the repository, a web server, Cloudflare Pages, CI, or an always-online peer.

The root public key is now pinned in `src/services/bootstrap-release-trust.ts`. The client verifies root-signed release-key manifests before accepting seed-list signatures. The manifest format, validity rules, local sequence persistence, and operator workflow are documented in `docs/bootstrap-release-key-manifest.md`. No production release key, manifest, seed mirror, or seed artifact is configured.

## Key format and compatibility

The project uses ECDSA over NIST P-256 with SHA-256. Public keys are DER-encoded SubjectPublicKeyInfo (SPKI), Base64-encoded when supplied to the browser. The browser verifier uses WebCrypto's ECDSA signature representation (IEEE-P1363, 64-byte r || s).

The utility creates:

- an encrypted PKCS#8 PEM private key using AES-256-CBC;
- a DER SPKI public key;
- the same SPKI public key as a single-line Base64 value;
- a full SHA-256 fingerprint of the DER SPKI bytes.

The full SHA-256 fingerprint is an operator-facing key identifier. It is **not** the app's existing 8-byte Mycelium identity fingerprint, which is derived differently.

## Requirements

- macOS or another Unix-like system with OpenSSL 3.0 or later.
- A secure way to create and retain at least two independent backups.
- A strong, unique passphrase stored separately from the key backups.

Check the OpenSSL version:

    openssl version

## Generate the root key

Run from the repository root:

    scripts/bootstrap-root-key.sh

By default, the utility creates a new directory at:

    ~/.mycelium-bootstrap-root/

Alternatively, provide a new directory on a mounted offline volume:

    scripts/bootstrap-root-key.sh /Volumes/OFFLINE_KEY_MEDIA/mycelium-bootstrap-root

The target directory must not already exist. The utility refuses to overwrite an existing path. Its directory is created with mode 0700; the private key is mode 0600. OpenSSL prompts for the passphrase interactively. Do not put the passphrase in a command, script, environment variable, or chat.

Generated files:

| File | Contents | Sensitivity |
|---|---|---|
| root-private-key.pem | Encrypted PKCS#8 P-256 private key | **Secret; offline only** |
| root-public-key.spki.der | DER SPKI public key | Public |
| root-public-key.spki.base64 | Base64 DER SPKI for app configuration | Public |
| root-public-key.sha256 | Full SHA-256 fingerprint of DER SPKI | Public |

The utility does not generate a production key automatically, and it does not change application configuration.

## Verify the key pair

After generation, verify the private and public keys correspond. OpenSSL will prompt for the private-key passphrase:

    openssl pkey -in ~/.mycelium-bootstrap-root/root-private-key.pem -pubout -outform DER | cmp - ~/.mycelium-bootstrap-root/root-public-key.spki.der

No output and exit status 0 means the public key derived from the private key matches the saved public key.

Check the public key and fingerprint independently:

    openssl pkey -pubin -inform DER -in ~/.mycelium-bootstrap-root/root-public-key.spki.der -text -noout
    openssl dgst -sha256 ~/.mycelium-bootstrap-root/root-public-key.spki.der

Compare the full fingerprint through a separate trusted channel whenever distributing the root public key. Do not rely on a fingerprint received from the same untrusted source as the key.

## Offline custody and backups

Recommended procedure:

1. Generate the root key on a trusted machine in a controlled environment.
2. Keep the private-key file encrypted and the passphrase separate.
3. Make at least two encrypted backups on separate physical media, stored in separate secure locations.
4. Verify each backup by reading it back and comparing its checksum with the original.
5. Keep the root private key disconnected except when authorizing or revoking a release key.
6. Keep the public SPKI and its full fingerprint in the project's documented trust-anchor records; public material may be mirrored.

A passphrase protects a stolen copy of the private-key file, but does not protect against a compromised machine while the key is unlocked. Prefer a dedicated offline device. Do not upload the private key to cloud storage, source control, issue trackers, Copilot, or ChatGPT.

## Loss or compromise

- **Lost root private key, public key intact:** the root cannot authorize new release keys. Recovery requires a separately designed, previously established recovery/rotation mechanism or a coordinated application trust-anchor update. Do not improvise a replacement and assume existing clients will trust it.
- **Suspected passphrase exposure:** treat the key as potentially compromised if an attacker may also have obtained the encrypted private-key file.
- **Root private key compromised:** assume an attacker can authorize malicious release keys. Stop trusting newly issued authorizations from that root. Recovery requires an authenticated trust-anchor replacement through an already trusted application update channel, or another recovery path deliberately established in advance.
- **Lost public key or fingerprint:** restore from a verified public backup. Public-key loss is not a reason to generate a new root.

Root-signed release-key authorization is implemented. Root-key rotation and recovery after root compromise are not implemented; these procedures remain operational guidance, not automatic recovery.

## Rotation model and implementation status

Implemented:

1. The source-controlled P-256 root public key authorizes release keys through an exact-schema, root-signed manifest.
2. Release keys sign bootstrap seed-list artifacts; clients accept them only while authorized and active in the manifest.
3. Manifests are namespace-specific, expire within 90 days, and authorize release keys for at most 30 days.
4. The client persists the highest accepted manifest sequence and rejects lower sequences or different payloads at the same sequence.
5. A new root-signed manifest can replace the active release key set. Removing a key from the next manifest revokes it for clients that receive that newer manifest.

Not implemented:

- Root-key rotation or recovery after root compromise.
- Hardware-backed rollback protection. Clearing browser site data also clears the locally persisted manifest sequence; a trusted application update can raise the configured minimum sequence.
- A production release key, seed artifact, mirror, or endpoint.

See `docs/bootstrap-release-key-manifest.md` for the exact schema and operator procedure. Do not use this system in production until the signing workflow, release-key custody, and mirror operation have been independently reviewed.

## Do not do these things

- Do not use the root key to sign routine seed lists.
- Do not store the root private key in the application, repository, VPS, Pages environment, CI, or a peer.
- Do not treat Base64 encoding as encryption.
- Do not configure the root public key as a release signing key. The obsolete VITE_BOOTSTRAP_RELEASE_KEYS setting is no longer used; use a root-signed VITE_BOOTSTRAP_RELEASE_KEY_MANIFEST instead.
- Do not assume either configured minimum sequence is hardware-backed. The release-manifest high-water mark is persisted locally, but clearing browser site data resets it.
- Do not commit, publish, or deploy private key material.
