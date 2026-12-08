from __future__ import annotations

import asyncio
import importlib.util
import ipaddress
import json
import os
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from .bootstrap_sources import fetch_bootstrap_sources
from .store import PeerStore
from .test_bootstrap_sources import signed_artifacts
from .transport_binding import BindingCache

LIVE_ENABLED = (
    os.environ.get("MYCELIUM_RUN_LIVE_LIBP2P_TESTS") == "1"
    and importlib.util.find_spec("libp2p") is not None
)
PEER_ROOT = Path(__file__).resolve().parents[1]


class _SourceServer:
    def __init__(self, artifact: dict, certificate_path: Path, private_key_path: Path):
        payload = json.dumps(artifact, separators=(",", ":")).encode("utf-8")

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if urlparse(self.path).path != "/seed.json":
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args):
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(str(certificate_path), str(private_key_path))
        self.server.socket = context.wrap_socket(self.server.socket, server_side=True)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"https://127.0.0.1:{self.server.server_port}/seed.json"

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


@unittest.skipUnless(
    LIVE_ENABLED,
    "set MYCELIUM_RUN_LIVE_LIBP2P_TESTS=1 in the optional py-libp2p environment",
)
class LiveBootstrapLibp2pTests(unittest.IsolatedAsyncioTestCase):
    async def _wait_for_json(self, path: Path, process: subprocess.Popen, log_path: Path, timeout: float):
        deadline = asyncio.get_running_loop().time() + timeout
        while not path.exists():
            if process.poll() is not None:
                raise AssertionError(f"bootstrap worker exited early: {log_path.read_text(errors='replace')}")
            if asyncio.get_running_loop().time() >= deadline:
                raise TimeoutError(f"timed out waiting for {path.name}: {log_path.read_text(errors='replace')}")
            await asyncio.sleep(0.05)
        return json.loads(path.read_text(encoding="utf-8"))

    async def test_signed_source_bootstraps_real_python_webrtc_direct_session(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workers = {}
            logs = {}
            processes: dict[str, subprocess.Popen] = {}
            source = None
            try:
                for name in ("a", "b"):
                    data_dir = root / name
                    data_dir.mkdir()
                    paths = {
                        "ready": root / f"{name}.ready.json",
                        "go": root / f"{name}.go",
                        "stop": root / f"{name}.stop",
                        "status": root / f"{name}.status.json",
                        "log": root / f"{name}.log",
                    }
                    logs[name] = paths["log"]
                    log_handle = paths["log"].open("w", encoding="utf-8")
                    workers[name] = (paths, log_handle)
                    env = {
                        **os.environ,
                        "PYTHONPATH": str(PEER_ROOT),
                        "PYTHONUNBUFFERED": "1",
                        "MYCELIUM_SIGNAL_URL": "ws://127.0.0.1:1",
                        "MYCELIUM_LOG_LEVEL": "ERROR",
                        "MYCELIUM_TEST_ALLOW_LOCAL_BOOTSTRAP": "true",
                    }
                    processes[name] = subprocess.Popen(
                        [
                            sys.executable, "-m", "bot.bootstrap_live_worker",
                            "--data-dir", str(data_dir),
                            "--ready-file", str(paths["ready"]),
                            "--go-file", str(paths["go"]),
                            "--stop-file", str(paths["stop"]),
                            "--status-file", str(paths["status"]),
                        ],
                        cwd=PEER_ROOT,
                        env=env,
                        stdout=log_handle,
                        stderr=subprocess.STDOUT,
                    )

                ready_a = await self._wait_for_json(
                    workers["a"][0]["ready"], processes["a"], logs["a"], 45
                )
                ready_b = await self._wait_for_json(
                    workers["b"][0]["ready"], processes["b"], logs["b"], 45
                )

                # The smaller transport Peer ID is the only permitted direct dialer.
                ordered = sorted(
                    (("a", ready_a), ("b", ready_b)),
                    key=lambda item: item[1]["peer_id"],
                )
                dialer_name, listener_name = ordered[0][0], ordered[1][0]
                dialer_ready = ready_a if dialer_name == "a" else ready_b
                listener_ready = ready_a if listener_name == "a" else ready_b
                dialer_dir = root / dialer_name
                listener_dir = root / listener_name

                # Publish a release-signed seed artifact over HTTPS, like a static
                # hosted mirror. The root/release keys and TLS CA are test-only and
                # generated inside this temporary test directory/process.
                root_public_key, manifest, seed, _release = signed_artifacts(
                    listener_ready["record"], namespace="mycelium:mainnet"
                )
                certificate_path = root / "bootstrap-test-ca.pem"
                private_key_path = root / "bootstrap-test-server.key"
                tls_key = ec.generate_private_key(ec.SECP256R1())
                now = datetime.now(timezone.utc)
                subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
                certificate = (
                    x509.CertificateBuilder()
                    .subject_name(subject)
                    .issuer_name(subject)
                    .public_key(tls_key.public_key())
                    .serial_number(x509.random_serial_number())
                    .not_valid_before((now - timedelta(minutes=1)).replace(tzinfo=None))
                    .not_valid_after((now + timedelta(days=1)).replace(tzinfo=None))
                    .add_extension(
                        x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]),
                        critical=False,
                    )
                    .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
                    .sign(tls_key, hashes.SHA256())
                )
                certificate_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
                private_key_path.write_bytes(tls_key.private_bytes(
                    serialization.Encoding.PEM,
                    serialization.PrivateFormat.PKCS8,
                    serialization.NoEncryption(),
                ))
                private_key_path.chmod(0o600)
                source = _SourceServer(seed, certificate_path, private_key_path)

                # Trust only the temporary test CA for this fetch; restore the
                # process environment immediately afterwards.
                previous_ca = os.environ.get("SSL_CERT_FILE")
                os.environ["SSL_CERT_FILE"] = str(certificate_path)
                dialer_store = PeerStore(dialer_dir / "store.sqlite3")
                try:
                    fetched = await fetch_bootstrap_sources(
                        namespace="mycelium:mainnet",
                        store=dialer_store,
                        seed_mirrors=[source.url],
                        release_key_manifest=manifest,
                        root_public_key_base64_spki=root_public_key,
                    )
                finally:
                    dialer_store.close()
                    if previous_ca is None:
                        os.environ.pop("SSL_CERT_FILE", None)
                    else:
                        os.environ["SSL_CERT_FILE"] = previous_ca
                self.assertEqual(fetched["fetched"], [])
                self.assertEqual(len(fetched["seed"]), 1)
                self.assertEqual(fetched["seed_sequence"], 7)
                self.assertEqual(fetched["seed"][0], listener_ready["record"])

                # The listener also needs the dialer's signed binding to authenticate
                # the inbound transport Peer ID to the expected Mycelium identity.
                listener_store = PeerStore(listener_dir / "store.sqlite3")
                BindingCache(
                    "mycelium:mainnet", dialer_ready["fingerprint"], listener_store
                ).apply([dialer_ready["record"]])
                listener_store.close()

                workers["a"][0]["go"].touch()
                workers["b"][0]["go"].touch()

                deadline = asyncio.get_running_loop().time() + 35
                authenticated = False
                while asyncio.get_running_loop().time() < deadline:
                    statuses = {}
                    for name in ("a", "b"):
                        status_path = workers[name][0]["status"]
                        if status_path.exists():
                            statuses[name] = json.loads(status_path.read_text(encoding="utf-8"))
                    if len(statuses) == 2:
                        dialer_status = statuses[dialer_name]
                        listener_status = statuses[listener_name]
                        if (
                            listener_ready["fingerprint"] in dialer_status["authenticated"]
                            and dialer_ready["fingerprint"] in listener_status["authenticated"]
                        ):
                            authenticated = True
                            break
                    if any(process.poll() is not None for process in processes.values()):
                        break
                    await asyncio.sleep(0.1)

                if not authenticated:
                    logs_text = "\n".join(
                        f"--- {name} ---\n{logs[name].read_text(errors='replace')}"
                        for name in ("a", "b")
                    )
                    raise AssertionError(f"Python bootstrap peers did not authenticate:\n{logs_text}")

            finally:
                if source is not None:
                    source.close()
                for paths, _handle in workers.values():
                    paths["go"].touch(exist_ok=True)
                    paths["stop"].touch(exist_ok=True)
                for name, process in processes.items():
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.terminate()
                        try:
                            process.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=5)
                for _paths, handle in workers.values():
                    handle.close()


if __name__ == "__main__":
    unittest.main()
