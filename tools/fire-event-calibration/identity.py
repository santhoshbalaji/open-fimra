"""Reconcile sealed event identities across two snapshots of the same replay scope."""

from collections import Counter, defaultdict
from itertools import chain, groupby

from parameters import digest, read_json, write_json

FORMAT = 1


def reconcile(previous, groups):
    """Continue IDs through overlap of stable, nominal/high VIIRS observation keys."""
    old_events = previous.get("events", {})
    generation = previous.get("generation", 0) + 1
    retired = set(previous.get("retired", []))
    owners = {key: event for event, group in old_events.items() for key in group["strong_keys"]}
    overlaps = defaultdict(Counter)
    for provisional, group in groups.items():
        for key in group["strong_keys"]:
            if key in owners:
                overlaps[owners[key]][provisional] += 1

    claims = defaultdict(list)
    for old, matches in overlaps.items():
        ranked = sorted(matches, key=lambda event: (-matches[event], event))
        strongest = ranked[0]
        has_anchor = old_events[old]["anchor"] in groups[strongest]["strong_keys"]
        if len(ranked) == 1 or (matches[strongest] > matches[ranked[1]] and has_anchor):
            claims[strongest].append(old)

    allocated = {}
    events = {}
    for provisional, current in sorted(groups.items()):
        if claims[provisional]:
            chosen = min(claims[provisional], key=lambda event: (old_events[event]["issued"], event))
            prior = old_events[chosen]
            saved = dict(current, issued=prior["issued"], revision=prior["revision"],
                         anchor=prior["anchor"], released=prior["released"])
            if saved != prior:
                saved["revision"] += 1
        else:
            chosen = provisional
            while chosen in retired or chosen in old_events or chosen in events:
                chosen = digest(["sealed-event", chosen, generation])[:32]
            saved = dict(current, issued=[generation, current["released"]], revision=1)
        allocated[provisional] = chosen
        events[chosen] = saved

    lineage = []
    for old in sorted(old_events):
        successors = sorted({allocated[event] for event in overlaps[old]})
        if old not in events:
            retired.add(old)
            relation = "merge" if len(successors) == 1 else "superseded"
            lineage.append(dict(predecessor=old, successors=successors, relation=relation, generation=generation))
        elif len(successors) > 1:
            lineage.append(dict(predecessor=old, successors=successors, relation="split", generation=generation))

    if previous and events == old_events and not lineage:
        return previous
    return dict(format=FORMAT, generation=generation, events=events, retired=sorted(retired),
                lineage=previous.get("lineage", []) + lineage)


def snapshot_groups(db):
    from replay import STRONG
    rows = db.execute("""
        SELECT sealed_event, release_at, c.observed, c.key AS cluster_key, c.pass_key,
               CASE WHEN c.key = m.key THEN c.footprint END AS outline, m.key, f.confidence, f.share
        FROM clusters c JOIN members m ON m.cluster_id = c.id JOIN features f ON f.key = m.key
        ORDER BY sealed_event, c.observed, cluster_key, m.key
    """)
    for event, items in groupby(rows, key=lambda row: row["sealed_event"]):
        strong = []
        content = []
        released = float("inf")
        anchor = None
        for _, members in groupby(items, key=lambda row: row["cluster_key"]):
            first = next(members)
            released = min(released, first["release_at"])
            for row in chain((first,), members):
                if row["outline"] is not None:
                    content.append(digest([row["cluster_key"], row["pass_key"], row["outline"]]))
                content.append(digest([row["key"], row["confidence"], row["share"]]))
                if (row["confidence"] or "").lower() in STRONG:
                    strong.append(row["key"])
                    anchor = anchor or row["key"]
        yield event, dict(strong_keys=sorted(strong), anchor=anchor, released=released, content=digest(content))


def update_ledger(db, result, path, scope, prior):
    scope_hash = digest([scope, result["selection"] and result["selection"]["spec"], result["parameter_set"],
                         result["algorithm"], result["tree_cover_threshold"], result["seal_scenario"],
                         result["delivery_scenario"]])
    previous = {}
    prior_path = prior or path
    if prior_path.exists() or prior:
        data = read_json(prior_path)
        if data["scope_sha256"] != scope_hash or data["ledger"]["format"] != FORMAT:
            raise ValueError("The previous identity ledger must use the same replay scope and settings")
        previous = data["ledger"]
    updated = reconcile(previous, dict(snapshot_groups(db)))
    write_json(path, {"scope_sha256": scope_hash, "ledger": updated})
    current = updated["events"]
    old = previous.get("events", {})
    return {
        "active_ids": len(current),
        "generation": updated["generation"],
        "new_ids": len(current.keys() - old.keys()),
        "revised_ids": sum(current[key]["revision"] != old[key]["revision"] for key in current.keys() & old.keys()),
        "retired_ids": len(old.keys() - current.keys()),
    }
