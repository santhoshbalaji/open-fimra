"""Keep the official pre-fire alerts that SACHET carries, in the words of the agency that issued them."""

import html
import json
import re
from datetime import UTC, datetime, timedelta
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from xml.etree import ElementTree

import shapely

from publication_rows import utc_text

SCHEMA = 1
CACHE_FILE = "official-alerts.json"
ALERTS = "official-alerts.json"
AREAS = "official-alert-areas.json"
SITE = "https://sachet.ndma.gov.in/cap_public_website"
LISTING = f"{SITE}/rss/rss_india.xml"
AGENT = {"User-Agent": "Mozilla/5.0 (compatible; cap-reader/1.0)"}
LISTING_BYTES, MESSAGE_BYTES = 2 * 1024**2, 256 * 1024
MAX_ALERTS = 40
SHAPE_BYTES = 2 * 1024**2
# Keep the file of shapes near 400 kB on the way to a phone.
MAX_CORNERS = 30_000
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


def parse_shapes(body):
    """Read the outlines of one message as GeoJSON rings. CAP writes each corner as "latitude,longitude"."""
    rings = []
    for node in ElementTree.fromstring(body).iter():
        if node.tag.rpartition("}")[2] != "polygon":
            continue
        ring = []
        for corner in (node.text or "").split():
            lat, lon = map(float, corner.split(","))
            if not (5 <= lat <= 38 and 67 <= lon <= 99):
                raise ValueError("Alert shape is outside India")
            ring.append([round(lon, 5), round(lat, 5)])
        if len(ring) < 4 or ring[0] != ring[-1]:
            raise ValueError("Alert shape is not closed")
        rings.append(ring)
    return rings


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
        message = messages.get(identifier)
        if message and message["alert"] and message.get("shapes") is None:
            try:
                body, _ = get(f"{SITE}/FetchPolygonXMLFile?identifier={identifier}", SHAPE_BYTES, opener=opener)
                message["shapes"] = parse_shapes(body)
            except (OSError, ValueError, ElementTree.ParseError) as error:
                # The words are complete without the shapes. Try again next time.
                print(f"Shapes of official alert {identifier} not read: {type(error).__name__}", flush=True)
    return {"schema_version": SCHEMA, "checked_at": utc_text(now), "messages": messages}


def touched_districts(db, admin_version, areas):
    """Return the districts that each alert's shapes touch."""
    if not (areas and admin_version and db.execute("""
        SELECT has_column_privilege('ref_admin.units', 'geom', 'SELECT') AS allowed
    """).fetchone()["allowed"]):
        return {}
    found = {}
    for identifier, rings in areas.items():
        shape = shapely.union_all(shapely.make_valid([shapely.Polygon(ring) for ring in rings]))
        found[identifier] = {str(row["lgd_code"]) for row in db.execute("""
            SELECT lgd_code FROM ref_admin.units
            WHERE source_version = %s AND level = 'district' AND ST_Intersects(geom, ST_GeomFromWKB(%s, 4326))
        """, (admin_version, shapely.to_wkb(shape)))}
    return found


def current_alerts(cache, cutoff, places, touched=lambda areas: {}):
    """Return the alerts that still apply with the places they cover, and the shapes of each one."""
    record = read_cache(cache / CACHE_FILE)
    if not record or cutoff - moment(record["checked_at"]) > MAX_AGE:
        return None, None
    messages = [item for item in record["messages"].values() if item["alert"]]
    # A state passes on an alert as an update with the same identifier. That message replaces only the older copy.
    replaced = {identifier for item in messages for identifier in item["alert"]["replaces"] if identifier != item["alert"]["id"]}
    current = sorted((item for item in messages if item["alert"]["kind"] in {"Alert", "Update"}
                      and item["alert"]["id"] not in replaced and moment(item["alert"]["expires"]) > cutoff),
                     key=lambda item: (item["alert"]["sent"], item["alert"]["id"]), reverse=True)
    areas, corners = {}, 0
    for item in current:
        size = sum(map(len, item.get("shapes") or []))
        if size and corners + size <= MAX_CORNERS:
            areas[item["alert"]["id"]] = item["shapes"]
            corners += size
    inside = touched(areas)
    plain = lambda name: re.sub(r"[^a-z]+", " ", name.lower().replace("&", "and")).strip()  # noqa: E731
    states = {plain(place["name"]): place["lgd_code"] for key, place in places.items() if key.startswith("state/")}
    parents = {place["lgd_code"]: place.get("state_lgd_code") for key, place in places.items() if key.startswith("district/")}
    items = []
    for alert in (item["alert"] for item in current):
        area = f" {plain(alert['area'])} "
        named = {code for name, code in states.items() if f" {name} " in area}
        districts = [code for code in alert["districts"] if code in parents]
        # Without codes, the shapes tell which districts of the named states an alert covers.
        districts = districts or sorted(code for code in inside.get(alert["id"], ())
                                        if code in parents and (not named or parents[code] in named))
        items.append({**{key: alert[key] for key in (
            "id", "sender", "event", "headline", "instruction", "area", "sent", "effective", "expires", "url")},
            "states": sorted(filter(None, named | {parents[code] for code in districts})), "districts": districts,
            "shapes": len(areas.get(alert["id"], ()))})
    return ({"schema_version": SCHEMA, "credit": SACHET_SOURCE["credit"], "source_url": SACHET_SOURCE["url"], "items": items},
            {"type": "FeatureCollection", "features": [
                {"type": "Feature", "properties": {"id": identifier},
                 "geometry": {"type": "MultiPolygon", "coordinates": [[ring] for ring in rings]}}
                for identifier, rings in areas.items()]})
