"""Bounded typed protocol handlers and client cache for binding records."""

from __future__ import annotations

import json
import re
from copy import deepcopy
from datetime import datetime
from typing import Any

from transport_binding_discovery import (
    BindingError,
    Registry,
    verify_record,
)


MAX_REQUEST_BYTES = 32 * 1024
_NAMESPACE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}\Z")
_FINGERPRINT_RE = re.compile(r"(?:[0-9a-f]{2}:){7}[0-9a-f]{2}\Z")
_REQUEST_ID_RE = re.compile(r"[\x20-\x7e]{1,128}\Z")
_SAFE_ERROR_MESSAGES = {
    "INVALID_REQUEST": "Request shape or field values are invalid",
    "REQUEST_TOO_LARGE": "Serialized request exceeds the size limit",
    "INVALID_NAMESPACE": "Namespace is invalid",
    "INVALID_FINGERPRINT": "Fingerprint is invalid",
    "INVALID_REQUEST_ID": "Request ID is invalid",
    "INVALID_RECORD": "Record is invalid",
    "STALE_REVISION": "Record revision is not newer than the stored revision",
    "WRONG_NAMESPACE": "Record namespace does not match the request",
    "FINGERPRINT_MISMATCH": "Record identity does not match the requested fingerprint",
    "PEER_ID_COLLISION": "Peer ID is already bound to another identity",
    "INVALID_SIGNATURE": "Record signature is invalid",
    "INTERNAL_ERROR": "Request could not be processed",
}


def _error(request_id: Any, code: str) -> dict[str, Any]:
    if not isinstance(request_id, str) or not _REQUEST_ID_RE.fullmatch(request_id):
        request_id = None
    return {
        "type": "TRANSPORT_BINDING_RESULT",
        "request_id": request_id,
        "ok": False,
        "error": {
            "code": code,
            "message": _SAFE_ERROR_MESSAGES.get(
                code, "Record could not be processed"
            ),
        },
    }


def _request_size(message: Any) -> int:
    try:
        encoded = json.dumps(
            message,
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
        raise BindingError("INVALID_REQUEST", "Request is not valid JSON")
    return len(encoded)


def _validate_namespace(namespace: Any) -> str:
    if not isinstance(namespace, str) or not _NAMESPACE_RE.fullmatch(namespace):
        raise BindingError("INVALID_NAMESPACE", "Invalid namespace")
    return namespace


def _validate_fingerprint(fingerprint: Any) -> str:
    if not isinstance(fingerprint, str) or not _FINGERPRINT_RE.fullmatch(
        fingerprint
    ):
        raise BindingError("INVALID_FINGERPRINT", "Invalid fingerprint")
    return fingerprint


def handle_request(
    registry: Registry,
    message: Any,
    now: datetime | str | None = None,
) -> dict[str, Any]:
    """Handle one publish/get request and return a safe typed result."""
    request_id = message.get("request_id") if isinstance(message, dict) else None
    try:
        if _request_size(message) > MAX_REQUEST_BYTES:
            raise BindingError("REQUEST_TOO_LARGE", "Request exceeds size limit")
        if not isinstance(message, dict):
            raise BindingError("INVALID_REQUEST", "Request must be an object")

        message_type = message.get("type")
        if message_type == "TRANSPORT_BINDING_PUBLISH":
            expected_fields = {"type", "request_id", "namespace", "record"}
        elif message_type == "TRANSPORT_BINDING_GET":
            expected_fields = {"type", "request_id", "namespace", "fingerprint"}
        else:
            raise BindingError("INVALID_REQUEST", "Unsupported request type")

        if set(message) != expected_fields:
            raise BindingError("INVALID_REQUEST", "Unexpected request fields")
        request_id = message["request_id"]
        if not isinstance(request_id, str) or not _REQUEST_ID_RE.fullmatch(
            request_id
        ):
            raise BindingError("INVALID_REQUEST_ID", "Invalid request ID")
        namespace = _validate_namespace(message["namespace"])

        if message_type == "TRANSPORT_BINDING_PUBLISH":
            if not isinstance(message["record"], dict):
                raise BindingError("INVALID_RECORD", "Record must be an object")
            revision = registry.publish(namespace, message["record"], now)
            return {
                "type": "TRANSPORT_BINDING_RESULT",
                "request_id": request_id,
                "ok": True,
                "revision": revision,
            }

        fingerprint = _validate_fingerprint(message["fingerprint"])
        records = registry.lookup_records(namespace, fingerprint, now)
        return {
            "type": "TRANSPORT_BINDING_RESULT",
            "request_id": request_id,
            "ok": True,
            "records": records,
        }
    except BindingError as error:
        code = error.code
        if code not in _SAFE_ERROR_MESSAGES:
            code = "INVALID_RECORD"
        return _error(request_id, code)
    except Exception:
        return _error(request_id, "INTERNAL_ERROR")


class BindingCache:
    """In-memory client cache; persist highest revisions in production."""

    def __init__(self, namespace: str, fingerprint: str):
        self.namespace = _validate_namespace(namespace)
        self.fingerprint = _validate_fingerprint(fingerprint)
        self._records: dict[str, dict[str, Any]] = {}
        self._highest_revisions: dict[str, int] = {}

    @property
    def dialable_records(self) -> list[dict[str, Any]]:
        return [
            deepcopy(self._records[peer_id]) for peer_id in sorted(self._records)
        ]

    @property
    def highest_revisions(self) -> dict[str, int]:
        return dict(self._highest_revisions)

    def highest_revision(self, peer_id: str) -> int | None:
        return self._highest_revisions.get(peer_id)

    def apply_records(
        self,
        records: Any,
        now: datetime | str | None = None,
    ) -> None:
        """Verify and atomically apply a batch of newer device records."""
        if not isinstance(records, list):
            raise BindingError("INVALID_RECORD", "Records must be an array")

        staged: list[tuple[str, int, dict[str, Any], bool]] = []
        seen_peer_ids: set[str] = set()
        for record in records:
            if not isinstance(record, dict):
                raise BindingError("INVALID_RECORD", "Record must be an object")
            binding = record.get("binding")
            if not isinstance(binding, dict):
                raise BindingError("INVALID_RECORD", "Record binding must be an object")

            if binding.get("network_namespace") != self.namespace:
                raise BindingError("WRONG_NAMESPACE", "Record namespace mismatch")
            if binding.get("mycelium_fingerprint") != self.fingerprint:
                raise BindingError(
                    "FINGERPRINT_MISMATCH", "Record fingerprint mismatch"
                )
            peer_id = binding.get("peer_id")
            if not isinstance(peer_id, str):
                raise BindingError("INVALID_PEER_ID", "Invalid Peer ID")
            if peer_id in seen_peer_ids:
                raise BindingError("DUPLICATE_PEER_ID", "Duplicate Peer ID in batch")
            seen_peer_ids.add(peer_id)

            highest_revision = self._highest_revisions.get(peer_id, -1)
            verified = verify_record(
                record,
                expected_namespace=self.namespace,
                highest_seen_revision=highest_revision,
                now=now,
            )
            revision = verified["binding"]["revision"]
            serialized = json.dumps(
                record,
                ensure_ascii=False,
                allow_nan=False,
                separators=(",", ":"),
            )
            safe_record = json.loads(serialized)
            staged.append(
                (peer_id, revision, safe_record, verified["revoked"])
            )

        for peer_id, revision, record, revoked in staged:
            self._highest_revisions[peer_id] = revision
            if revoked:
                self._records.pop(peer_id, None)
            else:
                self._records[peer_id] = record
