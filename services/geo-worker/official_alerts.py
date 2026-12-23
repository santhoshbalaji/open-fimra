"""Keep the official pre-fire alerts that SACHET carries, in the words of the agency that issued them."""

import html
import json
import re
from datetime import UTC, datetime, timedelta
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from xml.etree import ElementTree

from publication_rows import utc_text

SCHEMA = 1
CACHE_FILE = "official-alerts.json"
ALERTS = "official-alerts.json"
SITE = "https://sachet.ndma.gov.in/cap_public_website"
LISTING = f"{SITE}/rss/rss_india.xml"
AGENT = {"User-Agent": "Mozilla/5.0 (compatible; cap-reader/1.0)"}
LISTING_BYTES, MESSAGE_BYTES = 2 * 1024**2, 256 * 1024
MAX_ALERTS = 40
# After this the agency may have cancelled an alert without us knowing.
MAX_AGE = timedelta(hours=24)
TEXT_LIMIT = 600
# The listing changes format between HTML and RSS. Both link each headline to its message.
ITEM = re.compile(r"FetchXMLFile\?identifier=(\d{6,24})")
FIRE = re.compile(r"\bforest[\s-]*fires?\b|\bpre[\s-]*fire\b|\bwild[\s-]*fires?\b", re.I)
CAP = "{urn:oasis:names:tc:emergency:cap:1.2}"
SACHET_SOURCE = {
    "id": "ndma_sachet", "dataset": "SACHET CAP alert feed", "terms": "Marked as public domain in the footer of the feed",
    "url": "https://sachet.ndma.gov.in/",
    "credit": "Alerts by the agency named on each one, through SACHET, National Disaster Management Authority (NDMA), India.",
    "use": "Official pre-fire alerts, quoted without changes.",
}


def words(text):
    """Read plain text. Some messages hold escaped HTML spaces."""
    return " ".join(html.unescape(html.unescape(text or "")).split())


def get(url, limit, etag=None, opener=urlopen):
    """Return the body and its ETag, or None when the cached copy is still right."""
    headers = {**AGENT, **({"If-None-Match": etag} if etag else {})}
    try:
        with opener(Request(url, headers=headers), timeout=30) as response:
            body = response.read(limit + 1)
            if len(body) > limit:
                raise ValueError("SACHET response exceeds the byte limit")
            return body, response.headers.get("ETag")
    except HTTPError as error:
        if error.code == 304:
            error.close()
            return None
        raise


def fire_items(listing):
    """Find the messages about forest fires in a listing, newest first."""
    text = listing.decode("utf-8", "replace")
    found = list(ITEM.finditer(text))
    ids = []
    for index, match in enumerate(found):
        # RSS puts the title before the link, and the HTML page puts it inside.
        before = text.rfind("<item", 0, match.start())
        start = before if before > (found[index - 1].end() if index else -1) else match.start()
        end = found[index + 1].start() if index + 1 < len(found) else match.end() + 4000
        stop = text.find("</item>" if start == before else "</a>", match.end(), end)
        if FIRE.search(text[start:stop if stop != -1 else end]) and match[1] not in ids:
            ids.append(match[1])
    return ids[:MAX_ALERTS]


def moment(value):
    stamp = datetime.fromisoformat(value.strip())
    if stamp.tzinfo is None:
        raise ValueError("Alert time has no zone")
    return stamp.astimezone(UTC)


def parse_alert(body, identifier):
    """Read one CAP 1.2 message. Return None when it is not a public message about forest fires."""
    root = ElementTree.fromstring(body)
    text = lambda node, name: words(node.findtext(CAP + name))  # noqa: E731
    if root.tag != CAP + "alert" or text(root, "status") != "Actual" or text(root, "scope") != "Public":
        return None
    infos = root.findall(CAP + "info")
    if not infos:
        return None
    info = next((item for item in infos if text(item, "language").lower().startswith("en")), infos[0])
    headline, event = text(info, "headline"), text(info, "event")
    if not (headline and FIRE.search(f"{event} {headline}")):
        return None
    districts = {words(code.findtext(CAP + "value")) for code in info.iter(CAP + "geocode")
                 if words(code.findtext(CAP + "valueName")) == "LGD District Code"}
    # A reference can be a bare identifier or "sender,identifier,sent".
    references = re.findall(r"IN-(\d{6,24})", text(root, "references"))
    return {
        "id": identifier, "kind": text(root, "msgType"), "sender": text(root, "sender")[:120], "event": event[:120],
        "headline": headline[:TEXT_LIMIT], "instruction": text(info, "instruction")[:TEXT_LIMIT],
        "area": "; ".join(filter(None, (text(area, "areaDesc") for area in info.findall(CAP + "area"))))[:TEXT_LIMIT],
        "districts": sorted(code for code in districts if code.isascii() and code.isdigit()),
        "sent": utc_text(moment(text(root, "sent"))),
        "effective": utc_text(moment(text(info, "effective") or text(root, "sent"))),
        "expires": utc_text(moment(text(info, "expires"))),
        "replaces": references, "url": f"{SITE}/FetchXMLFile?identifier={identifier}",
    }


def read_cache(path):
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
        return record if record["schema_version"] == SCHEMA else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def refresh(cache, now, opener=urlopen):
    """Read the listing and each fire message. The feed asks readers to keep a copy and to send its ETag."""
    previous = read_cache(cache / CACHE_FILE) or {"messages": {}}
    messages = {key: item for key, item in previous["messages"].items()
                if item["alert"] is None and item["seen"] > utc_text(now - timedelta(days=30))
                or item["alert"] and moment(item["alert"]["expires"]) > now}
    listed = fire_items(get(LISTING, LISTING_BYTES, opener=opener)[0])
    for identifier in dict.fromkeys([*listed, *messages]):
        known = messages.get(identifier)
        if known and known["alert"] is None:
            continue
        try:
            found = get(f"{SITE}/FetchXMLFile?identifier={identifier}", MESSAGE_BYTES, known and known["etag"], opener)
            if found:
                alert = parse_alert(found[0], identifier)
                messages[identifier] = {"etag": found[1], "alert": alert, "seen": utc_text(now)}
        except (OSError, ValueError, ElementTree.ParseError) as error:
            # One bad message must not hide the others. A known one stays as it was.
            print(f"Official alert {identifier} not read: {type(error).__name__}", flush=True)
    return {"schema_version": SCHEMA, "checked_at": utc_text(now), "messages": messages}


def current_alerts(cache, cutoff, places):
    """Return the alerts that still apply, with the states they name."""
    record = read_cache(cache / CACHE_FILE)
    if not record or cutoff - moment(record["checked_at"]) > MAX_AGE:
        return None
    alerts = [item["alert"] for item in record["messages"].values() if item["alert"]]
    replaced = {identifier for alert in alerts for identifier in alert["replaces"]}
    plain = lambda name: re.sub(r"[^a-z]+", " ", name.lower().replace("&", "and")).strip()  # noqa: E731
    states = {plain(place["name"]): place["lgd_code"] for key, place in places.items() if key.startswith("state/")}
    parents = {place["lgd_code"]: place.get("state_lgd_code") for key, place in places.items() if key.startswith("district/")}
    items = []
    for alert in alerts:
        if alert["kind"] not in {"Alert", "Update"} or alert["id"] in replaced or moment(alert["expires"]) <= cutoff:
            continue
        area = f" {plain(alert['area'])} "
        districts = [code for code in alert["districts"] if code in parents]
        named = {code for name, code in states.items() if f" {name} " in area} | {parents[code] for code in districts}
        items.append({**{key: alert[key] for key in (
            "id", "sender", "event", "headline", "instruction", "area", "sent", "effective", "expires", "url")},
            "states": sorted(filter(None, named)), "districts": districts})
    return {"schema_version": SCHEMA, "credit": SACHET_SOURCE["credit"], "source_url": SACHET_SOURCE["url"],
            "items": sorted(items, key=lambda item: (item["sent"], item["id"]), reverse=True)}
