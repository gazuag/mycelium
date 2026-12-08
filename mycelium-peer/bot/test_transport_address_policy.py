import unittest

from .transport_address_policy import (
    TransportAddressPolicyError,
    classify_transport_address_scope,
    normalize_relay_endpoint,
    parse_relay_endpoint,
    parse_transport_address,
    relay_endpoint_from_transport_address,
    validate_transport_address,
)

PEER = "peerDeviceA"
HASH = "uEiDGrRzwKcqCCi3SWug0XrsOlguVRtt73feASunzPuTR5A"


def direct(host_protocol, host, peer_id=PEER, port="41000", certhash=HASH):
    return f"/{host_protocol}/{host}/udp/{port}/webrtc-direct/certhash/{certhash}/p2p/{peer_id}"


def relay(host_protocol, host, peer_id=PEER):
    return f"/{host_protocol}/{host}/tcp/443/tls/ws/p2p/relayPeerA/p2p-circuit/webrtc/p2p/{peer_id}"


def relay_wss(host_protocol, host, peer_id=PEER):
    return f"/{host_protocol}/{host}/tcp/443/wss/p2p/relayPeerA/p2p-circuit/webrtc/p2p/{peer_id}"


class TransportAddressPolicyTests(unittest.TestCase):
    def test_parses_supported_direct_and_relay_forms(self):
        self.assertEqual(parse_transport_address(direct("ip4", "8.8.8.8"), PEER).scope, "public")
        self.assertEqual(
            parse_transport_address(direct("ip4", "8.8.8.8", port="443"), PEER).port,
            443,
        )
        self.assertEqual(
            parse_transport_address(direct("ip6", "2001:4860:4860::8888"), PEER).scope,
            "public",
        )
        self.assertEqual(
            parse_transport_address(relay("dns4", "relay.example.test"), PEER).scope,
            "unknown",
        )
        self.assertEqual(
            parse_transport_address(relay_wss("dns4", "relay.example.test"), PEER).relay_peer_id,
            "relayPeerA",
        )
        self.assertEqual(
            parse_transport_address(relay("ip4", "192.0.2.10"), PEER).scope, "reserved"
        )
        self.assertEqual(
            parse_transport_address(direct("ip4", "192.168.1.10"), PEER).scope,
            "private",
        )

    def test_configured_relay_endpoint_is_strict_and_normalizes_tls_spellings(self):
        tls_endpoint = "/dns4/relay.example.test/tcp/443/tls/ws/p2p/relayPeerA"
        wss_endpoint = "/dns4/relay.example.test/tcp/443/wss/p2p/relayPeerA"
        expected = tls_endpoint
        self.assertEqual(normalize_relay_endpoint(parse_relay_endpoint(tls_endpoint)), expected)
        self.assertEqual(normalize_relay_endpoint(parse_relay_endpoint(wss_endpoint)), expected)
        self.assertEqual(
            relay_endpoint_from_transport_address(
                parse_transport_address(relay_wss("dns4", "relay.example.test"), PEER)
            ),
            expected,
        )
        for invalid in (
            "/dns4/relay.example.test/tcp/443/ws/p2p/relayPeerA",
            "/dns4/relay.example.test/tcp/443/tls/ws",
            "/dns4/relay.example.test/tcp/0/tls/ws/p2p/relayPeerA",
            "/dns4/relay.example.test/tcp/443/tls/ws/p2p/relayPeerA/p2p-circuit",
        ):
            with (
                self.subTest(address=invalid),
                self.assertRaises(TransportAddressPolicyError),
            ):
                parse_relay_endpoint(invalid)

    def test_rejects_bad_suffix_shapes_hashes_ports_and_hosts(self):
        invalid = (
            (direct("ip4", "8.8.8.8", "otherPeer"), "PEER_ID_MISMATCH"),
            (direct("ip4", "8.8.8.8") + "x" * 2049, "INVALID_ADDRESS"),
            (direct("ip4", "8.8.8.8", port="0"), "INVALID_ADDRESS"),
            (direct("ip4", "8.8.8.8", port="00443"), "INVALID_ADDRESS"),
            (direct("ip4", "8.8.8.8", port="65536"), "INVALID_ADDRESS"),
            (f"/ip4/8.8.8.8/udp/41000/webrtc/p2p/{PEER}", "INVALID_ADDRESS"),
            (
                relay("dns4", "relay.example.test").replace("/p2p-circuit/", "/"),
                "INVALID_ADDRESS",
            ),
            (
                direct("ip4", "8.8.8.8").replace("/udp/41000/", "/webrtc-direct/udp/41000/"),
                "INVALID_ADDRESS",
            ),
            (direct("ip4", "8.8.8.8", certhash="uEiTest"), "INVALID_ADDRESS"),
            (direct("ip4", "2001:4860::1"), "INVALID_ADDRESS"),
            (relay("dns4", "192.0.2.1"), "INVALID_ADDRESS"),
        )
        for address, expected_code in invalid:
            with self.subTest(address=address[:100]):
                with self.assertRaises(TransportAddressPolicyError) as raised:
                    parse_transport_address(address, PEER)
                self.assertEqual(raised.exception.code, expected_code)

    def test_policy_and_scope_classification_match_shared_vectors(self):
        vectors = (
            ("ip4", "8.8.8.8", "public"),
            ("ip4", "10.0.0.1", "private"),
            ("ip4", "127.0.0.1", "loopback"),
            ("ip4", "169.254.1.1", "link-local"),
            ("ip4", "100.64.0.1", "reserved"),
            ("ip4", "192.0.2.1", "reserved"),
            ("ip4", "224.0.0.1", "reserved"),
            ("ip6", "2001:4860:4860::8888", "public"),
            ("ip6", "fd12::1", "private"),
            ("ip6", "::1", "loopback"),
            ("ip6", "fe80::1", "link-local"),
            ("ip6", "2001:db8::1", "reserved"),
            ("ip6", "2002:c000:201::1", "reserved"),
            ("ip6", "3fff::1", "reserved"),
            ("ip6", "ff02::1", "reserved"),
        )
        for protocol, host, expected_scope in vectors:
            with self.subTest(host=host):
                self.assertEqual(
                    classify_transport_address_scope(direct(protocol, host), PEER),
                    expected_scope,
                )
        self.assertEqual(
            classify_transport_address_scope(relay("dns4", "relay.example.test"), PEER),
            "unknown",
        )
        with self.assertRaisesRegex(TransportAddressPolicyError, "globally routable"):
            validate_transport_address(direct("ip4", "192.0.2.1"), PEER, "public")
        with self.assertRaisesRegex(TransportAddressPolicyError, "globally routable"):
            validate_transport_address(relay("dns4", "relay.example.test"), PEER, "public")
        for host in (
            "localhost",
            "relay.local",
            "relay.test",
            "relay.invalid",
            "relay.example",
        ):
            with (
                self.subTest(host=host),
                self.assertRaises(TransportAddressPolicyError),
            ):
                validate_transport_address(relay("dns4", host), PEER, "public")
        with self.assertRaisesRegex(TransportAddressPolicyError, "Local transport policy"):
            validate_transport_address(direct("ip4", "8.8.8.8"), PEER, "local")
        self.assertEqual(
            validate_transport_address(direct("ip4", "192.168.1.10"), PEER, "local").scope,
            "private",
        )


if __name__ == "__main__":
    unittest.main()
