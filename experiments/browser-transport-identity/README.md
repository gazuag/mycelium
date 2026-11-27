# Browser transport identity persistence experiment

This isolated Stage 2 experiment demonstrates browser persistence of two
different identities and a signed association between them:

- A generated libp2p Ed25519 private key is serialized with
  `privateKeyToProtobuf`, stored in IndexedDB, restored with
  `privateKeyFromProtobuf`, and used to derive its Peer ID.
- A separately generated WebCrypto P-256 key pair is stored in IndexedDB. Its
  Mycelium-style fingerprint is computed from its SPKI public key, and its
  private key signs the binding through
  `../transport-binding-contract/transport_binding.mjs`.
- The first signed binding has revision 1. The test-only rotation control
  deletes only the stored transport private key, creates a replacement,
  advances the binding revision, and signs the new binding with the unchanged
  P-256 identity.
- The database-clearing test demonstrates creation of a new ephemeral test
  identity after all experiment data is removed. This is **not** a production
  recovery, backup, or identity-reset design.

The multiaddr fixture uses `127.0.0.1`, fixed short timestamps, and a generated
Peer ID. It is explicitly synthetic and non-dialable; no listener or transport
is started. Private key bytes are not rendered or logged.

## What this proves

In the tested browser, IndexedDB can persist both key types across a reload;
libp2p key serialization restores the same Ed25519 Peer ID; and the existing
transport-binding contract can verify the P-256-signed record, including the
revision change after transport-only rotation.

## What this does not prove

This does not integrate with Mycelium production identity or networking, prove
cross-browser or cross-device portability, establish secure key custody against
same-origin script compromise, prove address reachability, implement recovery,
or define production rotation/revocation policy. The P-256 identity exists only
as a generated experiment fixture. The fixed timestamps and localhost-only
address are test data, not operational credentials or endpoints.

## Install and run

From this directory, install the pinned dependencies and run:

```text
npm install
npx playwright install chromium
npm test
```

Playwright starts Vite on `127.0.0.1:4179`. The experiment imports the binding
contract directly from the neighboring `transport-binding-contract` directory;
neither directory modifies production code.
