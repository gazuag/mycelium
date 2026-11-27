"""Production transport-binding verification and SQLite registry."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils

DOMAIN = "mycelium.transport-binding"
SCHEMA_VERSION = 1
SIGNING_PREFIX = b"mycelium.transport-binding.v1\n"
MAX_BINDING_LIFETIME_SECONDS = 24 * 60 * 60
MAX_BINDINGS_PER_IDENTITY = 8
MAX_BINDINGS_PER_NAMESPACE = 50_000
MAX_BINDING_BYTES_PER_NAMESPACE = 64 * 1024 * 1024
MAX_BINDING_HEADS_PER_NAMESPACE = 100_000
MAX_RECORD_BYTES = 16 * 1024
MAX_REQUEST_BYTES = 32 * 1024
NAMESPACE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}\Z")
FINGERPRINT_RE = re.compile(r"(?:[0-9a-f]{2}:){7}[0-9a-f]{2}\Z")
REQUEST_ID_RE = re.compile(r"[\x20-\x7e]{1,128}\Z")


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


def fingerprint(public_key: str) -> str:
    try:
        digest = hashlib.sha256(re.sub(r"\s", "", public_key).encode("ascii")).digest()
    except (AttributeError, UnicodeEncodeError):
        _fail("INVALID_KEY", "Mycelium public key must be ASCII base64")
    return ":".join(f"{byte:02x}" for byte in digest[:8])


def _timestamp(value: Any, field: str) -> datetime:
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", value
    ):
        _fail("INVALID_TIMESTAMP", f"{field} must use YYYY-MM-DDTHH:mm:ssZ")
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        _fail("INVALID_TIMESTAMP", f"{field} is not a valid UTC timestamp")


def _coerce_now(now: datetime | str | None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if isinstance(now, str):
        return _timestamp(now, "now")
    if isinstance(now, datetime) and now.tzinfo is not None:
        return now.astimezone(timezone.utc)
    _fail("INVALID_TIMESTAMP", "now must be timezone-aware")


def verify_record(
    record: Any,
    *,
    expected_namespace: str,
    highest_seen_revision: int = -1,
    now: datetime | str | None = None,
) -> dict[str, Any]:
    if not isinstance(record, dict) or set(record) != {"binding", "signature"}:
        _fail("INVALID_RECORD", "Unexpected or missing record fields")
    binding = record["binding"]
    expected = {
        "domain", "schema_version", "network_namespace", "mycelium_public_key",
        "mycelium_fingerprint", "peer_id", "transport_key_type", "revision",
        "issued_at", "expires_at", "revoked", "address_leases",
    }
    if not isinstance(binding, dict) or set(binding) != expected:
        _fail("INVALID_RECORD", "Unexpected or missing binding fields")
    if binding["domain"] != DOMAIN or type(binding["schema_version"]) is not int or binding["schema_version"] != SCHEMA_VERSION:
        _fail("WRONG_VERSION", "Unsupported binding domain or schema version")
    namespace = binding["network_namespace"]
    if namespace != expected_namespace:
        _fail("WRONG_NAMESPACE", "Binding namespace does not match the request")
    if not isinstance(namespace, str) or not NAMESPACE_RE.fullmatch(namespace):
        _fail("INVALID_NAMESPACE", "Invalid binding namespace")
    peer_id = binding["peer_id"]
    if not isinstance(peer_id, str) or not re.fullmatch(r"[A-Za-z0-9]{1,128}", peer_id):
        _fail("INVALID_PEER_ID", "Invalid Peer ID")
    if not isinstance(binding["transport_key_type"], str) or not re.fullmatch(r"libp2p-[a-z0-9-]+", binding["transport_key_type"]):
        _fail("INVALID_RECORD", "Invalid transport key type")
    revision = binding["revision"]
    if type(revision) is not int or not 0 <= revision <= 2**53 - 1:
        _fail("INVALID_REVISION", "Revision must be a non-negative safe integer")
    if type(binding["revoked"]) is not bool:
        _fail("INVALID_RECORD", "revoked must be boolean")
    issued = _timestamp(binding["issued_at"], "issued_at")
    expires = _timestamp(binding["expires_at"], "expires_at")
    current = _coerce_now(now)
    if expires <= issued or (expires - issued).total_seconds() > MAX_BINDING_LIFETIME_SECONDS or issued > current or expires <= current:
        _fail("EXPIRED_OR_INVALID_LIFETIME", "Binding timestamps are invalid, expired, future-issued, or exceed the lifetime")
    leases = binding["address_leases"]
    if not isinstance(leases, list) or len(leases) > 8 or (binding["revoked"] and leases) or (not binding["revoked"] and not leases):
        _fail("INVALID_ADDRESS_LEASE", "Invalid address lease count for binding state")
    for lease in leases:
        if not isinstance(lease, dict) or set(lease) != {"type", "address", "expires_at"}:
            _fail("INVALID_ADDRESS_LEASE", "Invalid address lease fields")
        address = lease["address"]
        if lease["type"] != "multiaddr" or not isinstance(address, str) or len(address) > 2048 or not re.fullmatch(r"/[!-~]+/p2p/[A-Za-z0-9]+", address) or not address.endswith("/p2p/" + peer_id):
            _fail("PEER_ID_MISMATCH", "Each multiaddr must end in the binding Peer ID")
        lease_expires = _timestamp(lease["expires_at"], "lease expires_at")
        if lease_expires <= current or lease_expires <= issued or lease_expires > expires:
            _fail("EXPIRED_ADDRESS_LEASE", "Address lease is expired or outside binding lifetime")
    key_text = binding["mycelium_public_key"]
    key_der = _decode(re.sub(r"\s", "", key_text) if isinstance(key_text, str) else key_text, "INVALID_KEY")
    try:
        public_key = serialization.load_der_public_key(key_der)
    except (TypeError, ValueError, UnsupportedAlgorithm):
        _fail("INVALID_KEY", "Mycelium key is not a valid P-256 SPKI public key")
    if not isinstance(public_key, ec.EllipticCurvePublicKey) or not isinstance(public_key.curve, ec.SECP256R1):
        _fail("INVALID_KEY", "Mycelium key must be P-256")
    if binding["mycelium_fingerprint"] != fingerprint(key_text):
        _fail("FINGERPRINT_MISMATCH", "Fingerprint does not match public key")
    if type(highest_seen_revision) is not int or not -1 <= highest_seen_revision <= 2**53 - 1 or revision <= highest_seen_revision:
        _fail("STALE_REVISION", "Binding revision is not newer than the stored revision")
    signature = _decode(record["signature"], "INVALID_SIGNATURE")
    if len(signature) != 64:
        _fail("INVALID_SIGNATURE", "ECDSA signature must be 64-byte IEEE-P1363")
    try:
        der = utils.encode_dss_signature(int.from_bytes(signature[:32], "big"), int.from_bytes(signature[32:], "big"))
        public_key.verify(der, SIGNING_PREFIX + _canonical(binding).encode("utf-8"), ec.ECDSA(hashes.SHA256()))
    except (InvalidSignature, ValueError, TypeError):
        _fail("INVALID_SIGNATURE", "Binding signature verification failed")
    return {"binding": binding, "revoked": binding["revoked"]}


def _record_json(record: Any) -> str:
    try:
        encoded = json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
        _fail("INVALID_RECORD", "Record must contain valid JSON values")
    if len(encoded) > MAX_RECORD_BYTES:
        _fail("RECORD_TOO_LARGE", "Record exceeds the 16 KiB limit")
    return encoded.decode("utf-8")


class Registry:
    def __init__(self, db_path: str | Path, allowed_namespace: str | None = None):
        self.db_path = str(db_path)
        self.allowed_namespace = allowed_namespace
        with sqlite3.connect(self.db_path) as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS transport_bindings (
                    namespace TEXT NOT NULL,
                    fingerprint TEXT NOT NULL,
                    peer_id TEXT NOT NULL,
                    public_key TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    record_json TEXT NOT NULL,
                    expires_at TEXT NOT NULL DEFAULT '',
                    lease_expires_at TEXT NOT NULL DEFAULT '',
                    revoked INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (namespace, fingerprint, peer_id),
                    UNIQUE (namespace, peer_id)
                )
            """)
            binding_columns = {row[1] for row in db.execute("PRAGMA table_info(transport_bindings)")}
            if "expires_at" not in binding_columns:
                db.execute("ALTER TABLE transport_bindings ADD COLUMN expires_at TEXT NOT NULL DEFAULT ''")
            if "lease_expires_at" not in binding_columns:
                db.execute("ALTER TABLE transport_bindings ADD COLUMN lease_expires_at TEXT NOT NULL DEFAULT ''")
            if "revoked" not in binding_columns:
                db.execute("ALTER TABLE transport_bindings ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0")
            db.execute("CREATE INDEX IF NOT EXISTS idx_transport_bindings_identity ON transport_bindings(namespace, fingerprint)")
            db.execute("CREATE INDEX IF NOT EXISTS idx_transport_bindings_expiry ON transport_bindings(expires_at, lease_expires_at)")
            db.execute("""
                CREATE TABLE IF NOT EXISTS transport_binding_heads (
                    namespace TEXT NOT NULL,
                    fingerprint TEXT NOT NULL,
                    peer_id TEXT NOT NULL,
                    public_key TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    retain_until TEXT NOT NULL,
                    PRIMARY KEY (namespace, fingerprint, peer_id),
                    UNIQUE (namespace, peer_id)
                )
            """)
            db.execute("CREATE INDEX IF NOT EXISTS idx_transport_binding_heads_identity ON transport_binding_heads(namespace, fingerprint)")
            db.execute("""
                CREATE TRIGGER IF NOT EXISTS transport_binding_head_key_consistency
                BEFORE INSERT ON transport_binding_heads
                WHEN EXISTS (
                    SELECT 1 FROM transport_binding_heads
                    WHERE namespace = NEW.namespace AND fingerprint = NEW.fingerprint
                      AND public_key != NEW.public_key
                )
                BEGIN SELECT RAISE(ABORT, 'fingerprint public key mismatch'); END
            """)
            db.execute("""
                CREATE TRIGGER IF NOT EXISTS transport_binding_key_consistency
                BEFORE INSERT ON transport_bindings
                WHEN EXISTS (
                    SELECT 1 FROM transport_bindings
                    WHERE namespace = NEW.namespace AND fingerprint = NEW.fingerprint
                      AND public_key != NEW.public_key
                )
                BEGIN SELECT RAISE(ABORT, 'fingerprint public key mismatch'); END
            """)
            # Preserve anti-replay revision watermarks when upgrading an existing registry.
            for row_namespace, fp, peer_id, public_key, revision, record_json, stored_expiry, stored_lease_expiry in db.execute(
                "SELECT namespace, fingerprint, peer_id, public_key, revision, record_json, expires_at, lease_expires_at FROM transport_bindings"
            ).fetchall():
                try:
                    binding = json.loads(record_json)["binding"]
                    expires_at = binding["expires_at"]
                    _timestamp(expires_at, "expires_at")
                    leases = binding.get("address_leases", [])
                    lease_expires_at = min(lease["expires_at"] for lease in leases) if leases else expires_at
                    _timestamp(lease_expires_at, "lease_expires_at")
                    revoked = 1 if binding.get("revoked") is True else 0
                except (KeyError, TypeError, ValueError, json.JSONDecodeError):
                    # Invalid legacy rows are left with empty expiry metadata and pruned safely.
                    continue
                if not stored_expiry or not stored_lease_expiry:
                    db.execute(
                        "UPDATE transport_bindings SET expires_at=?, lease_expires_at=?, revoked=? WHERE namespace=? AND fingerprint=? AND peer_id=?",
                        (expires_at, lease_expires_at, revoked, row_namespace, fp, peer_id),
                    )
                db.execute(
                    "INSERT OR IGNORE INTO transport_binding_heads VALUES (?, ?, ?, ?, ?, ?)",
                    (row_namespace, fp, peer_id, public_key, revision, expires_at),
                )

    def _check_namespace(self, namespace: str) -> None:
        if self.allowed_namespace is not None and namespace != self.allowed_namespace:
            _fail("WRONG_NAMESPACE", "Namespace is not enabled on this discovery server")

    @staticmethod
    def _prune_expired_in_transaction(db: sqlite3.Connection, now: datetime | str | None = None) -> int:
        current_text = _coerce_now(now).strftime("%Y-%m-%dT%H:%M:%SZ")
        expired_bindings = db.execute(
            "DELETE FROM transport_bindings WHERE expires_at <= ? OR (revoked = 0 AND lease_expires_at <= ?)",
            (current_text, current_text),
        ).rowcount
        expired_heads = db.execute(
            "DELETE FROM transport_binding_heads WHERE retain_until <= ?",
            (current_text,),
        ).rowcount
        return expired_bindings + expired_heads

    def prune_expired(self, now: datetime | str | None = None) -> int:
        with sqlite3.connect(self.db_path, timeout=10, isolation_level=None) as db:
            db.execute("PRAGMA busy_timeout = 10000")
            db.execute("BEGIN IMMEDIATE")
            try:
                removed = self._prune_expired_in_transaction(db, now)
                db.commit()
                return removed
            except Exception:
                db.rollback()
                raise

    def publish(self, namespace: str, record: Any, now: datetime | str | None = None) -> int:
        self._check_namespace(namespace)
        serialized = _record_json(record)
        binding = record.get("binding") if isinstance(record, dict) else None
        if not isinstance(binding, dict):
            _fail("INVALID_RECORD", "Record binding must be an object")
        fp = binding.get("mycelium_fingerprint")
        peer_id = binding.get("peer_id")
        key = binding.get("mycelium_public_key")
        if not isinstance(fp, str) or not FINGERPRINT_RE.fullmatch(fp):
            _fail("INVALID_FINGERPRINT", "Fingerprint is invalid")
        if not isinstance(key, str) or not isinstance(peer_id, str):
            _fail("INVALID_RECORD", "Binding identity fields are invalid")
        with sqlite3.connect(self.db_path, timeout=10, isolation_level=None) as db:
            db.execute("PRAGMA busy_timeout = 10000")
            db.execute("BEGIN IMMEDIATE")
            try:
                self._prune_expired_in_transaction(db, now)
                head = db.execute(
                    "SELECT revision, public_key, retain_until FROM transport_binding_heads WHERE namespace=? AND fingerprint=? AND peer_id=?",
                    (namespace, fp, peer_id),
                ).fetchone()
                row = db.execute(
                    "SELECT record_json FROM transport_bindings WHERE namespace=? AND fingerprint=? AND peer_id=?",
                    (namespace, fp, peer_id),
                ).fetchone()
                verified = verify_record(record, expected_namespace=namespace, highest_seen_revision=head[0] if head else -1, now=now)
                if head and head[1] != key:
                    _fail("FINGERPRINT_MISMATCH", "Fingerprint is indexed to a different public key")
                identity_key = db.execute(
                    "SELECT public_key FROM transport_binding_heads WHERE namespace=? AND fingerprint=? LIMIT 1",
                    (namespace, fp),
                ).fetchone()
                if identity_key and identity_key[0] != key:
                    _fail("FINGERPRINT_MISMATCH", "Fingerprint is indexed to a different public key")
                identity_count = db.execute(
                    "SELECT COUNT(*) FROM transport_bindings WHERE namespace=? AND fingerprint=?",
                    (namespace, fp),
                ).fetchone()[0]
                if row is None and identity_count >= MAX_BINDINGS_PER_IDENTITY:
                    _fail("IDENTITY_BINDING_LIMIT", "Mycelium identity has reached its active transport-device limit")
                namespace_count, namespace_bytes = db.execute(
                    "SELECT COUNT(*), COALESCE(SUM(length(CAST(record_json AS BLOB))), 0) FROM transport_bindings WHERE namespace=?",
                    (namespace,),
                ).fetchone()
                if row is None and namespace_count >= MAX_BINDINGS_PER_NAMESPACE:
                    _fail("NAMESPACE_BINDING_LIMIT", "Discovery namespace has reached its transport-binding capacity")
                old_size = len(row[0].encode("utf-8")) if row else 0
                new_size = len(serialized.encode("utf-8"))
                if namespace_bytes - old_size + new_size > MAX_BINDING_BYTES_PER_NAMESPACE:
                    _fail("NAMESPACE_STORAGE_LIMIT", "Discovery namespace has reached its transport-binding storage limit")
                head_count = db.execute(
                    "SELECT COUNT(*) FROM transport_binding_heads WHERE namespace=?",
                    (namespace,),
                ).fetchone()[0]
                if head is None and head_count >= MAX_BINDING_HEADS_PER_NAMESPACE:
                    _fail("NAMESPACE_HEAD_LIMIT", "Discovery namespace has reached its transport identity history limit")
                collision = db.execute(
                    "SELECT fingerprint, public_key FROM transport_binding_heads WHERE namespace=? AND peer_id=?",
                    (namespace, peer_id),
                ).fetchone()
                if collision and collision != (fp, key):
                    _fail("PEER_ID_COLLISION", "Peer ID is already bound to another identity")
                retain_until = max(
                    _timestamp(head[2], "retain_until") if head else datetime.min.replace(tzinfo=timezone.utc),
                    _timestamp(verified["binding"]["expires_at"], "expires_at"),
                ).strftime("%Y-%m-%dT%H:%M:%SZ")
                db.execute("""
                    INSERT INTO transport_binding_heads VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(namespace, fingerprint, peer_id) DO UPDATE SET
                    public_key=excluded.public_key, revision=excluded.revision,
                    retain_until=excluded.retain_until
                """, (namespace, fp, peer_id, key, verified["binding"]["revision"], retain_until))
                verified_binding = verified["binding"]
                lease_expiries = [lease["expires_at"] for lease in verified_binding["address_leases"]]
                lease_expires_at = min(lease_expiries) if lease_expiries else verified_binding["expires_at"]
                db.execute("""
                    INSERT INTO transport_bindings (
                        namespace, fingerprint, peer_id, public_key, revision, record_json,
                        expires_at, lease_expires_at, revoked
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(namespace, fingerprint, peer_id) DO UPDATE SET
                    public_key=excluded.public_key, revision=excluded.revision, record_json=excluded.record_json,
                    expires_at=excluded.expires_at, lease_expires_at=excluded.lease_expires_at,
                    revoked=excluded.revoked
                """, (
                    namespace, fp, peer_id, key, verified_binding["revision"], serialized,
                    verified_binding["expires_at"], lease_expires_at, 1 if verified_binding["revoked"] else 0,
                ))
                db.commit()
                return verified["binding"]["revision"]
            except Exception:
                db.rollback()
                raise

    def lookup_records(self, namespace: str, fp: str, now: datetime | str | None = None) -> list[dict[str, Any]]:
        self._check_namespace(namespace)
        if not isinstance(fp, str) or not FINGERPRINT_RE.fullmatch(fp):
            _fail("INVALID_FINGERPRINT", "Fingerprint is invalid")
        with sqlite3.connect(self.db_path) as db:
            rows = db.execute(
                "SELECT peer_id, public_key, revision, record_json FROM transport_bindings WHERE namespace=? AND fingerprint=? ORDER BY peer_id",
                (namespace, fp),
            ).fetchall()
        records = []
        for peer_id, key, revision, raw in rows:
            record = json.loads(raw)
            binding = record.get("binding", {})
            if binding.get("peer_id") != peer_id or binding.get("revision") != revision or binding.get("mycelium_fingerprint") != fp or binding.get("mycelium_public_key") != key:
                _fail("INVALID_RECORD", "Stored record does not match its registry index")
            try:
                verify_record(record, expected_namespace=namespace, highest_seen_revision=revision - 1, now=now)
            except BindingError as error:
                if error.code in {"EXPIRED_OR_INVALID_LIFETIME", "EXPIRED_ADDRESS_LEASE"}:
                    continue
                raise
            records.append(record)
        return records


SAFE_ERRORS = {
    "INVALID_REQUEST": "Request shape or field values are invalid",
    "REQUEST_TOO_LARGE": "Serialized request exceeds the size limit",
    "INVALID_NAMESPACE": "Namespace is invalid",
    "INVALID_FINGERPRINT": "Fingerprint is invalid",
    "INVALID_REQUEST_ID": "Request ID is invalid",
    "INVALID_RECORD": "Binding record is invalid",
    "INVALID_KEY": "Binding public key is invalid",
    "FINGERPRINT_MISMATCH": "Binding fingerprint does not match its public key",
    "INVALID_PEER_ID": "Peer ID is invalid",
    "INVALID_REVISION": "Binding revision is invalid",
    "WRONG_VERSION": "Binding version is unsupported",
    "RECORD_TOO_LARGE": "Record exceeds the size limit",
    "STALE_REVISION": "Record revision is not newer than the stored revision",
    "WRONG_NAMESPACE": "Record namespace does not match the request",
    "PEER_ID_COLLISION": "Peer ID is already bound to another identity",
    "IDENTITY_BINDING_LIMIT": "Identity has reached its transport-device limit",
    "NAMESPACE_BINDING_LIMIT": "Discovery namespace has reached its binding capacity",
    "NAMESPACE_STORAGE_LIMIT": "Discovery namespace has reached its binding storage limit",
    "NAMESPACE_HEAD_LIMIT": "Discovery namespace has reached its transport identity history limit",
    "PEER_ID_MISMATCH": "Address lease does not match its Peer ID",
    "INVALID_SIGNATURE": "Record signature is invalid",
    "INVALID_TIMESTAMP": "Binding timestamps are invalid",
    "EXPIRED_OR_INVALID_LIFETIME": "Binding lifetime is invalid or expired",
    "INVALID_ADDRESS_LEASE": "Address lease is invalid",
    "EXPIRED_ADDRESS_LEASE": "Address lease is expired",
    "INTERNAL_ERROR": "Request could not be processed",
}


def handle_request(registry: Registry, message: Any, now: datetime | str | None = None) -> dict[str, Any]:
    request_id = message.get("request_id") if isinstance(message, dict) else None
    try:
        try:
            size = len(json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode("utf-8"))
        except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
            _fail("INVALID_REQUEST", "Request is not valid JSON")
        if size > MAX_REQUEST_BYTES:
            _fail("REQUEST_TOO_LARGE", "Request exceeds size limit")
        if not isinstance(message, dict):
            _fail("INVALID_REQUEST", "Request must be an object")
        kind = message.get("type")
        required = {"type", "request_id", "namespace", "record"} if kind == "TRANSPORT_BINDING_PUBLISH" else {"type", "request_id", "namespace", "fingerprint"} if kind == "TRANSPORT_BINDING_GET" else None
        if required is None or set(message) != required:
            _fail("INVALID_REQUEST", "Unsupported request type or fields")
        request_id = message["request_id"]
        namespace = message["namespace"]
        if not isinstance(request_id, str) or not REQUEST_ID_RE.fullmatch(request_id):
            _fail("INVALID_REQUEST_ID", "Invalid request ID")
        if not isinstance(namespace, str) or not NAMESPACE_RE.fullmatch(namespace):
            _fail("INVALID_NAMESPACE", "Invalid namespace")
        if kind == "TRANSPORT_BINDING_PUBLISH":
            revision = registry.publish(namespace, message["record"], now)
            return {"type": "TRANSPORT_BINDING_RESULT", "request_id": request_id, "ok": True, "revision": revision}
        records = registry.lookup_records(namespace, message["fingerprint"], now)
        return {"type": "TRANSPORT_BINDING_RESULT", "request_id": request_id, "ok": True, "records": records}
    except BindingError as error:
        code = error.code if error.code in SAFE_ERRORS else "INVALID_REQUEST"
        return {"type": "TRANSPORT_BINDING_RESULT", "request_id": request_id if isinstance(request_id, str) and REQUEST_ID_RE.fullmatch(request_id) else None, "ok": False, "error": {"code": code, "message": SAFE_ERRORS.get(code, "Record could not be processed")}}
    except (sqlite3.Error, ValueError, TypeError):
        return {"type": "TRANSPORT_BINDING_RESULT", "request_id": request_id if isinstance(request_id, str) and REQUEST_ID_RE.fullmatch(request_id) else None, "ok": False, "error": {"code": "INTERNAL_ERROR", "message": SAFE_ERRORS["INTERNAL_ERROR"]}}
