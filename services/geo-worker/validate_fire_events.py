"""Replay a sealed range in two arrival orders in isolated database ledgers."""

from fire_clusters import transaction_settings
from fire_event_state import digest
from fire_events import drain_batch, neighborhood

LEDGER = (
    "fire_event_dirty_groups", "fire_events", "fire_event_footprints", "fire_event_revisions",
    "fire_event_clusters", "fire_event_members", "fire_event_lineage",
    "fire_event_products", "fire_event_pass_metrics",
)
INPUTS = ("fire_provisional_groups", "fire_provisional_cluster_links")


def snapshot(db):
    events = db.execute("""
        SELECT event_id, group_key, current_revision, merged_into
        FROM fire_events ORDER BY event_id
    """).fetchall()
    revisions = db.execute("""
        SELECT event_id, revision, summary, footprint_key, changed_fields, reason, input_watermark
        FROM fire_event_revisions ORDER BY event_id, revision
    """).fetchall()
    lineage = db.execute("""
        SELECT predecessor_id, predecessor_revision, successor_id, successor_revision, relation
        FROM fire_event_lineage ORDER BY 1, 2, 3, 4, 5
    """).fetchall()
    products = db.execute("""
        SELECT event_id, revision, input_digest FROM fire_event_products ORDER BY 1, 2
    """).fetchall()
    return {"events": events, "revisions": revisions, "lineage": lineage, "products": products}


def stage_history(db, ids):
    for table in ("fire_events", "fire_event_clusters", "fire_event_members", "fire_event_products"):
        db.execute(f"INSERT INTO {table} SELECT * FROM public.{table} WHERE event_id = ANY(%s)", (ids,))
    db.execute("""
        INSERT INTO fire_event_footprints SELECT f.* FROM public.fire_event_footprints f
        WHERE EXISTS (SELECT FROM public.fire_event_revisions r WHERE r.event_id = ANY(%s)
                      AND r.footprint_key = f.footprint_key)
    """, (ids,))
    db.execute("""
        INSERT INTO fire_event_revisions OVERRIDING SYSTEM VALUE
        SELECT * FROM public.fire_event_revisions WHERE event_id = ANY(%s)
    """, (ids,))
    db.execute("""
        SELECT setval(pg_get_serial_sequence('pg_temp.fire_event_revisions', 'sequence'),
                      coalesce(max(sequence), 0) + 1, false)
        FROM fire_event_revisions
    """)
    db.execute("""
        INSERT INTO fire_event_lineage SELECT * FROM public.fire_event_lineage
        WHERE predecessor_id = ANY(%s) OR successor_id = ANY(%s)
    """, (ids, ids))


def replay(db, version, parameters, keys, as_of, *, reverse, prior_ids=()):
    with db.transaction(force_rollback=True):
        for table in LEDGER + INPUTS:
            db.execute(f"CREATE TEMP TABLE {table} (LIKE public.{table} INCLUDING ALL) ON COMMIT DROP")
        direction = "DESC" if reverse else "ASC"
        for table, clock in zip(INPUTS, ("first_observed_at", "observed_at"), strict=True):
            db.execute(f"""
                INSERT INTO {table} SELECT * FROM public.{table}
                WHERE parameter_version = %s AND group_key = ANY(%s)
                ORDER BY {clock} {direction}, group_key {direction}
            """, (version, sorted(keys)))
        if prior_ids:
            stage_history(db, sorted(prior_ids))
        before = snapshot(db)
        ordered = sorted(keys, reverse=reverse)
        with db.cursor().copy("COPY fire_event_dirty_groups (parameter_version, group_key) FROM STDIN") as stream:
            for key in ordered:
                stream.write_row((version, key))
        while drain_batch(db, version, parameters, as_of, reverse=reverse) is not False:
            pass
        if db.execute("SELECT 1 FROM fire_event_dirty_groups LIMIT 1").fetchone():
            raise ValueError("Replay inputs are still provisional. Finish cluster and link backfill before validating")
        after = snapshot(db)
        if prior_ids:
            expected = [(e["event_id"], e["group_key"], e["merged_into"]) for e in before["events"]]
            actual = [(e["event_id"], e["group_key"], e["merged_into"]) for e in after["events"]]
            if expected != actual or before["lineage"] != after["lineage"]:
                raise ValueError("The current ledger has unreconciled event IDs or lineage in the requested range")
        return after


def validate(db, version, parameters, start, end):
    with db.transaction(force_rollback=True):
        transaction_settings(db)
        as_of = db.execute("SELECT transaction_timestamp() AS now").fetchone()["now"]
        seeds = [row["group_key"] for row in db.execute("""
            SELECT DISTINCT group_key FROM fire_provisional_cluster_links
            WHERE parameter_version = %s AND day >= %s AND day < %s
        """, (version, start, end))]
        if not seeds:
            raise ValueError("The requested range has no linked VIIRS inputs to replay")
        keys, prior, _, _, _ = neighborhood(db, version, seeds)
        cold = replay(db, version, parameters, keys, as_of, reverse=False)
        if cold != replay(db, version, parameters, keys, as_of, reverse=True):
            raise ValueError("IDs, lineage or revisions differ between sealed arrival orders")
        if prior:
            resumed = replay(db, version, parameters, keys, as_of, reverse=False, prior_ids=prior)
            if resumed != replay(db, version, parameters, keys, as_of, reverse=True, prior_ids=prior):
                raise ValueError("IDs, lineage or revisions differ between correction arrival orders")
        return {"groups": len(seeds), "sealed_ids": len(cold["events"]), "checked_existing_ids": len(prior),
                "revision_sha256": digest(cold["revisions"]), "result": "reconciled"}
