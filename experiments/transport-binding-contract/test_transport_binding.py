import base64
import copy
import json
import subprocess
import unittest
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

import transport_binding as contract

HERE = Path(__file__).resolve().parent
INTEROP = HERE / "test_interop.mjs"
NOW = "2026-11-25T12:00:00Z"
NAMESPACE = "mycelium:testnet"
PEER_ID = "12D3KooWTestPeer123"


def new_key():
    return ec.generate_private_key(ec.SECP256R1())


def binding_for(private_key, **overrides):
    public_key = private_key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    public_key_b64 = base64.b64encode(public_key).decode("ascii")
    binding = {
        "domain": contract.DOMAIN,
        "schema_version": contract.SCHEMA_VERSION,
        "network_namespace": NAMESPACE,
        "mycelium_public_key": public_key_b64,
        "mycelium_fingerprint": contract.mycelium_fingerprint(public_key_b64),
        "peer_id": PEER_ID,
        "transport_key_type": "libp2p-ed25519",
        "revision": 7,
        "issued_at": "2026-11-25T10:00:00Z",
        "expires_at": "2026-11-25T20:00:00Z",
        "revoked": False,
        "address_leases": [{
            "type": "multiaddr",
            "address": f"/ip4/192.0.2.10/tcp/4001/p2p/{PEER_ID}",
            "expires_at": "2026-11-25T19:00:00Z",
        }],
    }
    binding.update(overrides)
    return binding


def make_record():
    private_key = new_key()
    binding = binding_for(private_key)
    return contract.sign_binding(binding, private_key)


def expect_code(test, code, function, *args, **kwargs):
    with test.assertRaises(contract.BindingError) as raised:
        function(*args, **kwargs)
    test.assertEqual(raised.exception.code, code)


class TransportBindingTests(unittest.TestCase):
    def test_round_trip_and_fingerprint_algorithm(self):
        private_key = new_key()
        binding = binding_for(private_key)
        expected = contract.mycelium_fingerprint(binding["mycelium_public_key"])
        self.assertRegex(expected, r"^[0-9a-f]{2}(:[0-9a-f]{2}){7}$")
        record = contract.sign_binding(binding, private_key)
        result = contract.verify_record(
            record, expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW
        )
        self.assertFalse(result["revoked"])

    def test_rejects_wrong_key_and_fingerprint(self):
        record = make_record()
        changed_key = copy.deepcopy(record)
        replacement = new_key().public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
        )
        replacement_b64 = base64.b64encode(replacement).decode("ascii")
        changed_key["binding"]["mycelium_public_key"] = replacement_b64
        changed_key["binding"]["mycelium_fingerprint"] = contract.mycelium_fingerprint(replacement_b64)
        expect_code(self, "INVALID_SIGNATURE", contract.verify_record, changed_key,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

        changed_fingerprint = copy.deepcopy(record)
        changed_fingerprint["binding"]["mycelium_fingerprint"] = "00:00:00:00:00:00:00:00"
        expect_code(self, "FINGERPRINT_MISMATCH", contract.verify_record, changed_fingerprint,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

    def test_rejects_wrong_peer_id_and_tampering(self):
        record = make_record()
        wrong_peer = copy.deepcopy(record)
        wrong_peer["binding"]["peer_id"] = "12D3KooWOtherPeer"
        expect_code(self, "PEER_ID_MISMATCH", contract.verify_record, wrong_peer,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

        tampered = copy.deepcopy(record)
        tampered["binding"]["address_leases"][0]["address"] = (
            f"/ip4/192.0.2.11/tcp/4001/p2p/{PEER_ID}"
        )
        expect_code(self, "INVALID_SIGNATURE", contract.verify_record, tampered,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

    def test_rejects_expiry_namespace_version_signature_and_rollback(self):
        record = make_record()
        expect_code(self, "EXPIRED_OR_INVALID_LIFETIME", contract.verify_record, record,
                    expected_namespace=NAMESPACE, highest_seen_revision=6,
                    now="2026-11-26T00:00:00Z")
        expect_code(self, "WRONG_NAMESPACE", contract.verify_record, record,
                    expected_namespace="mycelium:other", highest_seen_revision=6, now=NOW)

        wrong_version = copy.deepcopy(record)
        wrong_version["binding"]["schema_version"] = 2
        expect_code(self, "WRONG_VERSION", contract.verify_record, wrong_version,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)
        expect_code(self, "INVALID_SIGNATURE", contract.verify_record,
                    {**record, "signature": "YQ=="},
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)
        expect_code(self, "STALE_REVISION", contract.verify_record, record,
                    expected_namespace=NAMESPACE, highest_seen_revision=7, now=NOW)

    def test_rejects_expired_address_lease_and_bad_timestamp_lifetime(self):
        record = make_record()
        expired_lease = copy.deepcopy(record)
        expired_lease["binding"]["address_leases"][0]["expires_at"] = "2026-11-25T11:00:00Z"
        expect_code(self, "EXPIRED_ADDRESS_LEASE", contract.verify_record, expired_lease,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

        too_long = copy.deepcopy(record)
        too_long["binding"]["expires_at"] = "2026-11-26T10:00:01Z"
        expect_code(self, "EXPIRED_OR_INVALID_LIFETIME", contract.verify_record, too_long,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

        malformed_time = copy.deepcopy(record)
        malformed_time["binding"]["issued_at"] = "2026-11-25T10:00:00+00:00"
        expect_code(self, "INVALID_TIMESTAMP", contract.verify_record, malformed_time,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

        out_of_order = copy.deepcopy(record)
        out_of_order["binding"]["expires_at"] = "2026-11-25T09:00:00Z"
        expect_code(self, "EXPIRED_OR_INVALID_LIFETIME", contract.verify_record, out_of_order,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

        future_issued = copy.deepcopy(record)
        future_issued["binding"]["issued_at"] = "2026-11-25T13:00:00Z"
        expect_code(self, "EXPIRED_OR_INVALID_LIFETIME", contract.verify_record, future_issued,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

    def test_revocation_is_a_valid_higher_signed_revision(self):
        private_key = new_key()
        revoked_binding = binding_for(private_key, revision=8, revoked=True, address_leases=[])
        revoked_record = contract.sign_binding(revoked_binding, private_key)
        result = contract.verify_record(
            revoked_record, expected_namespace=NAMESPACE, highest_seen_revision=7, now=NOW
        )
        self.assertTrue(result["revoked"])
        expect_code(self, "STALE_REVISION", contract.verify_record, revoked_record,
                    expected_namespace=NAMESPACE, highest_seen_revision=8, now=NOW)

    def test_address_leases_match_revocation_state(self):
        record = make_record()
        revoked_with_addresses = copy.deepcopy(record)
        revoked_with_addresses["binding"]["revoked"] = True
        expect_code(self, "INVALID_ADDRESS_LEASE", contract.verify_record, revoked_with_addresses,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

        active_without_addresses = copy.deepcopy(record)
        active_without_addresses["binding"]["address_leases"] = []
        expect_code(self, "INVALID_ADDRESS_LEASE", contract.verify_record, active_without_addresses,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

        too_many_addresses = copy.deepcopy(record)
        too_many_addresses["binding"]["address_leases"] *= 9
        expect_code(self, "INVALID_ADDRESS_LEASE", contract.verify_record, too_many_addresses,
                    expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW)

    def test_rejects_highest_seen_revision_above_safe_integer_bound(self):
        record = make_record()
        expect_code(self, "INVALID_REVISION", contract.verify_record, record,
                    expected_namespace=NAMESPACE, highest_seen_revision=2**53, now=NOW)

    def test_javascript_generated_record_verifies_in_python(self):
        completed = subprocess.run(
            ["node", str(INTEROP), "generate"],
            check=True,
            capture_output=True,
            text=True,
        )
        record = json.loads(completed.stdout)
        result = contract.verify_record(
            record, expected_namespace=NAMESPACE, highest_seen_revision=6, now=NOW
        )
        self.assertFalse(result["revoked"])

    def test_python_generated_record_verifies_in_javascript(self):
        record = make_record()
        completed = subprocess.run(
            ["node", str(INTEROP), "verify"],
            input=json.dumps(record),
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(json.loads(completed.stdout), {"revoked": False})


if __name__ == "__main__":
    unittest.main()
