# Transport-binding discovery prototype

This is an isolated Stage 3 prototype. It is not wired to Mycelium, its current
profile handling, or its peer-pool paths. It reuses the Python contract in
`../transport-binding-contract/transport_binding.py` for signed-record
validation rather than implementing cryptographic validation here.

The SQLite registry is untrusted metadata distribution. Its additive typed
protocol messages would be `TRANSPORT_BINDING_PUBLISH`,
`TRANSPORT_BINDING_GET`, and `TRANSPORT_BINDING_RESULT`. Publish is keyed by
namespace, Mycelium fingerprint, and Peer ID: each record binds one device
transport identity (libp2p Peer ID) to the Mycelium identity. The same Mycelium
P-256 key can authorize multiple device bindings, one per device transport key.
Revision numbers advance independently for each device binding. A successful
publish stores only a strictly newer signed record; the prototype server
verifies signatures as a hardening layer to prevent arbitrary revision
poisoning. Clients must still verify records independently.

`lookup_records` returns the latest verified record for each device whose
binding has not expired, sorted by Peer ID. This includes an unexpired signed
revocation so clients can invalidate that device immediately. `lookup` remains
a convenience that filters revoked records. Revocation applies only to the
Peer ID in that record. Expiry and revocation do not delete that device's
highest-revision row, so an older revision cannot be republished. Users
possessing the Mycelium P-256 private key are treated as rightful owners of the
identity and can authorize device bindings; key custody is the users'
responsibility. There is no device-approval or recovery gate. A malicious
server can still withhold records or replay stale records to a fresh client;
signed records alone do not provide globally consistent revocation.

`transport_binding_protocol.py` provides bounded `handle_request` handling for
the publish/get message types and a client-side `BindingCache` that verifies
records independently, tracks revisions per Peer ID, and removes only revoked
devices from its dialable records. The cache is in-memory in this prototype.
Production clients must persist highest-seen revisions locally across reloads
to prevent rollback after restart.

The module and deterministic fake-clock tests use Python's standard-library
`unittest`, `tempfile`, and `sqlite3`, plus the installed `cryptography`
package. The record-size limit is 16 KiB.
