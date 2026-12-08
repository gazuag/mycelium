"""Strict, dependency-free policy for signed transport multiaddresses."""

from __future__ import annotations

import base64
import ipaddress
import re
from dataclasses import dataclass
from typing import Literal

TransportAddressPolicy = Literal["any", "public", "local"]
TransportAddressScope = Literal[
    "public", "private", "loopback", "link-local", "reserved", "unknown"
]

_PEER_ID_RE = re.compile(r"[A-Za-z0-9]{1,128}\Z")
_DNS_LABEL_RE = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\Z")
_BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


class TransportAddressPolicyError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class ParsedTransportAddress:
    type: Literal["webrtc-direct", "relay-webrtc"]
    host_protocol: Literal["ip4", "ip6", "dns4", "dns6"]
    host: str
    port: int
    peer_id: str
    scope: TransportAddressScope
    relay_peer_id: str | None = None


@dataclass(frozen=True)
class ParsedRelayEndpoint:
    host_protocol: Literal["ip4", "ip6", "dns4", "dns6"]
    host: str
    port: int
    peer_id: str


def _fail(code: str, message: str) -> None:
    raise TransportAddressPolicyError(code, message)


def _parse_ip4(value: str) -> ipaddress.IPv4Address | None:
    parts = value.split(".")
    if len(parts) != 4 or any(not re.fullmatch(r"(?:0|[1-9][0-9]{0,2})", part) for part in parts):
        return None
    try:
        return ipaddress.IPv4Address(value)
    except ipaddress.AddressValueError:
        return None


def _classify_ip4(address: ipaddress.IPv4Address) -> TransportAddressScope:
    first, second = int(address) >> 24, (int(address) >> 16) & 0xFF
    if first == 127:
        return "loopback"
    if first == 169 and second == 254:
        return "link-local"
    if first == 10 or (first == 172 and 16 <= second <= 31) or (first == 192 and second == 168):
        return "private"
    if any(
        address in ipaddress.ip_network(network)
        for network in (
            "0.0.0.0/8",
            "100.64.0.0/10",
            "192.0.0.0/24",
            "192.0.2.0/24",
            "192.88.99.0/24",
            "198.18.0.0/15",
            "198.51.100.0/24",
            "203.0.113.0/24",
            "224.0.0.0/4",
            "240.0.0.0/4",
        )
    ):
        return "reserved"
    return "public"


def _classify_ip6(address: ipaddress.IPv6Address) -> TransportAddressScope:
    if address.is_loopback:
        return "loopback"
    if address.is_link_local:
        return "link-local"
    if address in ipaddress.ip_network("fc00::/7"):
        return "private"
    if not address in ipaddress.ip_network("2000::/3") or any(
        address in ipaddress.ip_network(network)
        for network in (
            "2001:db8::/32",
            "2001:2::/48",
            "2001::/23",
            "2002::/16",
            "3fff::/20",
        )
    ):
        return "reserved"
    return "public"


def _is_dns_name(value: str) -> bool:
    if len(value) > 253 or value.endswith(".") or _parse_ip4(value) is not None:
        return False
    labels = value.split(".")
    return len(labels) >= 1 and all(
        len(label) <= 63 and _DNS_LABEL_RE.fullmatch(label) is not None for label in labels
    )


def _decode_base58(value: str) -> bytes | None:
    number = 0
    for character in value:
        digit = _BASE58.find(character)
        if digit < 0:
            return None
        number = number * 58 + digit
    decoded = number.to_bytes((number.bit_length() + 7) // 8, "big") if number else b""
    return b"\x00" * (len(value) - len(value.lstrip("1"))) + decoded


def _valid_certhash(value: str) -> bool:
    if value.startswith("z"):
        decoded = _decode_base58(value[1:])
    elif value.startswith("u") and re.fullmatch(r"[A-Za-z0-9_-]+", value[1:]):
        encoded = value[1:]
        try:
            decoded = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        except (ValueError, base64.binascii.Error):
            return False
        if base64.urlsafe_b64encode(decoded).decode("ascii").rstrip("=") != encoded:
            return False
    else:
        return False
    return decoded is not None and len(decoded) == 34 and decoded[:2] == b"\x12\x20"


def _port(value: str) -> int:
    if not re.fullmatch(r"[1-9][0-9]{0,4}", value):
        _fail("INVALID_ADDRESS", "Invalid transport port")
    port = int(value)
    if not 1 <= port <= 65535:
        _fail("INVALID_ADDRESS", "Transport port is out of range")
    return port


def parse_transport_address(address: str, expected_peer_id: str) -> ParsedTransportAddress:
    if (
        not isinstance(address, str)
        or not address
        or len(address) > 2048
        or not address.isascii()
        or any(ord(char) < 0x21 or ord(char) > 0x7E for char in address)
        or not isinstance(expected_peer_id, str)
        or not _PEER_ID_RE.fullmatch(expected_peer_id)
    ):
        _fail(
            "INVALID_ADDRESS",
            "Transport address must be bounded ASCII and identify a valid Peer ID",
        )
    parts = address.split("/")[1:]
    if not address.startswith("/") or any(not part for part in parts):
        _fail("INVALID_ADDRESS", "Malformed multiaddr path")
    protocol, host = parts[0], parts[1] if len(parts) > 1 else ""
    direct = (
        len(parts) == 9
        and protocol in ("ip4", "ip6")
        and parts[2] == "udp"
        and parts[4] == "webrtc-direct"
        and parts[5] == "certhash"
        and parts[7] == "p2p"
    )
    relay_tls_ws = (
        len(parts) == 12
        and protocol in ("ip4", "ip6", "dns4", "dns6")
        and parts[2] == "tcp"
        and parts[4] == "tls"
        and parts[5] == "ws"
        and parts[6] == "p2p"
        and parts[8] == "p2p-circuit"
        and parts[9] == "webrtc"
        and parts[10] == "p2p"
    )
    relay_wss = (
        len(parts) == 11
        and protocol in ("ip4", "ip6", "dns4", "dns6")
        and parts[2] == "tcp"
        and parts[4] == "wss"
        and parts[5] == "p2p"
        and parts[7] == "p2p-circuit"
        and parts[8] == "webrtc"
        and parts[9] == "p2p"
    )
    relay = relay_tls_ws or relay_wss
    if not direct and not relay:
        _fail("INVALID_ADDRESS", "Unsupported transport multiaddr form")
    terminal_peer_id = parts[8] if direct else (parts[11] if relay_tls_ws else parts[10])
    if terminal_peer_id != expected_peer_id:
        _fail("PEER_ID_MISMATCH", "Address must end in the binding Peer ID")

    scope: TransportAddressScope
    if protocol == "ip4":
        parsed_ip4 = _parse_ip4(host)
        if parsed_ip4 is None:
            _fail("INVALID_ADDRESS", "Invalid IPv4 transport host")
        scope = _classify_ip4(parsed_ip4)
    elif protocol == "ip6":
        try:
            if "%" in host:
                raise ipaddress.AddressValueError("IPv6 zone identifiers are not allowed")
            parsed_ip6 = ipaddress.IPv6Address(host)
        except ipaddress.AddressValueError:
            _fail("INVALID_ADDRESS", "Invalid IPv6 transport host")
        scope = _classify_ip6(parsed_ip6)
    else:
        if not _is_dns_name(host):
            _fail("INVALID_ADDRESS", "Invalid DNS transport host")
        scope = "unknown"

    port = _port(parts[3])
    if direct and not _valid_certhash(parts[6]):
        _fail("INVALID_ADDRESS", "Invalid SHA-256 certhash")
    relay_peer_id = None
    if relay:
        relay_peer_id = parts[7] if relay_tls_ws else parts[6]
        if not _PEER_ID_RE.fullmatch(relay_peer_id):
            _fail("INVALID_ADDRESS", "Invalid relay Peer ID")
    return ParsedTransportAddress(
        type="webrtc-direct" if direct else "relay-webrtc",
        host_protocol=protocol,
        host=host,
        port=port,
        peer_id=expected_peer_id,
        scope=scope,
        relay_peer_id=relay_peer_id,
    )


def parse_relay_endpoint(address: str) -> ParsedRelayEndpoint:
    """Parse an explicitly configured relay endpoint (without a circuit suffix)."""
    if (
        not isinstance(address, str)
        or not address
        or len(address) > 1024
        or not address.isascii()
        or any(ord(char) < 0x21 or ord(char) > 0x7E for char in address)
    ):
        _fail("INVALID_RELAY", "Relay endpoint must be bounded printable ASCII")
    parts = address.split("/")[1:]
    if not address.startswith("/") or any(not part for part in parts):
        _fail("INVALID_RELAY", "Malformed relay endpoint multiaddr")
    protocol = parts[0] if parts else ""
    if len(parts) == 8 and parts[4:6] == ["tls", "ws"] and parts[6] == "p2p":
        host, port_text, peer_id = parts[1], parts[3], parts[7]
    elif len(parts) == 7 and parts[4] == "wss" and parts[5] == "p2p":
        host, port_text, peer_id = parts[1], parts[3], parts[6]
    else:
        _fail(
            "INVALID_RELAY",
            "Relay endpoint must use TCP with TLS WebSockets and a Peer ID",
        )
    if protocol not in ("ip4", "ip6", "dns4", "dns6") or parts[2] != "tcp":
        _fail("INVALID_RELAY", "Relay endpoint must use an IP or DNS TCP host")
    if protocol == "ip4":
        if _parse_ip4(host) is None:
            _fail("INVALID_RELAY", "Invalid IPv4 relay host")
    elif protocol == "ip6":
        try:
            if "%" in host:
                raise ipaddress.AddressValueError("IPv6 zone identifiers are not allowed")
            ipaddress.IPv6Address(host)
        except ipaddress.AddressValueError:
            _fail("INVALID_RELAY", "Invalid IPv6 relay host")
    elif not _is_dns_name(host):
        _fail("INVALID_RELAY", "Invalid DNS relay host")
    if not _PEER_ID_RE.fullmatch(peer_id):
        _fail("INVALID_RELAY", "Invalid relay Peer ID")
    return ParsedRelayEndpoint(protocol, host, _port(port_text), peer_id)


def normalize_relay_endpoint(endpoint: ParsedRelayEndpoint) -> str:
    """Canonicalize equivalent /tls/ws and /wss relay endpoint spellings."""
    return (
        f"/{endpoint.host_protocol}/{endpoint.host}/tcp/{endpoint.port}"
        f"/tls/ws/p2p/{endpoint.peer_id}"
    )


def relay_endpoint_from_transport_address(parsed: ParsedTransportAddress) -> str:
    if parsed.type != "relay-webrtc" or parsed.relay_peer_id is None:
        _fail("INVALID_ADDRESS", "Transport address is not relay-based")
    return normalize_relay_endpoint(
        ParsedRelayEndpoint(parsed.host_protocol, parsed.host, parsed.port, parsed.relay_peer_id)
    )


def validate_transport_address(
    address: str,
    expected_peer_id: str,
    policy: TransportAddressPolicy = "any",
) -> ParsedTransportAddress:
    if policy not in ("any", "public", "local"):
        _fail("INVALID_POLICY", "Unknown transport-address policy")
    parsed = parse_transport_address(address, expected_peer_id)
    if policy == "public" and parsed.scope != "public":
        _fail(
            "ADDRESS_POLICY",
            "Public transport policy requires a globally routable IP address",
        )
    if policy == "local" and parsed.scope not in ("private", "loopback", "link-local"):
        _fail(
            "ADDRESS_POLICY",
            "Local transport policy requires a private, loopback, or link-local IP address",
        )
    return parsed


def classify_transport_address_scope(address: str, expected_peer_id: str) -> TransportAddressScope:
    return parse_transport_address(address, expected_peer_id).scope
