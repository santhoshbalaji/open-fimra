"""A small Atom summary for newly notable public Fire Map events."""

from datetime import datetime, timedelta
from xml.etree import ElementTree as ET

from publication_feed_changes import detail_url
from publication_files import read_json
from publication_rights import RIGHTS_URL
from publication_rows import utc_text

ATOM = "http://www.w3.org/2005/Atom"
DATA = "https://data.fimra.cloud/published/"
SITE = "https://fimra.cloud"
PATH = "events/changes/summary.atom"
NOTICE = "Independent satellite monitor. Not an official government service. In an emergency in India, call 112."
WINDOW = timedelta(days=7)
LIMIT = 20

# Select the first notable D2 revision for an ID. The current catalogue
# supplies the additional footprint and fixed-heat checks before rendering.
NOTABLE = """
SELECT r.event_id, r.recorded_at
FROM fire_event_revisions r
WHERE r.recorded_at BETWEEN %s AND %s
  AND r.summary->>'tier' IN ('tracked', 'large')
  AND r.summary->>'lineage_state' = 'current'
  AND r.summary->'stationary_heat' = 'false'::jsonb
  AND (r.summary->>'viirs_count')::integer > 0
  AND (r.summary->>'tree_cover_count')::bigint * 2 >= (r.summary->>'viirs_count')::integer
  AND NOT EXISTS (
      SELECT FROM fire_event_revisions earlier
      WHERE earlier.event_id = r.event_id AND earlier.revision < r.revision
        AND earlier.summary->>'tier' IN ('tracked', 'large')
        AND earlier.summary->>'lineage_state' = 'current'
        AND earlier.summary->'stationary_heat' = 'false'::jsonb
        AND (earlier.summary->>'viirs_count')::integer > 0
        AND (earlier.summary->>'tree_cover_count')::bigint * 2 >= (earlier.summary->>'viirs_count')::integer
  )
ORDER BY r.sequence DESC
"""


def atom_entries(db, root, current, cutoff):
    start = cutoff - WINDOW
    with db.cursor("fire_map_event_atom") as cursor:
        cursor.execute(NOTABLE, (start, cutoff))
        entries = []
        for row in cursor:
            event_id = row["event_id"]
            if event_id not in current:
                continue
            path = detail_url(current[event_id][1], event_id)
            core = read_json(root / path)
            if core["tier"] not in ("tracked", "large") or not start <= datetime.fromisoformat(core["last_seen"]) <= cutoff:
                continue
            entries.append((event_id, core["tier"], core["district_name"], core["state_name"], path, row["recorded_at"]))
            if len(entries) == LIMIT:
                break
    return entries


def atom_bytes(entries, cutoff):
    feed = ET.Element("feed", {"xmlns": ATOM})

    def add(parent, tag, value):
        ET.SubElement(parent, tag).text = value

    add(feed, "id", DATA + PATH)
    add(feed, "title", "Open FIMRA Fire Map")
    add(feed, "subtitle", NOTICE)
    add(feed, "updated", utc_text(max((entry[-1] for entry in entries), default=cutoff)))
    add(ET.SubElement(feed, "author"), "name", "Open FIMRA")
    ET.SubElement(feed, "link", rel="self", href=DATA + PATH, type="application/atom+xml")
    ET.SubElement(feed, "link", rel="alternate", href=SITE + "/fires/", type="text/html")
    ET.SubElement(feed, "link", rel="related", href=RIGHTS_URL, title="Data sources and credits")
    for event_id, tier, district, state, path, recorded in entries:
        entry = ET.SubElement(feed, "entry")
        page = SITE + "/fires/?id=" + event_id
        add(entry, "id", page)
        location = f" in {district} district" if district else f" in {state}" if state else ""
        add(entry, "title", f"New {tier} fire{location}")
        add(entry, "updated", utc_text(recorded))
        add(entry, "summary", "Based on satellite observations. " + NOTICE)
        ET.SubElement(entry, "link", rel="alternate", href=page, type="text/html")
        ET.SubElement(entry, "link", rel="related", href=DATA + path, type="application/json", title="Event record")
    return ET.tostring(feed, encoding="utf-8", xml_declaration=True) + b"\n"
