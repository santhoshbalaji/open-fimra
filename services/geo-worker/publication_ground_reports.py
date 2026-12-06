"""Pull bounded signed agency outcome snapshots and keep their private replay state."""

import base64
import binascii
import hashlib
import ipaddress
import json
import logging
import os
import re
import socket
import subprocess
import tempfile
import threading
import time
from collections import defaultdict
from datetime import UTC, date, datetime
from queue import Empty, Queue
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from publication_files import sync

MAX_FEED_BYTES = 1024 * 1024
MAX_REGISTRY_BYTES = 64 * 1024
MAX_AGENCIES = 16
MAX_REPORTS = 4096
FETCH_SECONDS = 4
LIFETIME_SECONDS = 48 * 3600
DOMAIN = b"open-fimra:agency-exchange:v1\0"
ISSUER = re.compile(r"[a-z][a-z0-9-]{0,39}")
EVENT_ID = re.compile(r"IN-[0-9]{4}-[A-Z2-7]{25}[AEIMQUY4]")
HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}", re.I | re.ASCII)
OUTCOMES = ("vegetation_fire", "not_vegetation_fire", "agricultural_or_controlled", "unverified")
AREA_CLASSES = ("under_1_ha", "1_to_under_10_ha", "10_to_under_100_ha", "100_ha_or_more")
LOG = logging.getLogger(__name__)
DNS_SLOTS = threading.BoundedSemaphore(2)
GLOBAL_IPV6 = ipaddress.IPv6Network("2000::/3")


class GroundFeedError(ValueError):
    """A controlled message safe to include in operator logs."""


def object_pairs(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise GroundFeedError("duplicate JSON field")
    return obj


def parse_json(data):
    return json.loads(data.decode("utf-8"), object_pairs_hook=object_pairs)


def fields(obj, required, optional=()):
    if not isinstance(obj, dict) or set(required) - obj.keys() or obj.keys() - set(required) - set(optional):
        raise GroundFeedError("unexpected schema fields")


def decode_base64(value, size=None):
    if not isinstance(value, str):
        raise GroundFeedError("invalid Base64 field")
    try:
        raw = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise GroundFeedError("invalid Base64 field") from None
    if (size is not None and len(raw) != size) or base64.b64encode(raw).decode() != value:
        raise GroundFeedError("invalid Base64 field")
    return raw


def feed_host(url):
    if not isinstance(url, str) or not re.fullmatch(r"[!-~]{1,512}", url) or "\\" in url:
        raise GroundFeedError("invalid feed URL")
    parsed = urlsplit(url)
    host = parsed.hostname
    if (parsed.scheme != "https" or not host or not HOST.fullmatch(host) or parsed.fragment
            or parsed.netloc.lower() not in (host, f"{host}:443")):
        raise GroundFeedError("feed URL must use public HTTPS on port 443")
    return host


def read_bounded(path, limit):
    with path.open("rb") as file:
        data = file.read(limit + 1)
    if len(data) > limit:
        raise GroundFeedError("file exceeds byte limit")
    return data


def registry(path):
    config = parse_json(read_bounded(path, MAX_REGISTRY_BYTES))
    fields(config, ("version", "agencies"))
    agencies = config["agencies"]
    if type(config["version"]) is not int or config["version"] != 1 or not isinstance(agencies, dict) or len(agencies) > MAX_AGENCIES:
        raise GroundFeedError("invalid agency registry")
    used = set()
    for issuer, agency in agencies.items():
        fields(agency, ("display_name", "feed_url", "status", "keys"))
        name, keys = agency["display_name"], agency["keys"]
        if (not ISSUER.fullmatch(issuer) or not isinstance(name, str) or not name or len(name) > 100
                or name.strip() != name or any(not char.isprintable() for char in name)
                or agency["status"] not in ("active", "disabled") or not isinstance(keys, list) or len(keys) > 4):
            raise GroundFeedError("invalid agency registration")
        feed_host(agency["feed_url"])
        trusted = {}
        for key in keys:
            fields(key, ("public_key", "status"))
            raw = decode_base64(key["public_key"], 32)
            fingerprint = hashlib.sha256(raw).hexdigest()
            if fingerprint in used or key["status"] not in ("active", "revoked"):
                raise GroundFeedError("invalid or reused agency key")
            used.add(fingerprint)
            if key["status"] == "active":
                trusted[fingerprint] = Ed25519PublicKey.from_public_bytes(raw)
        agency["keys"] = trusted
    return agencies


def public_address(host, timeout):
    if not DNS_SLOTS.acquire(blocking=False):
        raise GroundFeedError("feed DNS is busy")
    result = Queue(maxsize=1)

    def resolve():
        try:
            result.put(socket.getaddrinfo(host, 443, socket.AF_UNSPEC, socket.SOCK_STREAM))
        except OSError:
            result.put([])
        finally:
            DNS_SLOTS.release()

    threading.Thread(target=resolve, daemon=True).start()
    try:
        addresses = [ipaddress.ip_address(item[4][0]) for item in result.get(timeout=timeout)]
    except Empty:
        raise GroundFeedError("feed DNS timed out") from None
    if not addresses or any(
        not addr.is_global or addr.is_multicast or addr.is_reserved
        or (addr.version == 6 and (addr not in GLOBAL_IPV6 or addr.sixtofour or addr.teredo))
        for addr in addresses
    ):
        raise GroundFeedError("feed DNS did not resolve to public IP addresses")
    return str(min(addresses, key=lambda addr: addr.version))


def fetch(url, *, timeout=FETCH_SECONDS):
    started = time.monotonic()
    host = feed_host(url)
    address = public_address(host, timeout)
    if ":" in address:
        address = f"[{address}]"
    remaining = timeout - (time.monotonic() - started)
    if remaining <= 0:
        raise GroundFeedError("feed download timed out")
    # Pin the validated address while retaining HTTPS hostname verification.
    # The transfer timer covers slow headers and chunked/trickled bodies.
    try:
        response = subprocess.run(
            ["curl", "-q", "--silent", "--fail", "--globoff", "--proto", "=https", "--noproxy", "*",
             "--max-redirs", "0", "--max-time", f"{remaining:.3f}",
             "--max-filesize", str(MAX_FEED_BYTES), "--resolve", f"{host}:443:{address}",
             "--header", "Cache-Control: no-cache", "--write-out", "%{http_code}", "--url", url],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=remaining,
            check=False,
        )
    except subprocess.TimeoutExpired:
        raise GroundFeedError("feed download timed out") from None
    if response.returncode == 28:
        raise GroundFeedError("feed download timed out")
    if response.returncode == 63 or len(response.stdout) > MAX_FEED_BYTES + 3:
        raise GroundFeedError("feed exceeds byte limit")
    if response.returncode or response.stdout[-3:] != b"200":
        raise GroundFeedError("feed download failed")
    return response.stdout[:-3]


def signed_snapshot(data, issuer, keys, now):
    if len(data) > MAX_FEED_BYTES:
        raise GroundFeedError("feed exceeds byte limit")
    envelope = parse_json(data)
    fields(envelope, ("version", "key_id", "payload", "signature"))
    key_id = envelope["key_id"]
    if (type(envelope["version"]) is not int or envelope["version"] != 1
            or not isinstance(key_id, str) or key_id not in keys):
        raise GroundFeedError("unknown feed version or signing key")
    payload = decode_base64(envelope["payload"])
    try:
        keys[key_id].verify(decode_base64(envelope["signature"], 64), DOMAIN + payload)
    except InvalidSignature:
        raise GroundFeedError("feed signature verification failed") from None
    snapshot = parse_json(payload)
    fields(snapshot, ("kind", "issuer", "sequence", "issued_at", "reports"))
    sequence, issued_at, reports = (snapshot[k] for k in ("sequence", "issued_at", "reports"))
    if (snapshot["issuer"] != issuer or snapshot["kind"] != "event_outcomes"
            or type(sequence) is not int or not 1 <= sequence <= 2**63 - 1 or type(issued_at) is not int
            or not now - LIFETIME_SECONDS < issued_at <= now + 300
            or not isinstance(reports, list) or len(reports) > MAX_REPORTS):
        raise GroundFeedError("invalid or expired outcome snapshot")
    today = datetime.fromtimestamp(issued_at, UTC).date()
    found = set()
    for report in reports:
        fields(report, ("event_id",), ("retracted", "outcome", "verified_on", "area_class"))
        event = report["event_id"]
        if not isinstance(event, str) or not EVENT_ID.fullmatch(event) or event in found:
            raise GroundFeedError("invalid or duplicate public event ID")
        found.add(event)
        if report.get("retracted") is True:
            fields(report, ("event_id", "retracted"))
            continue
        fields(report, ("event_id", "outcome", "verified_on"), ("area_class",))
        outcome, day = report["outcome"], report["verified_on"]
        if (outcome not in OUTCOMES or not isinstance(day, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day)
                or date.fromisoformat(day) > today):
            raise GroundFeedError("invalid outcome or verification date")
        if ("area_class" in report and (report["area_class"] not in AREA_CLASSES
                or outcome not in ("vegetation_fire", "agricultural_or_controlled"))):
            raise GroundFeedError("invalid burned-area class")
    return sequence, reports


def save_cache(path, sequence, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".feed-", delete=False) as file:
        temporary = file.name
        try:
            file.write(str(sequence).encode() + b"\n" + data)
            file.flush()
            os.fsync(file.fileno())
            os.replace(temporary, path)
            sync(path.parent)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)


def feed_reports(path, issuer, agency, now, download):
    previous, cached = 0, b""
    if path.is_file():
        previous_bytes, _, cached = read_bounded(path, MAX_FEED_BYTES + 20).partition(b"\n")
        previous = int(previous_bytes)
    try:
        data = download(agency["feed_url"])
        sequence, reports = signed_snapshot(data, issuer, agency["keys"], now)
        if sequence < previous or (sequence == previous and data != cached):
            raise GroundFeedError("feed sequence replay or conflict")
        if sequence > previous:
            save_cache(path, sequence, data)
        return reports
    except (OSError, ValueError, RecursionError) as error:
        # Exception details can contain untrusted JSON values.
        reason = error if isinstance(error, GroundFeedError) else type(error).__name__
        LOG.warning("Ground report feed rejected for %s (%s)", issuer, reason)
    if cached:
        try:
            _, reports = signed_snapshot(cached, issuer, agency["keys"], now)
            return reports
        except (ValueError, RecursionError):
            LOG.warning("Cached ground report feed is unusable for %s", issuer)
    return []


def ground_reports(config, work, now, *, download=fetch):
    if config is None:
        return {}
    try:
        agencies = registry(config)
    except (OSError, ValueError, RecursionError):
        LOG.warning("Ground report registry could not be read or validated")
        return {}
    cache = work / "ground-reports"
    try:
        cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    except OSError:
        LOG.warning("Private ground report cache directory is unavailable")
        return {}
    by_event = defaultdict(list)
    for issuer, agency in sorted(agencies.items()):
        if agency["status"] != "active" or not agency["keys"]:
            continue
        try:
            reports = feed_reports(cache / issuer, issuer, agency, now, download)
        except (OSError, ValueError):
            LOG.warning("Private ground report cache is unreadable for %s", issuer)
            continue
        for report in reports:
            if not report.get("retracted"):
                public = {key: value for key, value in report.items() if key != "event_id"}
                by_event[report["event_id"]].append({"agency": agency["display_name"], **public})
    return dict(by_event)
