"""Build a bounded, static OGC API Features layout from public products."""

import heapq
import os
import re
import shutil
import tempfile
from datetime import datetime, timedelta
from itertools import chain
from pathlib import Path
from urllib.parse import urlsplit

from publication_events import TIERS, event_season_start, in_page_scope
from publication_files import digest, read_json, sync, sync_tree, write_json
from publication_formats import MAP_POINT_TEXT, parquet_rows
from publication_objects import ObjectStore
from publication_rights import CC_BY, CREDIT, RIGHTS_URL
from publication_rows import compact, utc_text

# Bump when changing the generated links or item document layout.
LAYOUT = 1
BUNDLE = re.compile(r"ogc-[0-9a-f]{64}")
DEFAULT_URL = "https://data.fimra.cloud/published/ogc"
JSON = "application/json"
GEOJSON = "application/geo+json"
OPENAPI = "application/vnd.oai.openapi+json;version=3.0"
CRS = "http://www.opengis.net/def/crs/OGC/1.3/CRS84"
DAY = timedelta(days=1)
RECENT_DAYS = 7
PAGE_SIZE = 250
POINT_CAP = 1000
EVENT_CAP = 500
TITLE = "Open FIMRA Fire Map"
QUERY_NOTE = (
    "Choose a collection for its fixed time window. The static files ignore query parameters, "
    "including bbox, datetime and limit. Follow the next link for more features."
)
POINT_FIELDS = (*MAP_POINT_TEXT, "observed_at", "tree_cover_share")
EVENT_FIELDS = ("first_seen", "last_seen", "tier", "viirs_count", "tree_cover_count", "tree_cover_share",
                "state_name", "state_lgd_code", "district_name", "district_lgd_code")


def publication_url(value):
    url = urlsplit(value.rstrip("/"))
    if (url.scheme not in {"http", "https"} or not url.hostname or url.username is not None
            or url.query or url.fragment or url.path != "/published/ogc"):
        raise ValueError("FIMRA_PUBLISH_OGC_URL must be an HTTP(S) URL ending in /published/ogc")
    return url.geturl()


def link(rel, href, media=JSON, **fields):
    return {"rel": rel, "href": href, "type": media, **fields}


def terms():
    return [link("license", CC_BY, "text/html"),
            link("describedby", RIGHTS_URL, "text/html", title="Reuse terms and source credits")]


def point_feature(row):
    properties = {key: row[key] for key in POINT_FIELDS if row[key] is not None}
    properties["observed_at"] = utc_text(row["observed_at"])
    return feature(row["hotspot_id"], [row["longitude"], row["latitude"]], properties)


def feature(item_id, location, properties):
    return {"type": "Feature", "id": item_id, "geometry": {"type": "Point", "coordinates": location},
            "properties": properties}


def point_buckets(days, cutoff):
    # Retain only the top candidates per UTC day. All rolling lower bounds
    # are monotonic within a day, so older candidates cannot enter a top list.
    def key(row):
        return row["observed_at"], int(row["hotspot_id"])

    groups = {}
    for age in range(RECENT_DAYS + 1):
        day = cutoff.date() - age * DAY
        path = days.get(day.isoformat())
        rows = parquet_rows(path / "points.geoparquet", [*POINT_FIELDS, "longitude", "latitude"]) if path else ()
        groups[day] = heapq.nlargest(POINT_CAP + 1, (r for r in rows if r["observed_at"] <= cutoff), key=key)
    for name, hours, label in (("hotspots-24h", 24, "24 hours"), ("hotspots-7d", 168, "7 days")):
        start = cutoff - timedelta(hours=hours)
        available = chain.from_iterable(groups.values())
        selected = heapq.nlargest(POINT_CAP + 1, (r for r in available if start < r["observed_at"]), key=key)
        yield (name, f"Hotspots in forest or tree cover · last {label}", "hotspot_points",
               [utc_text(start), utc_text(cutoff)], POINT_CAP, list(map(point_feature, selected)))
    for day, rows in list(groups.items())[1:]:
        start = day.isoformat() + "T00:00:00Z"
        end = (day + DAY).isoformat() + "T00:00:00Z"
        yield (f"hotspots-{day.isoformat()}", f"Hotspots in forest or tree cover · {day.isoformat()} UTC", "hotspot_points",
               [start, end], POINT_CAP, list(map(point_feature, rows)))


def event_bucket(root, catalogue, cutoff, scope):
    current = read_json(root / "v" / catalogue / "events" / ".refs.json")["current"]
    season = event_season_start(cutoff, scope)
    cache = root / ".publisher" / "ogc-event-order.json"
    prior = read_json(cache) if cache.is_file() else {}
    order = {}
    # Match the catalogue's page scope even while its bounded scope sweep
    # is still retiring old entries. Never read a private ledger geometry.
    for event_id, entry in current.items():
        key = entry[1]
        cached = prior.get(event_id)
        if not cached or cached[0] != key:
            core = read_json(root / "v" / key / "events" / event_id / "summary.json")
            cached = [key, core["last_seen"], core["tier"]]
        order[event_id] = cached
    if order != prior:
        pending = cache.with_suffix(".tmp")
        write_json(pending, order)
        sync(pending)
        pending.replace(cache)
        sync(cache.parent)
    events = ((seen, event_id) for event_id, (_, seen, tier) in order.items()
              if tier in TIERS and in_page_scope({"last_seen": seen, "tier": tier}, season))
    selected = heapq.nlargest(EVENT_CAP + 1, events, key=lambda item: (datetime.fromisoformat(item[0]), item[1]))
    features = []
    for _, event_id in selected:
        _, key, location, *_ = current[event_id]
        core = read_json(root / "v" / key / "events" / event_id / "summary.json")
        features.append(feature(event_id, location, {key: core[key] for key in EVENT_FIELDS if core.get(key) is not None}))
    times = [
        utc_text(min(datetime.fromisoformat(f["properties"]["first_seen"]) for f in features[:EVENT_CAP])),
        utc_text(max(datetime.fromisoformat(f["properties"]["last_seen"]) for f in features[:EVENT_CAP])),
    ] if features else [None, None]
    return "fire-events", "Published fire events", "fire_events", times, EVENT_CAP, features


def openapi(base):
    def get(summary, media=JSON, ref=None, parameters=()):
        schema = {"$ref": f"#/components/schemas/{ref}"} if ref else {"type": "object"}
        operation = {"summary": summary, "responses": {
            "200": {"description": summary, "content": {media: {"schema": schema}}},
        }}
        if parameters:
            operation["parameters"] = [
                {"name": name, "in": "path", "required": True, "schema": {"type": "string"}} for name in parameters
            ]
            operation["responses"]["404"] = {"description": "Collection or feature unavailable"}
        return {"get": operation}

    return {
        "openapi": "3.0.3",
        "info": {"title": TITLE, "version": str(LAYOUT), "description": QUERY_NOTE,
                 "license": {"name": "CC BY 4.0", "url": CC_BY}},
        "servers": [{"url": base}],
        "paths": {
            "/": get("Landing page"), "/api": get("OpenAPI document", OPENAPI),
            "/conformance": get("Conformance statement"), "/collections": get("List collections"),
            "/collections/{collectionId}": get("Describe a collection", parameters=("collectionId",)),
            "/collections/{collectionId}/items": get(
                "Read the first fixed page of features", GEOJSON, "FeatureCollection", ("collectionId",)),
            "/collections/{collectionId}/items/{featureId}": get(
                "Read a feature by its public ID", GEOJSON, "Feature", ("collectionId", "featureId")),
        },
        "components": {"schemas": {
            "Feature": {"type": "object", "required": ["type", "id", "geometry", "properties"], "properties": {
                "type": {"type": "string", "enum": ["Feature"]}, "id": {"type": "string"},
                "geometry": {"type": "object"}, "properties": {"type": "object"},
            }},
            "FeatureCollection": {"type": "object", "required": ["type", "features", "links"], "properties": {
                "type": {"type": "string", "enum": ["FeatureCollection"]},
                "features": {"type": "array", "items": {"$ref": "#/components/schemas/Feature"}},
                "links": {"type": "array", "items": {"type": "object"}},
                "numberMatched": {"type": "integer"}, "numberReturned": {"type": "integer"},
            }},
        }},
    }


def write_bundle(staged, store, item_links, base, collection, features, truncated):
    # The complete ordered feature set determines the immutable page
    # namespace. Both directions of pagination stay in that namespace.
    bundle = "ogc-" + digest([LAYOUT, base, collection, PAGE_SIZE, features, truncated])
    target = store.root / "v" / bundle
    if target.is_dir():
        return bundle
    live = f"{base}/collections/{collection}"
    immutable = f"{base.removesuffix('/ogc')}/v/{bundle}"
    stage = staged / bundle
    stage.mkdir()
    items = stage / "items"
    items.mkdir()
    objects = []
    for item in features:
        item_id = item["id"]
        uri = f"{live}/items/{item_id}"
        links = [link("self", uri, GEOJSON), link("alternate", uri + ".geojson", GEOJSON),
                 link("collection", live), *terms()]
        data = (compact({**item, "links": links}) + "\n").encode("utf-8")
        path = store.bytes("feature.geojson", data)["path"]
        item_links.append((items / f"{item_id}.geojson", path))
        objects.append(path)
    pages = max(1, (len(features) + PAGE_SIZE - 1) // PAGE_SIZE)
    names = ["items.geojson", *(f"page-{number}.geojson" for number in range(2, pages + 1))]
    for index, name in enumerate(names):
        links = [link("self", f"{immutable}/{name}", GEOJSON), link("collection", live), *terms()]
        if index:
            links.append(link("prev", f"{immutable}/{names[index - 1]}", GEOJSON))
        if index + 1 < pages:
            links.append(link("next", f"{immutable}/{names[index + 1]}", GEOJSON))
        page = features[index * PAGE_SIZE:(index + 1) * PAGE_SIZE]
        write_json(stage / name, {"type": "FeatureCollection", "features": page, "links": links,
                                  "numberMatched": len(features), "numberReturned": len(page),
                                  "truncated": truncated})
    write_json(stage / ".objects.json", objects)
    return bundle


def write_ogc(stage, root, base, cutoff, days, rights, rights_path, catalogue, event_cutoff, event_scope):
    folder = stage / "ogc"
    collections = folder / "collections"
    collections.mkdir(parents=True)
    descriptions, bundles = [], []
    buckets = point_buckets(days, cutoff)
    if catalogue:
        buckets = chain(buckets, (event_bucket(root, catalogue, event_cutoff, event_scope),))
    work = root / ".publisher"
    with tempfile.TemporaryDirectory(prefix="stage-ogc-", dir=work) as temp:
        staged = Path(temp) / "bundles"
        staged.mkdir()
        store = ObjectStore(root, Path(temp) / "assets")
        item_links = []
        for collection, title, dataset, interval, cap, selected in buckets:
            features = selected[:cap]
            truncated = len(selected) > cap
            bundle = write_bundle(staged, store, item_links, base, collection, features, truncated)
            bundles.append(bundle)
            (collections / collection).symlink_to(f"../../../{bundle}", target_is_directory=True)
            current = f"{base}/collections/{collection}"
            coordinates = [item["geometry"]["coordinates"] for item in features]
            bounds = [min(c[0] for c in coordinates), min(c[1] for c in coordinates),
                      max(c[0] for c in coordinates), max(c[1] for c in coordinates)] if coordinates else [-180, -90, 180, 90]
            credits = set(rights["datasets"][dataset])
            description = {
                "id": collection, "title": title, "itemType": "feature",
                "description": f"Up to {cap:,} features, newest first. {QUERY_NOTE}",
                "extent": {"spatial": {"bbox": [bounds], "crs": CRS},
                           "temporal": {"interval": [interval]}},
                "crs": [CRS], "pageSize": PAGE_SIZE, "featureCap": cap, "truncated": truncated, "attribution": CREDIT,
                "sources": [source for source in rights["upstream"] if source["id"] in credits],
                "links": [link("self", current), link("items", current + "/items", GEOJSON),
                          link("alternate", current + ".json", title="Collection as a JSON file"),
                          link("describedby", f"{base.removesuffix('/ogc')}/{rights_path}", title="Snapshot rights"),
                          *terms()],
            }
            descriptions.append(description)
            write_json(collections / f"{collection}.json", description)
        store.commit()
        # Flush newly staged objects before adding secondary hard links.
        for target, path in item_links:
            target.hardlink_to(root / path)
        pending = list(staged.iterdir())
        if pending:
            sync_tree(staged)
            for bundle in pending:
                bundle.rename(root / "v" / bundle.name)
            sync(root / "v")
            sync(work)
    write_json(folder / "collections.json", {"links": [link("self", base + "/collections")],
                                             "collections": descriptions})
    write_json(folder / "conformance.json", {"conformsTo": [], "description": QUERY_NOTE,
                                            "links": [link("self", base + "/conformance")]})
    write_json(folder / "api.json", openapi(base))
    write_json(folder / "index.json", {
        "title": TITLE, "description": QUERY_NOTE, "links": [
            link("self", base), link("service-desc", base + "/api", OPENAPI),
            link("conformance", base + "/conformance"), link("data", base + "/collections"),
            link("alternate", "https://fimra.cloud/data/#gis", "text/html", title="GIS access guide"),
            *terms(),
        ],
    })
    return bundles


def promote_ogc(root, version, enabled):
    entry = root / "ogc"
    if not enabled:
        if entry.is_symlink():
            entry.unlink()
            sync(root)
        return
    target = f"v/{version}/ogc"
    if entry.is_symlink() and os.readlink(entry) == target:
        return
    temporary = root / ".ogc.link"
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(target, target_is_directory=True)
    temporary.replace(entry)
    sync(root)


def prune_bundles(root, retirement, live):
    versions = root / "v"
    bundles = {path.name for path in versions.iterdir() if BUNDLE.fullmatch(path.name)}
    expired = set(retirement.expired("ogc", bundles - live))
    if expired:
        with tempfile.TemporaryDirectory(prefix="stage-prune-", dir=root / ".publisher") as trash:
            for name in expired:
                (versions / name).rename(Path(trash) / name)
            sync(versions)
    return bundles - expired
