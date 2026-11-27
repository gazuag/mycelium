"""SQLite-backed prototype for discovering signed transport bindings."""

from __future__ import annotations

import importlib.util
import json
import re
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Any


MAX_RECORD_BYTES = 16 * 1024
_FINGERPRINT_RE = re.compile(r"(?:[0-9a-f]{2}:){7}[0-9a-f]{2}\Z")


def _load_contract() -> tuple[type[ValueError], Any, Any, Any]:
    contract_path = (
        Path(__file__).resolve().parents[1]
        / "transport-binding-contract"
        / "transport_binding.py"
    )
    spec = importlib.util.spec_from_file_location(
        "_mycelium_transport_binding_contract", contract_path
    )
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to load binding contract from {contract_path}")
    contract = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(contract)
    return (
        contract.BindingError,
        contract.verify_record,
        contract.mycelium_fingerprint,
        contract.sign_binding,
    )


BindingError, verify_record, mycelium_fingerprint, sign_binding = _load_contract()


def _fail(code: str, message: str) -> None:
    raise BindingError(code, message)


def _serialize_record(record: Any) -> str:
    if not isinstance(record, dict):
        _fail("INVALID_RECORD", "Record must be an object")
    try:
        encoded = json.dumps(
            record,
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError):
        _fail("INVALID_RECORD", "Record must contain only valid JSON values")
    if len(encoded) > MAX_RECORD_BYTES:
        _fail("RECORD_TOO_LARGE", f"Record exceeds {MAX_RECORD_BYTES} bytes")
    return encoded.decode("utf-8")


def _validate_fingerprint(fingerprint: Any) -> str:
    if not isinstance(fingerprint, str) or not _FINGERPRINT_RE.fullmatch(fingerprint):
        _fail("INVALID_FINGERPRINT", "Fingerprint must be 8 lowercase hex bytes separated by colons")
    return fingerprint


class Registry:
    """A local SQLite registry; signed records remain the source of truth."""

    def __init__(self, database_path: str | Path):
        self._database_path = str(database_path)
        with closing(self._connect()) as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                connection.execute(
                    """
                    CREATE TABLE IF NOT EXISTS bindings (
                        namespace TEXT NOT NULL,
                        fingerprint TEXT NOT NULL,
                        peer_id TEXT NOT NULL,
                        public_key TEXT NOT NULL,
                        revision INTEGER NOT NULL,
                        record_json TEXT NOT NULL,
                        PRIMARY KEY (namespace, fingerprint, peer_id),
                        UNIQUE (namespace, peer_id)
                    )
                    """
                )
                columns = connection.execute(
                    "PRAGMA table_info(bindings)"
                ).fetchall()
                primary_key = [
                    row["name"]
                    for row in sorted(columns, key=lambda row: row["pk"])
                    if row["pk"]
                ]
                if primary_key != ["namespace", "fingerprint", "peer_id"]:
                    connection.execute(
                        """
                        CREATE TABLE bindings_migrating (
                            namespace TEXT NOT NULL,
                            fingerprint TEXT NOT NULL,
                            peer_id TEXT NOT NULL,
                            public_key TEXT NOT NULL,
                            revision INTEGER NOT NULL,
                            record_json TEXT NOT NULL,
                            PRIMARY KEY (namespace, fingerprint, peer_id),
                            UNIQUE (namespace, peer_id)
                        )
                        """
                    )
                    rows = connection.execute(
                        """
                        SELECT namespace, fingerprint, public_key, revision, record_json
                        FROM bindings
                        """
                    ).fetchall()
                    for row in rows:
                        try:
                            stored_record = json.loads(row["record_json"])
                            peer_id = stored_record["binding"]["peer_id"]
                        except (json.JSONDecodeError, KeyError, TypeError):
                            _fail(
                                "INVALID_RECORD",
                                "Stored record cannot be migrated to a device binding",
                            )
                        connection.execute(
                            """
                            INSERT INTO bindings_migrating
                                (namespace, fingerprint, peer_id, public_key, revision, record_json)
                            VALUES (?, ?, ?, ?, ?, ?)
                            """,
                            (
                                row["namespace"],
                                row["fingerprint"],
                                peer_id,
                                row["public_key"],
                                row["revision"],
                                row["record_json"],
                            ),
                        )
                    connection.execute("DROP TABLE bindings")
                    connection.execute(
                        "ALTER TABLE bindings_migrating RENAME TO bindings"
                    )
                connection.execute(
                    """
                    CREATE TRIGGER IF NOT EXISTS bindings_identity_key_insert
                    BEFORE INSERT ON bindings
                    WHEN EXISTS (
                        SELECT 1
                        FROM bindings
                        WHERE namespace = NEW.namespace
                          AND fingerprint = NEW.fingerprint
                          AND public_key != NEW.public_key
                    )
                    BEGIN
                        SELECT RAISE(ABORT, 'fingerprint public key mismatch');
                    END
                    """
                )
                connection.execute(
                    """
                    CREATE TRIGGER IF NOT EXISTS bindings_identity_key_update
                    BEFORE UPDATE OF namespace, fingerprint, public_key ON bindings
                    WHEN EXISTS (
                        SELECT 1
                        FROM bindings
                        WHERE namespace = NEW.namespace
                          AND fingerprint = NEW.fingerprint
                          AND public_key != NEW.public_key
                    )
                    BEGIN
                        SELECT RAISE(ABORT, 'fingerprint public key mismatch');
                    END
                    """
                )
                connection.commit()
            finally:
                if connection.in_transaction:
                    connection.rollback()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(
            self._database_path,
            timeout=10.0,
            isolation_level=None,
        )
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 10000")
        return connection

    def publish(
        self,
        namespace: str,
        record: dict[str, Any],
        now: datetime | str | None = None,
    ) -> int:
        """Verify and atomically store a strictly newer signed record."""
        record_json = _serialize_record(record)
        binding = record.get("binding")
        if not isinstance(binding, dict):
            _fail("INVALID_RECORD", "Record binding must be an object")
        fingerprint = _validate_fingerprint(binding.get("mycelium_fingerprint"))
        public_key = binding.get("mycelium_public_key")
        peer_id = binding.get("peer_id")

        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            try:
                current = connection.execute(
                    """
                    SELECT revision, public_key
                    FROM bindings
                    WHERE namespace = ? AND fingerprint = ? AND peer_id = ?
                    """,
                    (namespace, fingerprint, peer_id),
                ).fetchone()
                highest_revision = current["revision"] if current else -1
                verified = verify_record(
                    record,
                    expected_namespace=namespace,
                    highest_seen_revision=highest_revision,
                    now=now,
                )
                if current and current["public_key"] != public_key:
                    _fail(
                        "FINGERPRINT_MISMATCH",
                        "Fingerprint is already indexed to a different public key",
                    )

                identity_key = connection.execute(
                    """
                    SELECT public_key
                    FROM bindings
                    WHERE namespace = ? AND fingerprint = ? AND public_key != ?
                    """,
                    (namespace, fingerprint, public_key),
                ).fetchone()
                if identity_key:
                    _fail(
                        "FINGERPRINT_MISMATCH",
                        "Fingerprint is already indexed to a different public key",
                    )

                peer_claim = connection.execute(
                    """
                    SELECT fingerprint, public_key
                    FROM bindings
                    WHERE namespace = ? AND peer_id = ?
                    """,
                    (namespace, peer_id),
                ).fetchone()
                if peer_claim and (
                    peer_claim["fingerprint"] != fingerprint
                    or peer_claim["public_key"] != public_key
                ):
                    _fail(
                        "PEER_ID_COLLISION",
                        "Peer ID is already indexed to a different identity",
                    )

                revision = verified["binding"]["revision"]
                connection.execute(
                    """
                    INSERT INTO bindings
                        (namespace, fingerprint, peer_id, public_key, revision, record_json)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT (namespace, fingerprint, peer_id) DO UPDATE SET
                        public_key = excluded.public_key,
                        revision = excluded.revision,
                        record_json = excluded.record_json
                    WHERE excluded.revision > bindings.revision
                    """,
                    (
                        namespace,
                        fingerprint,
                        peer_id,
                        public_key,
                        revision,
                        record_json,
                    ),
                )
                connection.commit()
                return revision
            finally:
                if connection.in_transaction:
                    connection.rollback()
        finally:
            connection.close()

    def lookup_records(
        self,
        namespace: str,
        fingerprint: str,
        now: datetime | str | None = None,
    ) -> list[dict[str, Any]]:
        """Return verified, current latest records, including revocations."""
        fingerprint = _validate_fingerprint(fingerprint)
        connection = self._connect()
        try:
            rows = connection.execute(
                """
                SELECT peer_id, revision, public_key, record_json
                FROM bindings
                WHERE namespace = ? AND fingerprint = ?
                ORDER BY peer_id
                """,
                (namespace, fingerprint),
            ).fetchall()
        finally:
            connection.close()

        available = []
        for row in rows:
            try:
                record = json.loads(row["record_json"])
            except (json.JSONDecodeError, TypeError):
                _fail("INVALID_RECORD", "Stored record is not valid JSON")
            if not isinstance(record, dict):
                _fail("INVALID_RECORD", "Stored record must be an object")
            serialized = _serialize_record(record)
            if serialized != row["record_json"]:
                _fail(
                    "INVALID_RECORD",
                    "Stored record is not in the registry's canonical JSON form",
                )
            binding = record.get("binding")
            if (
                not isinstance(binding, dict)
                or binding.get("peer_id") != row["peer_id"]
                or binding.get("revision") != row["revision"]
                or binding.get("mycelium_fingerprint") != fingerprint
                or binding.get("mycelium_public_key") != row["public_key"]
            ):
                _fail(
                    "FINGERPRINT_MISMATCH",
                    "Stored record does not match its registry key index",
                )

            try:
                verify_record(
                    record,
                    expected_namespace=namespace,
                    highest_seen_revision=row["revision"] - 1,
                    now=now,
                )
            except BindingError as error:
                if error.code in {
                    "EXPIRED_OR_INVALID_LIFETIME",
                    "EXPIRED_ADDRESS_LEASE",
                }:
                    continue
                raise

            available.append(record)
        return available

    def lookup(
        self,
        namespace: str,
        fingerprint: str,
        now: datetime | str | None = None,
    ) -> list[dict[str, Any]]:
        """Return all verified, current, non-revoked device bindings."""
        return [
            record
            for record in self.lookup_records(namespace, fingerprint, now)
            if not record["binding"]["revoked"]
        ]
