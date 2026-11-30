"""Anonymous source inventory and content checksums."""
import hashlib
import time
from http.client import HTTPException
from datetime import datetime, timezone
from urllib.request import urlopen


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def fingerprint(path):
    with path.open("rb") as stream:
        return {"bytes": path.stat().st_size, "sha256": hashlib.file_digest(stream, "sha256").hexdigest()}


def download(url, path, byte_limit):
    """Stream and hash an upstream asset. Retry transient short reads and timeouts."""
    for attempt in range(3):
        try:
            with urlopen(url, timeout=60) as response, path.open("wb") as stream:
                digest = hashlib.sha256()
                size = 0
                while chunk := response.read(1024 * 1024):
                    size += len(chunk)
                    if size > byte_limit:
                        raise ValueError(f"Source exceeds size limit: {url}")
                    digest.update(chunk)
                    stream.write(chunk)
                expected = response.headers.get("Content-Length")
                if expected is not None and size != int(expected):
                    raise OSError(f"Short download: {url}")
                return {"url": url, "retrieved_at": now(), "bytes": size, "sha256": digest.hexdigest()}
        except (OSError, HTTPException):
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)
