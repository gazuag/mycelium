"""Independent HTTPS bootstrap sources and release-signed seed lists for Python peers.

This module only discovers and verifies signed transport-binding records. It does
not establish sessions, trust source operators, or change the default transport.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import json
import logging
import re
import urllib.error
import urllib.parse
import urllib.request
from copy import deepcopy
from datetime import datetime, timezone
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils

from .transport_binding import BindingCache, BindingError, verify_record

ROOT_PUBLIC_KEY_BASE64_SPKI = (
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaPiBREc8wMoLkj7SqkBnrZY42Tug5vPPH7x+q4UzZ2301XhbCxJMQL7ZW4H1w7bfGAQNBExP6N75biarRElV3w=="
)
ROOT_FINGERPRINT = "f107c3b1361df648d47549f866e40d8f2541344b6b061c35e1eb2f9af145cc6d"
SEED_DOMAIN = "mycelium.bootstrap-seed-list"
MANIFEST_DOMAIN = "mycelium.bootstrap-release-key-manifest"
MAX_SOURCES = 16
MAX_URL_LENGTH = 2048
MAX_RESPONSE_BYTES = 64 * 1024
MAX_RECORDS = 128
MAX_NAMESPACE_CACHE_RECORDS = 512
MAX_CONCURRENCY = 4
TIMEOUT_SECONDS = 15
MAX_MANIFEST_LIFETIME_SECONDS = 90 * 24 * 60 * 60
MAX_RELEASE_KEY_LIFETIME_SECONDS = 30 * 24 * 60 * 60
MAX_SEED_LIFETIME_SECONDS = 30 * 24 * 60 * 60
UTC_FORMAT = "%Y-%m-%dT%H:%M:%SZ"


class BootstrapError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _fail(code: str, message: str) -> None:
    raise BootstrapError(code, message)


def canonical_json(value: Any) -> str:
    if isinstance(value, str):
        try:
            value.encode("utf-8", errors="strict")
        except UnicodeEncodeError:
            _fail("INVALID_CANONICAL_JSON", "String contains invalid Unicode")
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if value is None or isinstance(value, bool):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, int) and not isinstance(value, bool):
        if abs(value) > 2**53 - 1:
            _fail("INVALID_CANONICAL_JSON", "Integer exceeds the safe JSON range")
        return str(value)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict) and all(isinstance(key, str) for key in value):
        try:
            for key in value:
                key.encode("utf-8", errors="strict")
        except UnicodeEncodeError:
            _fail("INVALID_CANONICAL_JSON", "Object key contains invalid Unicode")
        return "{" + ",".join(
            json.dumps(key, ensure_ascii=False) + ":" + canonical_json(value[key])
            for key in sorted(value)
        ) + "}"
    _fail("INVALID_CANONICAL_JSON", "Unsupported JSON value")


def _exact_keys(value: Any, expected: set[str], code: str) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != expected:
        _fail(code, "Unexpected or missing fields")
    return value


def _decode_b64(value: Any, code: str, maximum: int = 4096) -> bytes:
    if not isinstance(value, str) or len(value) > maximum:
        _fail(code, "Invalid or oversized base64 value")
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
        parsed = datetime.strptime(value, UTC_FORMAT).replace(tzinfo=timezone.utc)
    except ValueError:
        _fail("INVALID_TIMESTAMP", f"{field} is not valid UTC")
    if parsed.strftime(UTC_FORMAT) != value:
        _fail("INVALID_TIMESTAMP", f"{field} is not canonical UTC")
    return parsed


def _verify_p1363(public_key: Any, message: bytes, signature_b64: Any, code: str) -> None:
    signature = _decode_b64(signature_b64, code, 256)
    if len(signature) != 64:
        _fail(code, "P-256 signature must be 64-byte IEEE-P1363")
    der = utils.encode_dss_signature(
        int.from_bytes(signature[:32], "big"),
        int.from_bytes(signature[32:], "big"),
    )
    try:
        public_key.verify(der, message, ec.ECDSA(hashes.SHA256()))
    except (InvalidSignature, ValueError, TypeError):
        _fail(code, "Signature verification failed")


def verify_release_key_manifest(
    value: Any,
    *,
    namespace: str,
    root_public_key_base64_spki: str = ROOT_PUBLIC_KEY_BASE64_SPKI,
    minimum_sequence: int | None = None,
    now: datetime | None = None,
) -> tuple[list[str], int, str]:
    manifest = _exact_keys(value, {
        "domain", "schema_version", "network_namespace", "sequence",
        "issued_at", "expires_at", "keys", "signature",
    }, "INVALID_RELEASE_KEY_MANIFEST")
    if manifest["domain"] != MANIFEST_DOMAIN or type(manifest["schema_version"]) is not int or manifest["schema_version"] != 1:
        _fail("INVALID_RELEASE_KEY_MANIFEST", "Unsupported release-key manifest")
    if manifest["network_namespace"] != namespace:
        _fail("WRONG_RELEASE_KEY_NAMESPACE", "Manifest namespace does not match")
    sequence = manifest["sequence"]
    if type(sequence) is not int or not 0 <= sequence <= 2**53 - 1:
        _fail("INVALID_RELEASE_KEY_MANIFEST", "Invalid manifest sequence")
    if minimum_sequence is not None and (type(minimum_sequence) is not int or minimum_sequence < 0):
        _fail("INVALID_CONFIG", "Invalid minimum manifest sequence")
    if minimum_sequence is not None and sequence < minimum_sequence:
        _fail("RELEASE_KEY_MANIFEST_TOO_OLD", "Manifest is below the configured sequence")
    current = now or datetime.now(timezone.utc)
    issued = _timestamp(manifest["issued_at"], "issued_at")
    expires = _timestamp(manifest["expires_at"], "expires_at")
    if expires <= issued or issued > current or expires <= current or (expires - issued).total_seconds() > MAX_MANIFEST_LIFETIME_SECONDS:
        _fail("INVALID_RELEASE_KEY_MANIFEST", "Manifest is expired or has an invalid lifetime")

    root_der = _decode_b64(root_public_key_base64_spki, "INVALID_ROOT_KEY", 1024)
    if root_public_key_base64_spki == ROOT_PUBLIC_KEY_BASE64_SPKI and hashlib.sha256(root_der).hexdigest() != ROOT_FINGERPRINT:
        _fail("ROOT_KEY_FINGERPRINT_MISMATCH", "Pinned root key fingerprint does not match")
    try:
        root_key = serialization.load_der_public_key(root_der)
    except (TypeError, ValueError):
        _fail("INVALID_ROOT_KEY", "Invalid root public key")
    if not isinstance(root_key, ec.EllipticCurvePublicKey) or not isinstance(root_key.curve, ec.SECP256R1):
        _fail("INVALID_ROOT_KEY", "Root key must be P-256")

    entries = manifest["keys"]
    if not isinstance(entries, list) or not 1 <= len(entries) <= 8:
        _fail("INVALID_RELEASE_KEY_MANIFEST", "Invalid release key count")
    active: list[str] = []
    seen: set[str] = set()
    normalized_entries = []
    for item in entries:
        entry = _exact_keys(item, {"key_id", "public_key_spki", "not_before", "expires_at"}, "INVALID_RELEASE_KEY_MANIFEST")
        key_der = _decode_b64(entry["public_key_spki"], "INVALID_RELEASE_KEY_MANIFEST", 1024)
        key_id = hashlib.sha256(key_der).hexdigest()
        if entry["key_id"] != key_id or key_id in seen:
            _fail("INVALID_RELEASE_KEY_MANIFEST", "Release key ID mismatch or duplicate")
        seen.add(key_id)
        try:
            key = serialization.load_der_public_key(key_der)
        except (TypeError, ValueError):
            _fail("INVALID_RELEASE_KEY_MANIFEST", "Invalid release public key")
        if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
            _fail("INVALID_RELEASE_KEY_MANIFEST", "Release key must be P-256")
        not_before = _timestamp(entry["not_before"], "key.not_before")
        key_expires = _timestamp(entry["expires_at"], "key.expires_at")
        if (not_before < issued or key_expires > expires or key_expires <= not_before
                or (key_expires - not_before).total_seconds() > MAX_RELEASE_KEY_LIFETIME_SECONDS):
            _fail("INVALID_RELEASE_KEY_MANIFEST", "Release key validity period is invalid")
        if not_before <= current < key_expires:
            active.append(entry["public_key_spki"])
        normalized_entries.append(entry)
    payload = {key: manifest[key] for key in (
        "domain", "schema_version", "network_namespace", "sequence", "issued_at", "expires_at", "keys"
    )}
    signing = (MANIFEST_DOMAIN + ".v1\n" + canonical_json(payload)).encode("utf-8")
    _verify_p1363(root_key, signing, manifest["signature"], "INVALID_RELEASE_KEY_MANIFEST_SIGNATURE")
    if not active:
        _fail("NO_ACTIVE_RELEASE_KEYS", "Manifest contains no active release key")
    digest = hashlib.sha256(signing).hexdigest()
    return active, sequence, digest


def verify_seed_artifact(
    value: Any,
    *,
    namespace: str,
    trusted_public_keys_base64_spki: list[str],
    minimum_sequence: int | None = None,
    now: datetime | None = None,
) -> tuple[list[dict[str, Any]], int, str]:
    seed = _exact_keys(value, {
        "domain", "schema_version", "network_namespace", "sequence",
        "issued_at", "expires_at", "records", "signature",
    }, "INVALID_SEED_SCHEMA")
    if seed["domain"] != SEED_DOMAIN or type(seed["schema_version"]) is not int or seed["schema_version"] != 1:
        _fail("INVALID_SEED_SCHEMA", "Unsupported seed artifact")
    if seed["network_namespace"] != namespace:
        _fail("WRONG_SEED_NAMESPACE", "Seed namespace does not match")
    sequence = seed["sequence"]
    if type(sequence) is not int or not 0 <= sequence <= 2**53 - 1:
        _fail("INVALID_SEED_SEQUENCE", "Invalid seed sequence")
    if minimum_sequence is not None and (type(minimum_sequence) is not int or minimum_sequence < 0):
        _fail("INVALID_CONFIG", "Invalid minimum seed sequence")
    if minimum_sequence is not None and sequence < minimum_sequence:
        _fail("SEED_TOO_OLD", "Seed is below the configured sequence")
    current = now or datetime.now(timezone.utc)
    issued = _timestamp(seed["issued_at"], "issued_at")
    expires = _timestamp(seed["expires_at"], "expires_at")
    if expires <= issued or issued > current or expires <= current or (expires - issued).total_seconds() > MAX_SEED_LIFETIME_SECONDS:
        _fail("SEED_EXPIRED_OR_INVALID_LIFETIME", "Seed is expired or has an invalid lifetime")
    records = seed["records"]
    if not isinstance(records, list) or len(records) > MAX_RECORDS:
        _fail("INVALID_SEED_RECORD_COUNT", "Seed record count exceeds the cap")
    payload = {key: seed[key] for key in (
        "domain", "schema_version", "network_namespace", "sequence", "issued_at", "expires_at", "records"
    )}
    signing = (SEED_DOMAIN + ".v1\n" + canonical_json(payload)).encode("utf-8")
    valid = False
    for encoded_key in trusted_public_keys_base64_spki:
        try:
            key_der = _decode_b64(encoded_key, "INVALID_SEED_SIGNATURE", 1024)
            key = serialization.load_der_public_key(key_der)
            if isinstance(key, ec.EllipticCurvePublicKey) and isinstance(key.curve, ec.SECP256R1):
                _verify_p1363(key, signing, seed["signature"], "INVALID_SEED_SIGNATURE")
                valid = True
                break
        except (BootstrapError, TypeError, ValueError):
            continue
    if not valid:
        _fail("INVALID_SEED_SIGNATURE", "Seed signature did not match an authorized release key")
    return records, sequence, hashlib.sha256(signing).hexdigest()


def _validate_url(value: str, allow_http: bool) -> str:
    if not isinstance(value, str) or not 1 <= len(value) <= MAX_URL_LENGTH:
        _fail("INVALID_SOURCE_URL", "Bootstrap URL is missing or oversized")
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme != "https" and not (allow_http and parsed.scheme == "http"):
        _fail("INVALID_SOURCE_URL", "Bootstrap URL must use HTTPS")
    if not parsed.hostname or parsed.username or parsed.password or parsed.fragment:
        _fail("INVALID_SOURCE_URL", "Bootstrap URL contains invalid authority or fragment")
    return value


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        # Bootstrap URLs are operator-configured; silently following redirects
        # would let a source downgrade TLS or redirect a peer to an unintended host.
        return None


def _fetch_bytes_sync(url: str, timeout: float, maximum: int, allow_http: bool) -> bytes:
    request = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "Mycelium-Python-Peer/1"})
    opener = urllib.request.build_opener(_NoRedirectHandler())
    try:
        with opener.open(request, timeout=timeout) as response:
            final_url = response.geturl()
            _validate_url(final_url, allow_http)
            content_length = response.headers.get("Content-Length")
            if content_length and content_length.isdigit() and int(content_length) > maximum:
                _fail("RESPONSE_TOO_LARGE", "Bootstrap response exceeds byte cap")
            data = response.read(maximum + 1)
    except urllib.error.HTTPError as error:
        _fail("SOURCE_HTTP_ERROR", f"Bootstrap source returned HTTP {error.code}")
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        _fail("SOURCE_FETCH_FAILED", str(error)[:200])
    if len(data) > maximum:
        _fail("RESPONSE_TOO_LARGE", "Bootstrap response exceeds byte cap")
    return data


async def _fetch_json(url: str, timeout: float, maximum: int, allow_http: bool) -> Any:
    raw = await asyncio.wait_for(asyncio.to_thread(_fetch_bytes_sync, url, timeout, maximum, allow_http), timeout=timeout + 1)
    try:
        return json.loads(raw.decode("utf-8", errors="strict"), parse_constant=lambda _: _fail("INVALID_RESPONSE", "Non-finite JSON value"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        _fail("INVALID_RESPONSE", "Bootstrap response is not valid UTF-8 JSON")


def _merge_records(records: list[Any]) -> tuple[list[dict[str, Any]], set[tuple[str, str]]]:
    by_revision: dict[tuple[str, str, int], dict[str, Any]] = {}
    conflicts: set[tuple[str, str]] = set()
    for record in records:
        if not isinstance(record, dict) or not isinstance(record.get("binding"), dict):
            continue
        binding = record["binding"]
        fingerprint = binding.get("mycelium_fingerprint")
        peer_id = binding.get("peer_id")
        revision = binding.get("revision")
        if not isinstance(fingerprint, str) or not isinstance(peer_id, str) or type(revision) is not int:
            continue
        identity = (fingerprint, peer_id)
        key = (*identity, revision)
        try:
            canonical = canonical_json(record)
        except BootstrapError:
            continue
        known = by_revision.get(key)
        if known is not None and canonical_json(known) != canonical:
            conflicts.add(identity)
        else:
            by_revision[key] = record
    highest: dict[tuple[str, str], dict[str, Any]] = {}
    for record in by_revision.values():
        binding = record["binding"]
        identity = (binding["mycelium_fingerprint"], binding["peer_id"])
        if identity in conflicts:
            continue
        known = highest.get(identity)
        if known is None or binding["revision"] > known["binding"]["revision"]:
            highest[identity] = record
        elif binding["revision"] == known["binding"]["revision"] and canonical_json(record) != canonical_json(known):
            conflicts.add(identity)
    return (
        [record for identity, record in sorted(highest.items()) if identity not in conflicts],
        conflicts,
    )


def _verify_candidate_records(
    records: list[Any], namespace: str, now: datetime
) -> tuple[list[dict[str, Any]], int]:
    verified_records: list[dict[str, Any]] = []
    rejected = 0
    for record in records:
        if not isinstance(record, dict) or not isinstance(record.get("binding"), dict):
            rejected += 1
            continue
        fingerprint = record["binding"].get("mycelium_fingerprint")
        if not isinstance(fingerprint, str):
            rejected += 1
            continue
        try:
            verify_record(
                record, namespace=namespace, fingerprint=fingerprint,
                highest_revision=-1, now=now,
            )
        except (BindingError, TypeError, ValueError):
            rejected += 1
            continue
        verified_records.append(record)
    return verified_records, rejected


def load_namespace_cache(store: Any, namespace: str, now: datetime | None = None) -> list[dict[str, Any]]:
    rows = store.get_transport_binding_records_for_namespace(namespace, MAX_NAMESPACE_CACHE_RECORDS)
    grouped: dict[str, list[tuple[str, int, str]]] = {}
    for fingerprint, peer_id, revision, record_json in rows:
        grouped.setdefault(fingerprint, []).append((peer_id, revision, record_json))
    result = []
    for fingerprint, entries in grouped.items():
        for peer_id, revision, record_json in entries:
            try:
                record = json.loads(record_json)
                if (not isinstance(record, dict) or not isinstance(record.get("binding"), dict)
                        or record["binding"].get("peer_id") != peer_id
                        or record["binding"].get("revision") != revision):
                    continue
                verified = verify_record(
                    record, namespace=namespace, fingerprint=fingerprint,
                    highest_revision=revision - 1, now=now,
                )
                if not verified["revoked"]:
                    result.append(deepcopy(record))
            except (BindingError, json.JSONDecodeError, TypeError, ValueError) as error:
                logging.debug("Skipping invalid cached bootstrap binding %s/%s: %s", fingerprint, peer_id, error)
    return result


async def fetch_bootstrap_sources(
    *,
    namespace: str,
    store: Any,
    endpoints: tuple[str, ...] | list[str] = (),
    seed_mirrors: tuple[str, ...] | list[str] = (),
    release_key_manifest: Any = None,
    root_public_key_base64_spki: str = ROOT_PUBLIC_KEY_BASE64_SPKI,
    minimum_release_manifest_sequence: int | None = None,
    minimum_seed_sequence: int | None = None,
    now: datetime | None = None,
    allow_http_in_test: bool = False,
) -> dict[str, Any]:
    """Fetch independent sources, verify records, and persist accepted revisions.

    Return keys mirror the TypeScript API: fetched, cached, seed, source_failures,
    seed_failures, seed_sequence. No dialing or network membership changes occur.
    """
    if not isinstance(namespace, str) or not namespace:
        _fail("INVALID_CONFIG", "Namespace is required")
    current = now or datetime.now(timezone.utc)
    unique_endpoints = list(dict.fromkeys(endpoints))[:MAX_SOURCES]
    unique_mirrors = list(dict.fromkeys(seed_mirrors))[:MAX_SOURCES]
    source_failures: list[dict[str, str]] = []
    seed_failures: list[dict[str, str]] = []
    semaphore = asyncio.Semaphore(MAX_CONCURRENCY)

    async def get_one(url: str, label: str) -> tuple[str, Any | None]:
        try:
            valid_url = _validate_url(url, allow_http_in_test)
            async with semaphore:
                return label, await _fetch_json(valid_url, TIMEOUT_SECONDS, MAX_RESPONSE_BYTES, allow_http_in_test)
        except Exception as error:
            try:
                source = urllib.parse.urlsplit(url).hostname or label
            except ValueError:
                source = label
            code = getattr(error, "code", "SOURCE_FETCH_FAILED")
            return source, {"_bootstrap_error": code, "message": str(error)[:200]}

    source_results = await asyncio.gather(*(get_one(url, url) for url in unique_endpoints))
    source_records: list[dict[str, Any]] = []
    for source, value in source_results:
        if isinstance(value, dict) and "_bootstrap_error" in value:
            source_failures.append({"source": source, "code": value["_bootstrap_error"], "message": value["message"]})
            continue
        try:
            response = _exact_keys(value, {"type", "schema_version", "network_namespace", "records"}, "INVALID_RESPONSE")
            if (response["type"] != "MYCELIUM_TRANSPORT_BINDING_LIST" or response["schema_version"] != 1
                    or response["network_namespace"] != namespace or not isinstance(response["records"], list)
                    or len(response["records"]) > MAX_RECORDS):
                _fail("INVALID_RESPONSE", "Malformed, wrong-namespace, or oversized source response")
            verified, rejected = _verify_candidate_records(response["records"], namespace, current)
            if rejected:
                source_failures.append({
                    "source": source, "code": "INVALID_BINDING_RECORD",
                    "message": f"{rejected} invalid or expired binding record(s) were omitted",
                })
            merged, conflicts = _merge_records(verified)
            if conflicts:
                source_failures.append({
                    "source": source, "code": "CONFLICTING_RECORDS",
                    "message": "Conflicting Peer/revision records were omitted",
                })
            source_records.extend(merged)
        except Exception as error:
            source_failures.append({"source": source, "code": getattr(error, "code", "INVALID_RESPONSE"), "message": str(error)[:200]})

    merged_sources, source_conflicts = _merge_records(source_records)
    if source_conflicts:
        source_failures.append({"source": "sources", "code": "CONFLICTING_RECORDS", "message": "Conflicting source records omitted"})

    seed_records: list[dict[str, Any]] = []
    seed_sequence: int | None = None
    if unique_mirrors:
        try:
            if release_key_manifest is None:
                _fail("NO_RELEASE_KEY_MANIFEST", "No root-signed release-key manifest was configured")
            trusted_keys, manifest_sequence, manifest_digest = verify_release_key_manifest(
                release_key_manifest, namespace=namespace,
                root_public_key_base64_spki=root_public_key_base64_spki,
                minimum_sequence=minimum_release_manifest_sequence, now=current,
            )
            manifest_head_key = f"bootstrap_release_manifest_head:{namespace}"
            previous = store.get_setting(manifest_head_key)
            if previous:
                previous_sequence_text, previous_digest = previous.split(":", 1)
                previous_sequence = int(previous_sequence_text)
                if manifest_sequence < previous_sequence or (manifest_sequence == previous_sequence and manifest_digest != previous_digest):
                    _fail("RELEASE_KEY_MANIFEST_ROLLBACK", "Manifest sequence rollback or equivocation")
            if not previous or manifest_sequence > int(previous.split(":", 1)[0]):
                store.set_setting(manifest_head_key, f"{manifest_sequence}:{manifest_digest}")
        except Exception as error:
            seed_failures.append({"source": "release-key-manifest", "code": getattr(error, "code", "INVALID_RELEASE_KEY_MANIFEST"), "message": str(error)[:200]})
            trusted_keys = []

        if trusted_keys:
            mirror_results = await asyncio.gather(*(get_one(url, url) for url in unique_mirrors))
            valid_seeds = []
            for source, value in mirror_results:
                if isinstance(value, dict) and "_bootstrap_error" in value:
                    seed_failures.append({"source": source, "code": value["_bootstrap_error"], "message": value["message"]})
                    continue
                try:
                    records, sequence, digest = verify_seed_artifact(
                        value, namespace=namespace, trusted_public_keys_base64_spki=trusted_keys,
                        minimum_sequence=minimum_seed_sequence, now=current,
                    )
                    verified, rejected = _verify_candidate_records(records, namespace, current)
                    if rejected:
                        _fail("INVALID_SEED_RECORD", f"{rejected} invalid or expired binding record(s) in signed seed")
                    valid_seeds.append((source, verified, sequence, digest))
                except Exception as error:
                    seed_failures.append({"source": source, "code": getattr(error, "code", "INVALID_SEED"), "message": str(error)[:200]})
            if valid_seeds:
                highest_sequence = max(item[2] for item in valid_seeds)
                highest = [item for item in valid_seeds if item[2] == highest_sequence]
                if len({item[3] for item in highest}) != 1:
                    seed_failures.append({"source": "seed-mirrors", "code": "SEED_EQUIVOCATION", "message": "Mirrors disagree at highest sequence"})
                else:
                    seed_records, seed_sequence, seed_digest = highest[0][1], highest_sequence, highest[0][3]
                    seed_head_key = f"bootstrap_seed_head:{namespace}"
                    previous = store.get_setting(seed_head_key)
                    if previous:
                        previous_sequence_text, previous_digest = previous.split(":", 1)
                        previous_sequence = int(previous_sequence_text)
                        if seed_sequence < previous_sequence or (seed_sequence == previous_sequence and seed_digest != previous_digest):
                            seed_failures.append({"source": "seed", "code": "SEED_ROLLBACK", "message": "Seed sequence rollback or equivocation"})
                            seed_records = []
                            seed_sequence = None
                    if seed_sequence is not None and (not previous or seed_sequence > int(previous.split(":", 1)[0])):
                        store.set_setting(seed_head_key, f"{seed_sequence}:{seed_digest}")

    all_records, all_conflicts = _merge_records(merged_sources + seed_records)
    if all_conflicts:
        source_failures.append({"source": "sources-and-seed", "code": "CONFLICTING_RECORDS", "message": "Conflicting source/seed records omitted"})
        all_records = [record for record in all_records if (
            record["binding"]["mycelium_fingerprint"], record["binding"]["peer_id"]
        ) not in all_conflicts]

    accepted_source: list[dict[str, Any]] = []
    accepted_seed: list[dict[str, Any]] = []
    accepted_keys: set[str] = set()
    for record in all_records:
        binding = record.get("binding") if isinstance(record, dict) else None
        fingerprint = binding.get("mycelium_fingerprint") if isinstance(binding, dict) else None
        if not isinstance(fingerprint, str):
            continue
        try:
            cache = BindingCache(namespace, fingerprint, store)
            cache.apply([record], now=current)
            key = canonical_json(record)
            accepted_keys.add(key)
            if any(key == canonical_json(item) for item in merged_sources):
                accepted_source.append(deepcopy(record))
            if any(key == canonical_json(item) for item in seed_records):
                accepted_seed.append(deepcopy(record))
        except (BindingError, ValueError, TypeError) as error:
            target = seed_failures if any(
                isinstance(item, dict) and canonical_json(item) == canonical_json(record) for item in seed_records
            ) else source_failures
            target.append({"source": "cache", "code": getattr(error, "code", "CACHE_REJECTED_RECORD"), "message": str(error)[:200]})

    cached = [
        record for record in load_namespace_cache(store, namespace, current)
        if canonical_json(record) not in accepted_keys
    ]
    return {
        "fetched": accepted_source,
        "cached": cached,
        "seed": accepted_seed,
        "source_failures": source_failures,
        "seed_failures": seed_failures,
        "seed_sequence": seed_sequence,
    }
