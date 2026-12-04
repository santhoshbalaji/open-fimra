"""Create a private, offline adjudication page from the replay's stratified sample."""

from pathlib import Path

from shapely import box, from_wkb, transform, union_all
from shapely.geometry import mapping, shape

from parameters import canonical, digest, read_json
from replay import PROJECTION

TEMPLATE = Path(__file__).with_name("review.html")


def geometry(geom):
    return mapping(geom.simplify(10, preserve_topology=True))


def land_context(path):
    if path is None:
        return None
    view = box(64, 5, 103, 39)
    shapes = [shape(item["geometry"]) for item in read_json(path)["features"]]
    clipped = union_all([item.intersection(view) for item in shapes if item.intersects(view)])
    return transform(clipped, PROJECTION.transform, interleaved=False)


def case_geometry(db, entry, land):
    keys = list(dict.fromkeys([
        entry["key"], *([entry["other"]] if "other" in entry else []), *entry.get("candidate_keys", [])
    ]))
    events = set(entry.get("candidate_events", []))
    if entry.get("event"):
        events.add(entry["event"])
    focus = []
    all_shapes = []
    for key in keys:
        row = db.execute("""
            SELECT f.footprint, f.instrument, f.share, f.observed, c.utc_event
            FROM features f LEFT JOIN members m USING (key) LEFT JOIN clusters c ON c.id = m.cluster_id
            WHERE f.key = ?
        """, (key,)).fetchone()
        if row is None:
            continue
        if row["utc_event"]:
            events.add(row["utc_event"])
        footprint = from_wkb(row["footprint"])
        all_shapes.append(footprint)
        focus.append(dict(shape=geometry(footprint), share=row["share"], sensor=row["instrument"], observed=row["observed"]))
    alternatives = []
    for event in sorted(events):
        passes = []
        count = eligible = known = 0
        tree_cover = 0
        for row in db.execute("""
            SELECT c.observed, c.pass_key, c.footprint, c.viirs, c.eligible, sums.known, sums.total
            FROM clusters c
            JOIN (
                SELECT m.cluster_id, count(f.share) AS known, sum(f.share) AS total
                FROM clusters k JOIN members m ON m.cluster_id = k.id JOIN features f ON f.key = m.key
                WHERE k.utc_event = ? GROUP BY m.cluster_id
            ) sums ON sums.cluster_id = c.id
            WHERE c.utc_event = ? ORDER BY c.observed, c.pass_key
        """, (event, event)):
            footprint = from_wkb(row["footprint"])
            all_shapes.append(footprint)
            count += row["viirs"]
            eligible += row["eligible"]
            known += row["known"]
            tree_cover += row["total"] or 0
            passes.append(dict(observed=row["observed"], pass_key=row["pass_key"], shape=geometry(footprint),
                               viirs=row["viirs"], tree_cover=row["total"] / row["known"] if row["known"] else None))
        if passes:
            alternatives.append(dict(passes=passes, viirs=count, known=known, eligible=eligible,
                                     tree_cover=tree_cover / known if known else None))
    if not all_shapes:
        return None
    xmin = min(item.bounds[0] for item in all_shapes)
    ymin = min(item.bounds[1] for item in all_shapes)
    xmax = max(item.bounds[2] for item in all_shapes)
    ymax = max(item.bounds[3] for item in all_shapes)
    scale = max(xmax - xmin, ymax - ymin, 800)
    bounds = [xmin - .16 * scale, ymin - .16 * scale, xmax + .16 * scale, ymax + .16 * scale]
    view = box(*bounds).buffer(scale)
    coast = geometry(land.intersection(view)) if land is not None else None
    return dict(id=digest(entry)[:16], stratum=entry["stratum"], alternatives=alternatives, focus=focus,
                bounds=bounds, land=coast)


def write_review(db, result, directory, land):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    db.execute("CREATE INDEX IF NOT EXISTS member_cluster ON members (cluster_id)")
    rows = result["metrics"]["utc_event"]["review_sample"]
    cases = [case for entry in rows if (case := case_geometry(db, entry, land)) is not None]
    data = {
        "cases": cases,
        "sample_sha256": digest([result["input_sha256"], result["parameter_set"]["sha256"], cases]),
        "rule": result["parameter_set"]["version"],
        "threshold": result["tree_cover_threshold"]["tree_cover_threshold"],
        "natural_earth": land is not None,
    }
    serialized = canonical(data).decode().replace("<", "\\u003c")
    temp = directory / "index.partial"
    temp.write_text(TEMPLATE.read_text().replace("__REVIEW_DATA__", serialized))
    temp.replace(directory / "index.html")
