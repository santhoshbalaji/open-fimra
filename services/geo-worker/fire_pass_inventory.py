"""Database inventory and CelesTrak polling. Run on the public geo worker."""

import gzip
import logging
import time
from contextlib import contextmanager
from datetime import timedelta
from email.utils import parsedate_to_datetime
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from psycopg.types.json import Jsonb

from orbit_elements import MAX_AGE, SATELLITES, element_confidence, parse_element, parse_gp
from orbit_prediction import MODEL, orbits, regional_pass

GP_URL = "https://celestrak.org/NORAD/elements/gp.php"
GP_INTERVAL = timedelta(hours=2)
LOCK = 21053  # session lock covering GP requests and inventory refreshes
MAX_RESPONSE = 64 * 1024
LOGGER = logging.getLogger(__name__)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        return None


def fetch_gp(norad_id):
    request = Request(f"{GP_URL}?CATNR={norad_id}&FORMAT=CSV",
                      headers={"User-Agent": "Open FIMRA Fire Map (https://fimra.cloud)",
                               "Accept-Encoding": "gzip"})
    with build_opener(NoRedirect()).open(request, timeout=15) as response:
        if response.headers.get("Content-Encoding") == "gzip":
            with gzip.GzipFile(fileobj=response) as stream:
                body = stream.read(MAX_RESPONSE + 1)
        else:
            body = response.read(MAX_RESPONSE + 1)
    if len(body) > MAX_RESPONSE:
        raise ValueError("Unexpected size for a single GP record")
    return parse_gp(body.decode("utf-8"))


def save_elements(db, elements, source):
    with db.transaction(), db.cursor() as cursor:
        cursor.executemany("""
            INSERT INTO fire_orbit_elements (norad_id, epoch, digest, omm, source)
            VALUES (%s, %s, %s, %s, %s)
            ON CONFLICT DO NOTHING
        """, ((e.satellite.norad_id, e.epoch, e.digest, Jsonb(e.fields), source) for e in elements))
        return cursor.rowcount


def load_elements(db, satellite, start, end):
    return [parse_element(row[0]) for row in db.execute("""
        SELECT omm FROM fire_orbit_elements
        WHERE norad_id = %s AND epoch BETWEEN %s AND %s
        ORDER BY epoch, digest
    """, (satellite.norad_id, start - MAX_AGE, end + MAX_AGE))]


@contextmanager
def inventory_lock(db):
    locked = db.execute("SELECT pg_try_advisory_lock(%s)", (LOCK,)).fetchone()[0]
    try:
        yield locked
    finally:
        if locked:
            db.execute("SELECT pg_advisory_unlock(%s)", (LOCK,))


def next_gp_attempt(error, now):
    if isinstance(error, HTTPError) and error.headers and (retry := error.headers.get("Retry-After")):
        try:
            after = now + timedelta(seconds=int(retry)) if retry.isdigit() else parsedate_to_datetime(retry)
            return max(now + GP_INTERVAL, after)
        except (OverflowError, TypeError, ValueError):
            pass
    return now + GP_INTERVAL


def poll_elements(db, now, fetch=fetch_gp, pause=time.sleep):
    """With the session lock held, reserve each request before making it."""
    active = [sat.norad_id for sat in SATELLITES.values() if sat.retired is None]
    due = db.execute("""
        SELECT catalog.norad_id FROM unnest(%s::integer[]) AS catalog(norad_id)
        LEFT JOIN fire_orbit_gp_cache USING (norad_id)
        WHERE next_attempt_at IS NULL OR next_attempt_at <= %s
        ORDER BY next_attempt_at NULLS FIRST, catalog.norad_id
    """, (active, now)).fetchall()
    inserted = 0
    for i, (norad_id,) in enumerate(due):
        if i:
            pause(1)
        # Use the DB clock at the point of the request. Another caller can
        # restart mid-batch without making any of the same requests again.
        db.execute("""
            INSERT INTO fire_orbit_gp_cache VALUES (%s, clock_timestamp() + %s)
            ON CONFLICT (norad_id) DO UPDATE SET next_attempt_at = EXCLUDED.next_attempt_at
        """, (norad_id, GP_INTERVAL))
        try:
            elements = fetch(norad_id)
            if (len(elements) != 1 or elements[0].satellite.norad_id != norad_id
                    or elements[0].epoch > now + timedelta(days=1)):
                raise ValueError("GP response did not contain the requested current catalog entry")
        except (OSError, HTTPException) as error:
            LOGGER.warning("CelesTrak catalog %s stopped this poll: %s", norad_id, error)
            # Pause all further requests on a failed connection/HTTP response,
            # including any untried catalog IDs. Respect a longer Retry-After.
            db.execute("""
                INSERT INTO fire_orbit_gp_cache
                SELECT unnest(%s::integer[]), %s
                ON CONFLICT (norad_id) DO UPDATE
                SET next_attempt_at = greatest(fire_orbit_gp_cache.next_attempt_at, EXCLUDED.next_attempt_at)
            """, (active, next_gp_attempt(error, now)))
            break
        except (EOFError, KeyError, TypeError, ValueError) as error:
            LOGGER.warning("CelesTrak catalog %s invalid GP data: %s", norad_id, error)
            continue
        inserted += save_elements(db, elements, "celestrak-gp")
    return inserted


UPSERT_PASS = """
    INSERT INTO fire_passes AS p (
        id, norad_id, satellite, instrument, orbit_number, ascending_node, pass_start, pass_end,
        bounds, element_epoch, element_digest, element_age_hours, confidence, model
    ) VALUES (
        %s, %s, %s, %s, %s, %s, %s, %s, ST_MakeEnvelope(%s, %s, %s, %s, 4326), %s, %s, %s, %s, %s
    )
    ON CONFLICT (id) DO UPDATE SET
        ascending_node = EXCLUDED.ascending_node, pass_start = EXCLUDED.pass_start,
        pass_end = EXCLUDED.pass_end, bounds = EXCLUDED.bounds, element_epoch = EXCLUDED.element_epoch,
        element_digest = EXCLUDED.element_digest, element_age_hours = EXCLUDED.element_age_hours,
        confidence = EXCLUDED.confidence, model = EXCLUDED.model, in_region = true
    WHERE (p.ascending_node, p.pass_start, p.pass_end, p.bounds, p.element_epoch, p.element_digest,
           p.element_age_hours, p.confidence, p.model, p.in_region) IS DISTINCT FROM
          (EXCLUDED.ascending_node, EXCLUDED.pass_start, EXCLUDED.pass_end, EXCLUDED.bounds,
           EXCLUDED.element_epoch, EXCLUDED.element_digest, EXCLUDED.element_age_hours,
           EXCLUDED.confidence, EXCLUDED.model, true)
"""


def refresh_inventory(db, start, end, satellites=SATELLITES.values()):
    """With the session lock held, update the requested interval atomically."""
    rows, outside = [], []
    for satellite in satellites:
        elements = load_elements(db, satellite, start, end)
        for orbit in orbits(elements, start, end):
            predicted = regional_pass(orbit)
            if predicted is None:
                outside.append(orbit.id)
            elif predicted.start < end and start < predicted.end:
                rows.append((
                    orbit.id, satellite.norad_id, satellite.name, satellite.instrument, orbit.number,
                    orbit.node, predicted.start, predicted.end, *predicted.bounds, orbit.element.epoch,
                    orbit.element.digest, predicted.age.total_seconds() / 3600, element_confidence(predicted.age), MODEL,
                ))
    with db.transaction(), db.cursor() as cursor:
        cursor.executemany(UPSERT_PASS, rows)
        changed = cursor.rowcount
        expired = db.execute("""
            UPDATE fire_passes SET in_region = false
            WHERE id = ANY(%s) AND in_region AND pass_start < %s AND pass_end > %s
        """, (outside, end, start)).rowcount
    return {"passes": len(rows), "changed": changed, "out_of_region": expired}
