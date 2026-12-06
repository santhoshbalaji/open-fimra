"""Synthetic signed snapshots, retractions and transport limits."""

import base64
import hashlib
import json
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.x509.oid import NameOID

import publication_ground_reports as feeds

NOW = int(datetime(2000, 7, 1, tzinfo=UTC).timestamp())
ISSUER = "example-agency"
HOST = "reports.example.invalid"
URL = f"https://{HOST}/outcomes.json"
EVENT = "IN-2000-AAAAAAAAAAAAAAAAAAAAAAAAAA"
REPORT = {"event_id": EVENT, "outcome": "vegetation_fire", "verified_on": "2000-06-30", "area_class": "under_1_ha"}


def b64(value):
    return base64.b64encode(value).decode()


def fingerprint(key):
    return hashlib.sha256(key.public_key().public_bytes_raw()).hexdigest()


def snapshot(key, *, sequence=1, reports=(REPORT,), issued_at=NOW, issuer=ISSUER):
    payload = json.dumps({"kind": "event_outcomes", "issuer": issuer, "sequence": sequence,
                          "issued_at": issued_at, "reports": reports}).encode()
    return json.dumps({"version": 1, "key_id": fingerprint(key), "payload": b64(payload),
                       "signature": b64(key.sign(feeds.DOMAIN + payload))}).encode()


class GroundReportFeedTests(unittest.TestCase):
    def setUp(self):
        self.key = Ed25519PrivateKey.generate()
        self.public = {fingerprint(self.key): self.key.public_key()}
        self.work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.config = self.work / "registry.json"

    def register(self, *, status="active", key_status="active"):
        self.config.write_text(json.dumps({"version": 1, "agencies": {ISSUER: {
            "display_name": "Example Agency", "feed_url": URL, "status": status,
            "keys": [{"public_key": b64(self.key.public_key().public_bytes_raw()), "status": key_status}],
        }}}))

    def test_verification_rejects_tampering_wrong_key_and_wrong_issuer(self):
        data = snapshot(self.key)
        self.assertEqual(feeds.signed_snapshot(data, ISSUER, self.public, NOW), (1, [REPORT]))
        tampered = json.loads(data)
        payload = base64.b64decode(tampered["payload"]).replace(b"vegetation_fire", b"unverified")
        tampered["payload"] = b64(payload)
        for candidate in (json.dumps(tampered).encode(), snapshot(Ed25519PrivateKey.generate()),
                          snapshot(self.key, issuer="another-agency"), b"x" * (feeds.MAX_FEED_BYTES + 1)):
            with self.assertRaises(ValueError):
                feeds.signed_snapshot(candidate, ISSUER, self.public, NOW)

    def test_schema_vocabulary_and_age(self):
        for reports in ([dict(REPORT, remarks="synthetic")], [dict(REPORT, outcome="other")],
                        [dict(REPORT, area_class="other")], [dict(REPORT, verified_on="2000-06-31")],
                        [dict(REPORT, outcome="unverified")], [dict(REPORT, retracted=True)],
                        [dict(REPORT, event_id="IN-2000-AAAAAAAAAAAAAAAAAAAAAAAAAB")], [REPORT, REPORT]):
            with self.assertRaises(ValueError):
                feeds.signed_snapshot(snapshot(self.key, reports=reports), ISSUER, self.public, NOW)
        with self.assertRaises(ValueError):
            feeds.signed_snapshot(snapshot(self.key), ISSUER, self.public, NOW + feeds.LIFETIME_SECONDS)

    def test_cache_retraction_replay_disable_and_revocation(self):
        self.register()

        def cycle(data, now=NOW):
            return feeds.ground_reports(self.config, self.work, now, download=lambda _: data)

        initial = snapshot(self.key)
        self.assertEqual(cycle(initial)[EVENT][0]["agency"], "Example Agency")
        with self.assertLogs(feeds.LOG, "WARNING"):
            self.assertIn(EVENT, cycle(b"invalid"))
        tombstone = snapshot(self.key, sequence=2, reports=[{"event_id": EVENT, "retracted": True}])
        self.assertEqual(cycle(tombstone), {})
        with self.assertLogs(feeds.LOG, "WARNING"):
            self.assertEqual(cycle(initial), {})
        active = snapshot(self.key, sequence=3)
        self.assertIn(EVENT, cycle(active))
        self.register(key_status="revoked")
        self.assertEqual(cycle(active), {})
        self.register(status="disabled")
        self.assertEqual(cycle(active), {})
        self.register()
        self.assertEqual(cycle(snapshot(self.key, sequence=4, reports=[])), {})
        self.assertEqual(cycle(snapshot(self.key, sequence=5, reports=[REPORT]))[EVENT][0]["area_class"], "under_1_ha")

    def test_destination_restrictions(self):
        for url in ("http://reports.example.invalid/a", "https://127.0.0.1/a", f"https://{HOST}:8000/a",
                    f"https://{HOST}@elsewhere.invalid/a", f"https://{HOST}/x#fragment"):
            with self.assertRaises(ValueError):
                feeds.feed_host(url)
        with patch.object(socket, "getaddrinfo", return_value=[(socket.AF_INET, 0, 0, "", ("10.1.1.1", 443))]):
            with self.assertRaisesRegex(ValueError, "public IP"):
                feeds.public_address(HOST, 1)

    def test_https_transfer_limits(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.headers.get("Cache-Control") != "no-cache":
                    self.send_error(400)
                    return
                if self.path == "/slow":
                    time.sleep(1)
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(feeds.MAX_FEED_BYTES + 1))
                self.end_headers()

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        key = ec.generate_private_key(ec.SECP256R1())
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, HOST)])
        now = datetime.now(UTC)
        cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                .serial_number(1).not_valid_before(now - timedelta(days=1)).not_valid_after(now + timedelta(days=1))
                .add_extension(x509.SubjectAlternativeName([x509.DNSName(HOST)]), critical=False)
                .sign(key, hashes.SHA256()))
        certfile, keyfile = self.work / "cert.pem", self.work / "key.pem"
        certfile.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
        keyfile.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                              serialization.NoEncryption()))
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certfile, keyfile)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        real_run = subprocess.run

        def test_tls(command, **kwargs):
            return real_run([*command, "--cacert", str(certfile), "--connect-to",
                             f"{HOST}:443:127.0.0.1:{server.server_port}"], **kwargs)

        with patch.object(feeds, "public_address", return_value="127.0.0.1"), patch.object(subprocess, "run", test_tls):
            with self.assertRaisesRegex(ValueError, "exceeds byte limit"):
                feeds.fetch(URL)
            started = time.monotonic()
            with self.assertRaisesRegex(ValueError, "timed out|download failed"):
                feeds.fetch(f"https://{HOST}/slow", timeout=0.3)
            self.assertLess(time.monotonic() - started, 0.8)
