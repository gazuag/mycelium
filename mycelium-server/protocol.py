from __future__ import annotations

import base64
import json
import math
import re
from typing import Any

PEER_ID_PATTERN = re.compile(r"^(?:[0-9a-f]{2}:){7}[0-9a-f]{2}$", re.IGNORECASE)
MAX_NEGOTIATION_ID_LENGTH = 128
MAX_PEER_SIGNAL_ENVELOPE_BYTES = 140_000
MAX_ENCRYPTED_SIGNAL_WIRE_BYTES = MAX_PEER_SIGNAL_ENVELOPE_BYTES + 1_024
PEER_SIGNAL_ENVELOPE_FIELDS = {
    "protocol",
    "version",
    "origin",
    "destination",
    "negotiationId",
    "signalType",
    "expiresAt",
    "messageId",
    "nonce",
    "ciphertext",
    "signature",
}


def is_safe_integer(value: Any) -> bool:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return (
            math.isfinite(float(value))
            and float(value).is_integer()
            and abs(value) <= 9_007_199_254_740_991
        )
    except OverflowError:
        return False


def is_peer_fingerprint(value: Any) -> bool:
    return isinstance(value, str) and PEER_ID_PATTERN.fullmatch(value) is not None


def is_negotiation_id(value: Any) -> bool:
    return (
        isinstance(value, str)
        and bool(value.strip())
        and len(value) <= MAX_NEGOTIATION_ID_LENGTH
    )


def validate_signal_message(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    kind = value.get("type")
    sender, recipient = value.get("from"), value.get("to")
    payload = value.get("payload")
    if (
        kind not in ("offer", "answer", "ice-candidate")
        or not is_peer_fingerprint(sender)
        or not is_peer_fingerprint(recipient)
        or not isinstance(payload, dict)
        or not is_negotiation_id(payload.get("negotiationId"))
    ):
        return False
    if kind in ("offer", "answer"):
        sdp = payload.get("sdp")
        return (
            payload.get("type") == kind
            and isinstance(sdp, str)
            and 0 < len(sdp) <= 100_000
        )
    if "candidate" not in payload:
        return False
    candidate = payload["candidate"]
    if candidate is None:
        return True
    if not isinstance(candidate, dict):
        return False
    candidate_line = candidate.get("candidate")
    sdp_mid = candidate.get("sdpMid")
    sdp_line = candidate.get("sdpMLineIndex")
    username_fragment = candidate.get("usernameFragment")
    return (
        isinstance(candidate_line, str)
        and len(candidate_line) <= 2_048
        and (sdp_mid is None or isinstance(sdp_mid, str))
        and (
            sdp_line is None
            or (is_safe_integer(sdp_line) and sdp_line >= 0)
        )
        and (username_fragment is None or isinstance(username_fragment, str))
    )


def validate_encrypted_signal_message(value: Any) -> bool:
    if not isinstance(value, dict) or set(value) != {
        "type", "from", "to", "negotiationId", "signalType", "envelope"
    }:
        return False
    sender, recipient = value.get("from"), value.get("to")
    negotiation_id = value.get("negotiationId")
    signal_type = value.get("signalType")
    envelope = value.get("envelope")
    if (
        value.get("type") != "encrypted-signal"
        or not is_peer_fingerprint(sender)
        or not is_peer_fingerprint(recipient)
        or not is_negotiation_id(negotiation_id)
        or signal_type not in ("offer", "answer", "ice-candidate")
        or not isinstance(envelope, dict)
        or set(envelope) != PEER_SIGNAL_ENVELOPE_FIELDS
    ):
        return False
    if (
        envelope.get("protocol") != "mycelium-peer-signal-envelope-v1"
        or type(envelope.get("version")) is not int
        or envelope.get("version") != 1
        or not is_peer_fingerprint(envelope.get("origin"))
        or not is_peer_fingerprint(envelope.get("destination"))
        or envelope.get("origin") != sender
        or envelope.get("destination") != recipient
        or envelope.get("negotiationId") != negotiation_id
        or envelope.get("signalType") != signal_type
        or not isinstance(envelope.get("expiresAt"), str)
        or not 1 <= len(envelope["expiresAt"]) <= 32
        or not isinstance(envelope.get("messageId"), str)
        or re.fullmatch(r"[0-9a-f]{32}", envelope["messageId"]) is None
        or not isinstance(envelope.get("nonce"), str)
        or re.fullmatch(r"(?:[A-Za-z0-9+/]{4}){4}", envelope["nonce"]) is None
        or not isinstance(envelope.get("ciphertext"), str)
        or re.fullmatch(
            r"(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?",
            envelope["ciphertext"],
        ) is None
        or not isinstance(envelope.get("signature"), str)
        or re.fullmatch(r"(?:[A-Za-z0-9+/]{4}){21}[A-Za-z0-9+/]{2}==", envelope["signature"]) is None
    ):
        return False
    if len(envelope["ciphertext"]) > MAX_PEER_SIGNAL_ENVELOPE_BYTES:
        return False
    try:
        encoded_envelope = json.dumps(envelope, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
        encoded_message = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if (
            len(encoded_envelope) > MAX_PEER_SIGNAL_ENVELOPE_BYTES
            or len(encoded_message) > MAX_ENCRYPTED_SIGNAL_WIRE_BYTES
        ):
            return False
        ciphertext = base64.b64decode(envelope["ciphertext"], validate=True)
        nonce = base64.b64decode(envelope["nonce"], validate=True)
        signature = base64.b64decode(envelope["signature"], validate=True)
    except (TypeError, ValueError, UnicodeEncodeError):
        return False
    return (
        16 <= len(ciphertext) <= MAX_PEER_SIGNAL_ENVELOPE_BYTES
        and len(nonce) == 12
        and len(signature) == 64
    )
