"""Experimental Mycelium transport-binding contract (not production policy)."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from datetime import datetime, timezone
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils
from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm

DOMAIN = "mycelium.transport-binding"
SCHEMA_VERSION = 1
SIGNING_PREFIX = b"mycelium.transport-binding.v1\n"
MAX_BINDING_LIFETIME_SECONDS = 24 * 60 * 60


class BindingError(ValueError):
    """A binding failed contract validation."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _fail(code: str, message: str) -> None:
    raise BindingError(code, message)


def _canonical_json(value: Any) -> str:
    if value is None or isinstance(value, (str, bool)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        if not all(isinstance(key, str) for key in value):
            _fail("INVALID_BINDING", "Object keys must be strings")
        return "{" + ",".join(
            json.dumps(key, ensure_ascii=False) + ":" + _canonical_json(value[key])
            for key in sorted(value)
        ) + "}"
    _fail("INVALID_BINDING", "Binding contains an unsupported JSON value")


def canonical_binding_bytes(binding: dict[str, Any]) -> bytes:
    return SIGNING_PREFIX + _canonical_json(binding).encode("utf-8")


def _exact_keys(value: Any, expected: set[str], code: str) -> None:
    if not isinstance(value, dict) or set(value) != expected:
        _fail(code, "Unexpected or missing object fields")


def _decode_base64(value: Any, code: str) -> bytes:
    if not isinstance(value, str):
        _fail(code, "Invalid base64 value")
    try:
        decoded = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        _fail(code, "Invalid base64 value")
    if base64.b64encode(decoded).decode("ascii") != value:
        _fail(code, "Non-canonical base64 value")
    return decoded


def mycelium_fingerprint(public_key_base64: str) -> str:
    if not isinstance(public_key_base64, str):
        _fail("INVALID_KEY", "Mycelium public key must be base64")
    compact = re.sub(r"\s", "", public_key_base64)
    try:
        digest = hashlib.sha256(compact.encode("ascii")).digest()
    except UnicodeEncodeError:
        _fail("INVALID_KEY", "Mycelium public key must be ASCII base64")
    return ":".join(f"{byte:02x}" for byte in digest[:8])


def _parse_timestamp(value: Any, field: str) -> datetime:
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", value):
        _fail("INVALID_TIMESTAMP", f"{field} must use YYYY-MM-DDTHH:mm:ssZ")
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        _fail("INVALID_TIMESTAMP", f"{field} is not a valid UTC timestamp")


def _parse_now(now: datetime | str | None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if isinstance(now, str):
        return _parse_timestamp(now, "now")
    if isinstance(now, datetime):
        if now.tzinfo is None:
            _fail("INVALID_TIMESTAMP", "now datetime must be timezone-aware")
        return now.astimezone(timezone.utc)
    _fail("INVALID_TIMESTAMP", "now must be a timezone-aware datetime or UTC timestamp")


def _validated_public_key(binding: dict[str, Any], expected_namespace: str,
                          now: datetime | str | None):
    binding_keys = {
        "domain", "schema_version", "network_namespace", "mycelium_public_key",
        "mycelium_fingerprint", "peer_id", "transport_key_type", "revision",
        "issued_at", "expires_at", "revoked", "address_leases",
    }
    _exact_keys(binding, binding_keys, "INVALID_BINDING")
    schema_version = binding["schema_version"]
    if (binding["domain"] != DOMAIN or not isinstance(schema_version, int)
            or isinstance(schema_version, bool) or schema_version != SCHEMA_VERSION):
        _fail("WRONG_VERSION", "Unsupported binding domain or schema version")
    namespace = binding["network_namespace"]
    if not isinstance(expected_namespace, str) or not expected_namespace or namespace != expected_namespace:
        _fail("WRONG_NAMESPACE", "Binding network namespace does not match the caller's namespace")
    if not isinstance(namespace, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}", namespace):
        _fail("INVALID_BINDING", "Invalid network namespace")
    revision = binding["revision"]
    if not isinstance(revision, int) or isinstance(revision, bool) or revision < 0 or revision > 2**53 - 1:
        _fail("INVALID_BINDING", "revision must be a non-negative safe integer")
    if not isinstance(binding["revoked"], bool):
        _fail("INVALID_BINDING", "revoked must be boolean")
    peer_id = binding["peer_id"]
    if not isinstance(peer_id, str) or not re.fullmatch(r"[A-Za-z0-9]{1,128}", peer_id):
        _fail("INVALID_PEER_ID", "Invalid Peer ID")
    if not isinstance(binding["transport_key_type"], str) or not re.fullmatch(
        r"libp2p-[a-z0-9-]+", binding["transport_key_type"]
    ):
        _fail("INVALID_BINDING", "Invalid transport key type")

    issued = _parse_timestamp(binding["issued_at"], "issued_at")
    expires = _parse_timestamp(binding["expires_at"], "expires_at")
    current = _parse_now(now)
    lifetime = (expires - issued).total_seconds()
    if expires <= issued or lifetime > MAX_BINDING_LIFETIME_SECONDS or issued > current or expires <= current:
        _fail("EXPIRED_OR_INVALID_LIFETIME", "Binding timestamps are out of order, expired, future-issued, or exceed the maximum lifetime")

    leases = binding["address_leases"]
    if (not isinstance(leases, list) or len(leases) > 8
            or (binding["revoked"] and leases)
            or (not binding["revoked"] and not leases)):
        message = ("Revoked bindings must not contain address leases" if binding["revoked"]
                   else "Non-revoked bindings require 1 to 8 address leases")
        _fail("INVALID_ADDRESS_LEASE", message)
    for lease in leases:
        _exact_keys(lease, {"type", "address", "expires_at"}, "INVALID_ADDRESS_LEASE")
        address = lease["address"]
        if (lease["type"] != "multiaddr" or not isinstance(address, str)
                or not re.fullmatch(r"/[!-~]+/p2p/[A-Za-z0-9]+", address)
                or not address.endswith("/p2p/" + peer_id)):
            _fail("PEER_ID_MISMATCH", "Each multiaddr must end in /p2p/<binding Peer ID>")
        lease_expires = _parse_timestamp(lease["expires_at"], "address lease expires_at")
        if lease_expires <= current or lease_expires <= issued or lease_expires > expires:
            _fail("EXPIRED_ADDRESS_LEASE", "Address lease is expired or outside the binding lifetime")

    key_text = binding["mycelium_public_key"]
    if not isinstance(key_text, str):
        _fail("INVALID_KEY", "Missing Mycelium SPKI public key")
    compact_key = re.sub(r"\s", "", key_text)
    key_der = _decode_base64(compact_key, "INVALID_KEY")
    try:
        public_key = serialization.load_der_public_key(key_der)
    except (TypeError, ValueError, UnsupportedAlgorithm):
        _fail("INVALID_KEY", "Mycelium key is not a valid P-256 SPKI public key")
    if not isinstance(public_key, ec.EllipticCurvePublicKey) or not isinstance(public_key.curve, ec.SECP256R1):
        _fail("INVALID_KEY", "Mycelium key must be a P-256 SPKI public key")
    if binding["mycelium_fingerprint"] != mycelium_fingerprint(key_text):
        _fail("FINGERPRINT_MISMATCH", "Fingerprint does not match the Mycelium SPKI public key")
    return public_key


def sign_binding(binding: dict[str, Any], private_key: ec.EllipticCurvePrivateKey) -> dict[str, Any]:
    if not isinstance(private_key, ec.EllipticCurvePrivateKey) or not isinstance(private_key.curve, ec.SECP256R1):
        _fail("INVALID_KEY", "Signing key must be P-256")
    if not isinstance(binding, dict):
        _fail("INVALID_BINDING", "Binding must be an object")
    public_key = _validated_public_key(binding, binding.get("network_namespace"), binding.get("issued_at"))
    expected_der = private_key.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    claimed_der = _decode_base64(re.sub(r"\s", "", binding["mycelium_public_key"]), "INVALID_KEY")
    if expected_der != claimed_der:
        _fail("KEY_MISMATCH", "Signing key does not match the authoritative Mycelium SPKI key")
    der_signature = private_key.sign(canonical_binding_bytes(binding), ec.ECDSA(hashes.SHA256()))
    r, s = utils.decode_dss_signature(der_signature)
    raw_signature = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    public_key.verify(der_signature, canonical_binding_bytes(binding), ec.ECDSA(hashes.SHA256()))
    return {"binding": binding, "signature": base64.b64encode(raw_signature).decode("ascii")}


def verify_record(record: dict[str, Any], *, expected_namespace: str,
                  highest_seen_revision: int, now: datetime | str | None = None) -> dict[str, Any]:
    _exact_keys(record, {"binding", "signature"}, "INVALID_RECORD")
    if (not isinstance(highest_seen_revision, int) or isinstance(highest_seen_revision, bool)
            or highest_seen_revision < -1 or highest_seen_revision > 2**53 - 1):
        _fail("INVALID_REVISION", "Caller must provide highest_seen_revision (use -1 when none has been seen)")
    binding = record["binding"]
    public_key = _validated_public_key(binding, expected_namespace, now)
    if binding["revision"] <= highest_seen_revision:
        _fail("STALE_REVISION", "Binding revision is not higher than the caller's highest-seen revision")
    signature = _decode_base64(record["signature"], "INVALID_SIGNATURE")
    if len(signature) != 64:
        _fail("INVALID_SIGNATURE", "ECDSA signature must be 64-byte IEEE-P1363")
    r = int.from_bytes(signature[:32], "big")
    s = int.from_bytes(signature[32:], "big")
    try:
        der_signature = utils.encode_dss_signature(r, s)
        public_key.verify(der_signature, canonical_binding_bytes(binding), ec.ECDSA(hashes.SHA256()))
    except (InvalidSignature, ValueError, TypeError):
        _fail("INVALID_SIGNATURE", "Binding signature verification failed")
    return {"binding": binding, "revoked": binding["revoked"]}
