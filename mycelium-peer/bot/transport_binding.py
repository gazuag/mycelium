"""Client-side verification and cache for signed transport bindings."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from typing import Any

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils

from .transport_address_policy import (
    TransportAddressPolicy,
    TransportAddressPolicyError,
    validate_transport_address,
)

PREFIX = b"mycelium.transport-binding.v1\n"
MAX_LIFETIME_SECONDS = 24 * 60 * 60
MAX_BINDING_RECORDS_PER_IDENTITY = 128
NAMESPACE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}\Z")
FINGERPRINT_RE = re.compile(r"(?:[0-9a-f]{2}:){7}[0-9a-f]{2}\Z")


class BindingError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _fail(code: str, message: str) -> None:
    raise BindingError(code, message)


def _canonical(value: Any) -> str:
    if value is None or isinstance(value, (str, bool)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    if isinstance(value, list):
        return "[" + ",".join(_canonical(item) for item in value) + "]"
    if isinstance(value, dict) and all(isinstance(key, str) for key in value):
        return "{" + ",".join(
            json.dumps(key, ensure_ascii=False) + ":" + _canonical(value[key])
            for key in sorted(value)
        ) + "}"
    _fail("INVALID_RECORD", "Binding contains unsupported JSON values")


def _decode(value: Any, code: str) -> bytes:
    if not isinstance(value, str):
        _fail(code, "Invalid base64 value")
    try:
        decoded = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        _fail(code, "Invalid base64 value")
    if base64.b64encode(decoded).decode("ascii") != value:
        _fail(code, "Non-canonical base64 value")
    return decoded


def _timestamp(value: Any, field: str) -> datetime:
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", value):
        _fail("INVALID_TIMESTAMP", f"{field} must use YYYY-MM-DDTHH:mm:ssZ")
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        _fail("INVALID_TIMESTAMP", f"{field} is not valid UTC")


def verify_record(record: Any, *, namespace: str, fingerprint: str, highest_revision: int = -1,
                  now: datetime | str | None = None,
                  address_policy: TransportAddressPolicy = "any") -> dict[str, Any]:
    if not isinstance(record, dict) or set(record) != {"binding", "signature"}:
        _fail("INVALID_RECORD", "Unexpected record fields")
    binding = record["binding"]
    fields = {
        "domain", "schema_version", "network_namespace", "mycelium_public_key",
        "mycelium_fingerprint", "peer_id", "transport_key_type", "revision",
        "issued_at", "expires_at", "revoked", "address_leases",
    }
    if not isinstance(binding, dict) or set(binding) != fields:
        _fail("INVALID_RECORD", "Unexpected binding fields")
    if binding["domain"] != "mycelium.transport-binding" or type(binding["schema_version"]) is not int or binding["schema_version"] != 1:
        _fail("WRONG_VERSION", "Unsupported binding version")
    if not isinstance(namespace, str) or not NAMESPACE_RE.fullmatch(namespace) or binding["network_namespace"] != namespace:
        _fail("WRONG_NAMESPACE", "Binding namespace does not match")
    if not isinstance(fingerprint, str) or not FINGERPRINT_RE.fullmatch(fingerprint) or binding["mycelium_fingerprint"] != fingerprint:
        _fail("FINGERPRINT_MISMATCH", "Binding identity does not match")
    peer_id = binding["peer_id"]
    if not isinstance(peer_id, str) or not re.fullmatch(r"[A-Za-z0-9]{1,128}", peer_id):
        _fail("INVALID_PEER_ID", "Invalid Peer ID")
    if not isinstance(binding["transport_key_type"], str) or not re.fullmatch(r"libp2p-[a-z0-9-]+", binding["transport_key_type"]):
        _fail("INVALID_RECORD", "Invalid transport key type")
    revision = binding["revision"]
    if type(revision) is not int or not 0 <= revision <= 2**53 - 1:
        _fail("INVALID_REVISION", "Invalid binding revision")
    if type(binding["revoked"]) is not bool:
        _fail("INVALID_RECORD", "revoked must be boolean")
    issued = _timestamp(binding["issued_at"], "issued_at")
    expires = _timestamp(binding["expires_at"], "expires_at")
    if now is None:
        current = datetime.now(timezone.utc)
    elif isinstance(now, str):
        current = _timestamp(now, "now")
    elif isinstance(now, datetime) and now.tzinfo:
        current = now.astimezone(timezone.utc)
    else:
        _fail("INVALID_TIMESTAMP", "now must be timezone-aware")
    if expires <= issued or (expires - issued).total_seconds() > MAX_LIFETIME_SECONDS or issued > current or expires <= current:
        _fail("EXPIRED_OR_INVALID_LIFETIME", "Binding is expired or has an invalid lifetime")
    leases = binding["address_leases"]
    if not isinstance(leases, list) or len(leases) > 8 or (binding["revoked"] and leases) or (not binding["revoked"] and not leases):
        _fail("INVALID_ADDRESS_LEASE", "Invalid address lease count")
    for lease in leases:
        if not isinstance(lease, dict) or set(lease) != {"type", "address", "expires_at"}:
            _fail("INVALID_ADDRESS_LEASE", "Invalid lease fields")
        address = lease["address"]
        if lease["type"] != "multiaddr" or not isinstance(address, str):
            _fail("INVALID_ADDRESS_LEASE", "Invalid address lease")
        try:
            validate_transport_address(address, peer_id, address_policy)
        except TransportAddressPolicyError as error:
            _fail(error.code, str(error))
        lease_expires = _timestamp(lease["expires_at"], "lease expires_at")
        if lease_expires <= current or lease_expires <= issued or lease_expires > expires:
            _fail("EXPIRED_ADDRESS_LEASE", "Address lease is expired or out of bounds")
    key_text = binding["mycelium_public_key"]
    key_der = _decode(re.sub(r"\s", "", key_text) if isinstance(key_text, str) else key_text, "INVALID_KEY")
    try:
        public_key = serialization.load_der_public_key(key_der)
    except (TypeError, ValueError, UnsupportedAlgorithm):
        _fail("INVALID_KEY", "Invalid Mycelium P-256 SPKI key")
    if not isinstance(public_key, ec.EllipticCurvePublicKey) or not isinstance(public_key.curve, ec.SECP256R1):
        _fail("INVALID_KEY", "Mycelium key must be P-256")
    actual = ":".join(f"{byte:02x}" for byte in hashlib.sha256(re.sub(r"\s", "", key_text).encode("ascii")).digest()[:8])
    if binding["mycelium_fingerprint"] != actual:
        _fail("FINGERPRINT_MISMATCH", "Fingerprint does not match public key")
    if type(highest_revision) is not int or highest_revision < -1 or revision <= highest_revision:
        _fail("STALE_REVISION", "Binding revision is not newer than the cached revision")
    signature = _decode(record["signature"], "INVALID_SIGNATURE")
    if len(signature) != 64:
        _fail("INVALID_SIGNATURE", "Signature must be 64-byte IEEE-P1363")
    try:
        der = utils.encode_dss_signature(int.from_bytes(signature[:32], "big"), int.from_bytes(signature[32:], "big"))
        public_key.verify(der, PREFIX + _canonical(binding).encode("utf-8"), ec.ECDSA(hashes.SHA256()))
    except (InvalidSignature, ValueError, TypeError):
        _fail("INVALID_SIGNATURE", "Binding signature verification failed")
    return {"binding": binding, "revoked": binding["revoked"]}

def create_signed_record(
    identity: Any,
    *,
    namespace: str,
    peer_id: str,
    addresses: list[str],
    revision: int,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Create a short-lived signed binding for this Mycelium identity."""
    current = (now or datetime.now(timezone.utc)).astimezone(timezone.utc).replace(microsecond=0)
    issued_at = current.strftime("%Y-%m-%dT%H:%M:%SZ")
    expires_at = (current + timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M:%SZ")
    if not isinstance(addresses, list) or not 1 <= len(addresses) <= 8:
        _fail("INVALID_ADDRESS_LEASE", "One to eight transport addresses are required")
    leases = []
    for address in addresses:
        if not isinstance(address, str):
            _fail("INVALID_ADDRESS_LEASE", "Transport address must be a string")
        try:
            validate_transport_address(address, peer_id, "any")
        except TransportAddressPolicyError as error:
            _fail(error.code, str(error))
        leases.append({"type": "multiaddr", "address": address, "expires_at": expires_at})
    binding = {
        "domain": "mycelium.transport-binding",
        "schema_version": 1,
        "network_namespace": namespace,
        "mycelium_public_key": identity.public_key,
        "mycelium_fingerprint": identity.node_id,
        "peer_id": peer_id,
        "transport_key_type": "libp2p-ed25519",
        "revision": revision,
        "issued_at": issued_at,
        "expires_at": expires_at,
        "revoked": False,
        "address_leases": leases,
    }
    record = {
        "binding": binding,
        "signature": identity.sign((PREFIX.decode("ascii") + _canonical(binding))),
    }
    verify_record(record, namespace=namespace, fingerprint=binding["mycelium_fingerprint"],
                  highest_revision=revision - 1, now=current)
    return record


class BindingCache:
    def __init__(self, namespace: str, fingerprint: str, store: Any | None = None):
        if not isinstance(namespace, str) or not NAMESPACE_RE.fullmatch(namespace):
            _fail("INVALID_NAMESPACE", "Invalid namespace")
        if not isinstance(fingerprint, str) or not FINGERPRINT_RE.fullmatch(fingerprint):
            _fail("INVALID_FINGERPRINT", "Invalid fingerprint")
        self.namespace = namespace
        self.fingerprint = fingerprint
        self._store = store
        self._records: dict[str, dict[str, Any]] = {}
        self._last_records: dict[str, dict[str, Any]] = {}
        self._revisions: dict[str, int] = {}
        if store is not None:
            self._revisions = {
                peer_id: revision
                for peer_id, revision in store.get_transport_binding_revision_heads(namespace, fingerprint)
            }
            for peer_id, revision, record_json in store.get_transport_binding_records(namespace, fingerprint):
                if self._revisions.get(peer_id, revision) != revision:
                    continue
                try:
                    record = json.loads(record_json)
                    if (not isinstance(record, dict) or not isinstance(record.get("binding"), dict)
                            or record["binding"].get("peer_id") != peer_id
                            or record["binding"].get("revision") != revision):
                        continue
                    verified = verify_record(
                        record, namespace=namespace, fingerprint=fingerprint,
                        highest_revision=revision - 1,
                    )
                except (BindingError, json.JSONDecodeError, TypeError, ValueError):
                    # Preserve the stored revision head but isolate an invalid cached
                    # payload. A later valid higher revision can still repair this row.
                    continue
                self._last_records[peer_id] = record
                if not verified["revoked"]:
                    self._records[peer_id] = record

    @property
    def records(self) -> list[dict[str, Any]]:
        current = datetime.now(timezone.utc)
        available = []
        for peer_id in sorted(self._records):
            record = self._records[peer_id]
            binding = record["binding"]
            if _timestamp(binding["expires_at"], "expires_at") <= current:
                continue
            if any(
                _timestamp(lease["expires_at"], "address lease expires_at") <= current
                for lease in binding["address_leases"]
            ):
                continue
            available.append(deepcopy(record))
        return available

    def apply(self, records: Any, now: datetime | str | None = None) -> None:
        if not isinstance(records, list):
            _fail("INVALID_RECORD", "Records must be an array")
        staged = []
        seen: set[str] = set()
        stored_records: dict[str, tuple[int, dict[str, Any] | None]] = {}
        if self._store is not None:
            for peer_id, revision, record_json in self._store.get_transport_binding_records(
                self.namespace, self.fingerprint
            ):
                try:
                    stored_record = json.loads(record_json)
                    if (not isinstance(stored_record, dict)
                            or not isinstance(stored_record.get("binding"), dict)
                            or stored_record["binding"].get("peer_id") != peer_id
                            or stored_record["binding"].get("revision") != revision):
                        stored_record = None
                except (json.JSONDecodeError, TypeError, ValueError):
                    stored_record = None
                stored_records[peer_id] = (revision, stored_record)
        for record in records:
            binding = record.get("binding") if isinstance(record, dict) else None
            peer_id = binding.get("peer_id") if isinstance(binding, dict) else None
            if not isinstance(peer_id, str) or peer_id in seen:
                _fail("DUPLICATE_PEER_ID", "Invalid or duplicate Peer ID")
            seen.add(peer_id)
            stored = stored_records.get(peer_id)
            highest_revision = max(self._revisions.get(peer_id, -1), stored[0] if stored else -1)
            known_record = (
                stored[1] if stored and stored[0] == highest_revision
                else self._last_records.get(peer_id)
            )
            binding_value = record.get("binding") if isinstance(record, dict) else None
            known_binding = known_record.get("binding") if isinstance(known_record, dict) else None
            replay = (
                isinstance(binding_value, dict)
                and isinstance(known_binding, dict)
                and binding_value.get("revision") == highest_revision
                and record.get("signature") == known_record.get("signature")
                and _canonical(binding_value) == _canonical(known_binding)
            )
            verified = verify_record(
                record, namespace=self.namespace, fingerprint=self.fingerprint,
                highest_revision=highest_revision - 1 if replay else highest_revision,
                now=now,
            )
            staged.append((
                peer_id, verified["binding"]["revision"], record, verified["revoked"],
                highest_revision, not replay,
            ))
        if self._store is not None:
            try:
                self._store.advance_transport_binding_revisions([
                    {
                        "namespace": self.namespace,
                        "fingerprint": self.fingerprint,
                        "peer_id": peer_id,
                        "revision": revision,
                        "expected_revision": highest_revision,
                        "record": record,
                    }
                    for peer_id, revision, record, _, highest_revision, should_advance in staged
                    if should_advance
                ])
            except ValueError as error:
                _fail("STALE_REVISION", str(error))
        for peer_id, revision, record, revoked, _, _ in staged:
            self._revisions[peer_id] = revision
            self._last_records[peer_id] = record
            if revoked:
                self._records.pop(peer_id, None)
            else:
                self._records[peer_id] = json.loads(json.dumps(record, ensure_ascii=False, allow_nan=False))

        if len(self._records) > MAX_BINDING_RECORDS_PER_IDENTITY:
            keep = set(sorted(
                self._records,
                key=lambda peer_id: (-self._revisions.get(peer_id, -1), peer_id),
            )[:MAX_BINDING_RECORDS_PER_IDENTITY])
            for peer_id in set(self._records) - keep:
                self._records.pop(peer_id, None)
                self._last_records.pop(peer_id, None)
