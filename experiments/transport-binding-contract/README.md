# Experimental Mycelium transport-binding contract

This directory is an isolated **Stage 2 preparation experiment**, not production
integration. Nothing here changes Mycelium's identity model: the P-256 SPKI key
and its existing fingerprint remain authoritative. A valid signature means that
the holder of that Mycelium key authorized the listed transport Peer ID and
address claim. It does **not** prove that the transport identity is controlled
by the signer, that an address is reachable, or that a peer is currently online.

All values and rules below—including schema version, domain, the 24-hour maximum
binding lifetime, address lease rules, and the monotonic revision convention—are
provisional experiment choices, not production policy or a commitment to a
production wire format.

## Record

`schema.json` describes a signed record with a `binding` and a base64
`signature`. The binding carries:

- Fixed domain `mycelium.transport-binding` and schema version `1`.
- An explicit network namespace. Verifiers must supply the namespace they
  expect; the value in the record is not trusted as its own namespace check.
- The complete Mycelium P-256 SubjectPublicKeyInfo (SPKI) public key as
  standard base64, plus its existing fingerprint.
- A libp2p Peer ID, a declared transport key type, monotonic revision, UTC
  issue/expiry times, explicit revocation state, and one or more typed address
  leases. This experiment currently defines the `multiaddr` lease type.
- Every lease ends with `/p2p/<Peer ID>` matching the binding Peer ID.

The fingerprint is computed as SHA-256 over the UTF-8 bytes of the base64 SPKI
after removing all whitespace, then taking the first eight digest bytes and
rendering them as lowercase, colon-separated hexadecimal. It is not a hash of
the decoded DER bytes.

## Signature and verification

The signed message is the UTF-8 encoding of
`mycelium.transport-binding.v1\n` followed by the binding serialized as compact
JSON with recursively lexicographically sorted object keys, no insignificant
whitespace, UTF-8 strings, and integer-only numeric values. The `signature`
field is outside the signed binding. The signature is ECDSA P-256 with SHA-256,
encoded as exactly 64 raw IEEE-P1363 bytes (`r` then `s`, 32 bytes each), then
standard base64. This is the representation used by WebCrypto; Python converts
between P1363 and the DER signature format expected by `cryptography`.

Verifiers enforce the fixed version/domain and caller-provided namespace,
SPKI/fingerprint consistency and P-256 key type, signature validity, timestamp
format/order, no future issuance, a binding lifetime of at most 24 hours, and
unexpired leases whose expiry does not outlive the binding. A caller must pass
its locally stored `highestSeenRevision` (`-1` if it has no prior revision);
the record must have a strictly greater revision. A revocation is an ordinary
signed record with `revoked: true` and a revision greater than the caller's
highest-seen value. Callers must persist that revision and treat the binding as
revoked rather than use its addresses. These local TTL, lease, and revision
rules are intentionally provisional.

## Running the tests

Requires Python with the already-installed `cryptography` package and Node.js
with WebCrypto, `atob`/`btoa`, and ES module support (Node 18+ is a suitable
baseline). No package manifest or dependency is added. Run from this directory:

```text
python3 -m unittest -v
node --test test_transport_binding.mjs
```

The Python suite invokes Node for both cross-language directions: a JavaScript-
generated record is verified by Python, and a Python-generated record is
verified by JavaScript. All keys are generated in memory for tests; no
production or persisted private keys are read. Interoperability signatures are
randomized by ECDSA, while the signed message bytes are deterministic.
