#!/usr/bin/env python3
"""Replay the Fire Map's public file requests with concurrent cold clients."""

import argparse
import gzip
import http.client
import json
import math
import re
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from time import perf_counter
from urllib.parse import urlsplit


class ReplayError(Exception):
    pass


def replay(base, origin, timeout, start):
    connection_type = http.client.HTTPSConnection if base.scheme == "https" else http.client.HTTPConnection
    connection = connection_type(base.hostname, base.port, timeout=timeout)
    root = base.path.rstrip("/") + "/"
    timings = []
    cache = Counter()
    step = "pointer"

    def get(label, path, span=None, total=None):
        nonlocal step
        step = label
        headers = {"Origin": origin, "Accept-Encoding": "gzip" if span is None else "identity"}
        if span is not None:
            headers["Range"] = f"bytes={span[0]}-{span[1]}"
        began = perf_counter()
        connection.request("GET", root + path, headers=headers)
        with connection.getresponse() as response:
            expected = 200 if span is None else 206
            if response.status != expected:
                raise ReplayError(f"HTTP {response.status}, expected {expected}")
            if response.getheader("Access-Control-Allow-Origin") not in (origin, "*"):
                raise ReplayError("missing or incorrect CORS header")
            cache_status = response.getheader("CF-Cache-Status", "").upper()
            if cache_status in {"HIT", "MISS", "EXPIRED", "UPDATING", "STALE", "REVALIDATED", "BYPASS", "DYNAMIC"}:
                cache[cache_status] += 1
            if span is not None:
                match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.getheader("Content-Range", ""))
                if not match or response.getheader("Content-Encoding", "identity") != "identity":
                    raise ReplayError("missing Content-Range or unexpected compression")
                first, last, size = map(int, match.groups())
                body = response.read()
                if (first != span[0] or last != min(span[1], size - 1) or
                        len(body) != last - first + 1 or (total is not None and size != total)):
                    raise ReplayError("response bytes do not match requested range")
                result = size
            elif label == "pointer":
                body = response.read()
                if response.getheader("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
                result = json.loads(body)
            else:
                while response.read(64 * 1024):
                    pass
                result = None
        timings.append((label, perf_counter() - began))
        return result

    def pin(name):
        if not isinstance(name, str) or not name.startswith(f"v/{version}/") or not re.fullmatch(r"[\w./-]+", name):
            raise ReplayError("invalid versioned file path")
        if any(part in ("", ".", "..") for part in name.split("/")):
            raise ReplayError("invalid versioned file path")
        return name

    start.wait()
    began = perf_counter()
    try:
        pointer = get("pointer", "latest.json")
        version = pointer["version"]
        if not re.fullmatch(r"[A-Za-z0-9_-]+", version):
            raise ReplayError("invalid version")
        step = "overview"
        get(step, pin(pointer["h3"]["3"]))
        step = "24h points"
        get(step, pin(pointer["points_24h"]))
        step = "7d range"
        weekly = pin(pointer["points_7d"])
        # FlatGeobuf's reader starts with the header and top index levels. A
        # second read samples feature bytes, including on very small publications.
        total = get(step, weekly, (0, 12_943))
        get(step, weekly, (max(0, total - 4096), total - 1), total)
        timings.append(("session", perf_counter() - began))
        return timings, cache, None
    except ReplayError as error:
        return timings, cache, f"{step}: {error}"
    except (KeyError, TypeError, ValueError):
        return timings, cache, f"{step}: invalid publication data"
    except (OSError, EOFError, http.client.HTTPException) as error:
        return timings, cache, f"{step}: {type(error).__name__}"
    finally:
        connection.close()


def percentile(samples, fraction):
    return sorted(samples)[math.ceil(len(samples) * fraction) - 1] * 1000


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base_url", help="HTTP(S) publication root, including /published/")
    parser.add_argument("--clients", type=int, default=8, help="number of simultaneous clients")
    parser.add_argument("--origin", default="https://fimra.cloud", help="site origin to send for CORS")
    parser.add_argument("--timeout", type=float, default=20, help="socket timeout in seconds")
    args = parser.parse_args()
    try:
        base = urlsplit(args.base_url)
        valid = (base.scheme in ("http", "https") and base.hostname and not
                 (base.username or base.password or base.query or base.fragment))
        base.port  # Validate explicitly before the worker threads start.
    except ValueError:
        valid = False
    if not valid or args.clients < 1 or not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("use an HTTP(S) publication root, at least one client and a positive timeout")

    start = Event()
    timings = defaultdict(list)
    errors = Counter()
    cache = Counter()
    with ThreadPoolExecutor(max_workers=args.clients) as executor:
        try:
            clients = [executor.submit(replay, base, args.origin, args.timeout, start) for _ in range(args.clients)]
        finally:
            start.set()
        for client in clients:
            samples, statuses, error = client.result()
            for label, elapsed in samples:
                timings[label].append(elapsed)
            cache.update(statuses)
            if error:
                errors[error] += 1
    for label, samples in timings.items():
        print(f"{label}: {len(samples)} OK, p50 {percentile(samples, .50):.1f} ms, p95 {percentile(samples, .95):.1f} ms")
    if cache:
        print("CF-Cache-Status: " + ", ".join(f"{label} {count}" for label, count in sorted(cache.items())))
    print(f"{args.clients} clients, {sum(errors.values())} failed")
    for error, count in errors.items():
        print(f"{count} × {error}")
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
