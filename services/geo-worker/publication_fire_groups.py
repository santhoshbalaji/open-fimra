"""Group the week's tree-cover hotspots into the marks and outlines on the Fire Map."""

from collections import Counter, defaultdict
from datetime import timedelta

from shapely import STRtree, get_parts, to_wkb, union_all
from shapely.geometry import MultiPoint, Point

from fire_link_geometry import pass_starts
from pixel_footprints import pixel_footprint
from publication_formats import parquet_rows
from publication_rows import satellite_name, utc_text
from tracking_geometry import geographic_union, projected

FIRE_GROUPS = "fire-groups.json"
SCHEMA = 1
# Footprints join at the distance used to cluster a single pass.
JOIN_M = 100
# Coarse pixels are about 1 km wide. They join a group nearby and never add to its outline.
COARSE_JOIN_M = 1000
STEADY_PASSES, STEADY_EXTENT_M = 10, 2500
FIELDS = ["hotspot_id", "observed_at", "longitude", "latitude", "product", "satellite", "instrument", "scan_m", "track_m",
          "frp_mw", "tree_cover_share", "state", "state_lgd_code", "district", "district_lgd_code"]


def generated_footprints(db, points):
    if not points:
        return {}
    return {str(row["detection_id"]): row["footprint"] for row in db.execute("""
        SELECT e.detection_id, ST_AsBinary(e.generated_footprint, 'NDR') AS footprint
        FROM unnest(%s::bigint[], %s::timestamptz[]) AS p(id, observed_at)
        JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (p.id, p.observed_at)
        WHERE e.generated_footprint IS NOT NULL
    """, ([int(point["hotspot_id"]) for point in points], [point["observed_at"] for point in points]))}


def is_viirs(point):
    return point["instrument"] == "VIIRS" or (point["product"] or "").startswith("VIIRS")


def footprint(point, generated):
    shape = projected(generated.get(point["hotspot_id"]))
    if shape is None:
        nominal, _ = pixel_footprint(point["longitude"], point["latitude"], point["instrument"], point["product"] or "",
                                     point["scan_m"], point["track_m"], None)
        shape = projected(to_wkb(nominal))
    return shape


def joined(shapes, distance):
    """Number each shape with the lowest index it connects to."""
    parent = list(range(len(shapes)))

    def find(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    if shapes:
        for left, right in STRtree(shapes).query(shapes, predicate="dwithin", distance=distance).T.tolist():
            first, second = find(left), find(right)
            parent[max(first, second)] = min(first, second)
    return [find(index) for index in range(len(shapes))]


def outline(shapes):
    """Union the footprints and close the gaps narrower than the join distance."""
    gap = JOIN_M / 2
    shape = union_all(shapes).buffer(gap, join_style="mitre").buffer(-gap, join_style="mitre")
    return [[[[round(x, 5), round(y, 5)] for x, y in ring.coords] for ring in (part.exterior, *part.interiors)]
            for part in get_parts(geographic_union(shape))]


def middle(points):
    return [round(sum(point[key] for point in points) / len(points), 5) for key in ("longitude", "latitude")]


def fire_groups(db, days, cutoff, stationary=None, events=None, steady=None, large=()):
    start, today = cutoff - timedelta(days=7), cutoff - timedelta(days=1)
    points = sorted((row for day in days for row in parquet_rows(day / "points.geoparquet", FIELDS)
                     if start < row["observed_at"] <= cutoff), key=lambda row: int(row["hotspot_id"]))
    viirs = [point for point in points if is_viirs(point)]
    coarse = [point for point in points if not is_viirs(point)]
    generated = generated_footprints(db, viirs)
    shapes = [footprint(point, generated) for point in viirs]
    groups = defaultdict(list)
    for index, group in enumerate(joined(shapes, JOIN_M)):
        groups[group].append((viirs[index], shapes[index]))
    members = list(groups.values())

    # Each coarse hotspot joins the nearest group, or groups with its coarse neighbours.
    spots = [projected(to_wkb(Point(point["longitude"], point["latitude"]).buffer(1e-7))) for point in coarse]
    alone = []
    if members and spots:
        outlines = STRtree([union_all([shape for _, shape in group]) for group in members])
        for point, spot in zip(coarse, spots):
            near = outlines.query_nearest(spot, max_distance=COARSE_JOIN_M, all_matches=False)
            if len(near):
                members[int(near[0])].append((point, None))
            else:
                alone.append((point, spot))
    else:
        alone = list(zip(coarse, spots))
    extra = defaultdict(list)
    for (point, _), group in zip(alone, joined([spot for _, spot in alone], COARSE_JOIN_M)):
        extra[group].append((point, None))
    members += extra.values()

    steady_ids = {str(identity) for ids in (stationary or {}).values() for identity in ids}
    records = [record(group, today, steady_ids, events or {}, steady, large) for group in members]
    return {"schema_version": SCHEMA, "as_of": utc_text(cutoff), "join_m": JOIN_M,
            "groups": sorted(records, key=lambda item: (item["last"], item["id"]), reverse=True)}


def record(group, today, steady_ids, events, places=None, large=()):
    points = [point for point, _ in group]
    shaped = [(point, shape) for point, shape in group if shape is not None]
    recent = [point for point in points if point["observed_at"] > today]
    latest = max(points, key=lambda point: (point["observed_at"], int(point["hotspot_id"])))
    ids = sorted((point["hotspot_id"] for point in points), key=int)
    looks = pass_starts((satellite_name((point["satellite"] or "Unknown").strip()), point["observed_at"]) for point in points)
    passes = len({(satellite, start) for (satellite, _), start in looks.items()})
    lon, lat = middle(points)
    result = {
        "id": ids[0], "lon": lon, "lat": lat, "hotspots": len(points), "passes": passes,
        "first": utc_text(min(point["observed_at"] for point in points)), "last": utc_text(latest["observed_at"]),
        "tree_cover_share": round(sum(point["tree_cover_share"] for point in points) / len(points)),
        "members": ids, "satellites": sorted({name for name, _ in looks}),
        **{key: latest[key] for key in ("state", "state_lgd_code", "district", "district_lgd_code") if latest[key]},
    }
    heat = [point["frp_mw"] for point in points if point["frp_mw"] is not None]
    if heat:
        result["frp_mw_max"] = round(max(heat), 1)
    steady = any(identity in steady_ids for identity in ids)
    if shaped:
        whole = union_all([shape for _, shape in shaped])
        west, south, east, north = MultiPoint([shape.centroid for _, shape in shaped]).bounds
        steady = steady or (passes >= STEADY_PASSES
                            and ((east - west) ** 2 + (north - south) ** 2) ** .5 <= STEADY_EXTENT_M)
        steady = steady or bool(places and places.holds(geographic_union(whole)))
        result["area_km2"] = round(whole.area / 1e6, 2)
        result["outline"] = outline([shape for _, shape in shaped])
    elif places and not steady:
        steady = places.holds_points([(point["longitude"], point["latitude"]) for point in points])
    if steady:
        result["steady"] = True
    if recent:
        result["day"] = {"hotspots": len(recent)}
        if len(recent) < len(points):
            lon, lat = middle(recent)
            result["day"].update(lon=lon, lat=lat)
            shapes = [shape for point, shape in shaped if point["observed_at"] > today]
            if shapes:
                result["day"]["outline"] = outline(shapes)
    linked = Counter(events[identity] for identity in ids if identity in events)
    if linked:
        result["event"] = min(linked, key=lambda event: (-linked[event], event))
        if result["event"] in large:
            result["large"] = True
    return result
