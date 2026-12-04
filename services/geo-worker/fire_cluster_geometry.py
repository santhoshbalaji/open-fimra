"""Build the calibrated, VIIRS-only adjacency graph for one physical pass."""

from collections import defaultdict

from shapely import STRtree, union_all

from tracking_geometry import projected

MAX_PASS_ROWS = 25_000
MAX_EDGES = 1_000_000
STRONG = {"n", "h", "nominal", "high"}


def components(observations, parameters):
    items = sorted(observations, key=lambda row: (row["observed_at"], row["key"]))
    usable = [(row, shape) for row in items if (shape := projected(row["footprint"])) is not None]
    if not usable:
        return
    if len(usable) > MAX_PASS_ROWS:
        raise ValueError("A VIIRS pass exceeded the clustering row budget")

    rows, shapes = zip(*usable)
    tree = STRtree(shapes)
    strong = [(row["confidence"] or "").lower() in STRONG for row in rows]
    observed = [row["observed_at"].timestamp() for row in rows]
    fixed = [row["fixed_heat"] for row in rows]
    parent = list(range(len(rows)))
    attachments = defaultdict(list)

    def component(index):
        while index != parent[index]:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    edges = 0
    # The STRtree covers the whole pass. Its query expands each footprint's
    # own bounds by the gap, including diagonal and wide swath-edge neighbors.
    for i, shape in enumerate(shapes):
        for match in tree.query(shape, predicate="dwithin", distance=parameters["adjacency_gap_m"]):
            j = int(match)
            if j <= i or fixed[i] != fixed[j] or not (strong[i] or strong[j]):
                continue
            if abs(observed[i] - observed[j]) > parameters["near_neighbor_seconds"]:
                continue
            edges += 1
            if edges > MAX_EDGES:
                raise ValueError("A VIIRS pass exceeded the clustering adjacency budget")
            if strong[i] and strong[j]:
                left, right = component(i), component(j)
                parent[max(left, right)] = min(left, right)
            elif strong[i]:
                attachments[j].append(i)
            else:
                attachments[i].append(j)

    groups = defaultdict(list)
    for i in range(len(rows)):
        roots = {component(i)} if strong[i] else set(map(component, attachments[i]))
        if len(roots) == 1:
            groups[roots.pop()].append(i)
    for group in groups.values():
        members = [rows[i] for i in group]
        yield members, union_all([shapes[i] for i in group])
