"""Link sealed VIIRS pass clusters in acquisition order using metric footprints."""

from dataclasses import dataclass
from datetime import timedelta
from math import hypot

from shapely import STRtree
from shapely.geometry.base import BaseGeometry

# One polar satellite takes about 100 minutes to come round again.
SAME_PASS = timedelta(minutes=10)

@dataclass(frozen=True, slots=True)
class Cluster:
    key: str
    pass_key: str
    observed: float
    shape: BaseGeometry
    fixed: bool
    viirs: int
    eligible: int

    @property
    def order(self):
        return self.observed, self.key


@dataclass(frozen=True, slots=True)
class Link:
    group: str
    previous: str | None
    outcome: str
    candidates: tuple


@dataclass(frozen=True, slots=True)
class Coarse:
    key: str
    instrument: str
    observed: float
    shape: BaseGeometry | None


def pass_starts(looks):
    """Map each (satellite, time) to the first time of its satellite pass.

    The records of one pass can have different pass keys: a source can cut the time to the
    minute, and only some records match a predicted orbit. The satellite and the time decide.
    """
    starts, previous = {}, {}
    for satellite, instant in sorted(set(looks)):
        last = previous.get(satellite)
        same = last is not None and instant - last <= SAME_PASS
        starts[satellite, instant] = starts[satellite, last] if same else instant
        previous[satellite] = instant
    return starts


def temporal_links(current, previous, occupied, parameters):
    """Yield each cluster's assignment using only already assigned anchors."""
    current = sorted(current, key=lambda cluster: cluster.order)
    anchors = [cluster for cluster, _ in previous] + current
    groups = [group for _, group in previous] + [None] * len(current)
    occupied = set(occupied)
    tree = STRtree([cluster.shape for cluster in anchors])
    window = parameters["maximum_gap_hours"] * 3600
    cap = parameters["cap_radius_m"]
    base = parameters["geolocation_allowance_m"]
    spread = parameters["spread_m_per_hour"]
    for index, cluster in enumerate(current, start=len(previous)):
        candidates = {}
        for match in tree.query(cluster.shape, predicate="dwithin", distance=cap):
            group = groups[match]
            if group is None:
                continue
            anchor = anchors[match]
            elapsed = cluster.observed - anchor.observed
            if not 0 < elapsed <= window or anchor.pass_key == cluster.pass_key or anchor.fixed != cluster.fixed:
                continue
            distance = cluster.shape.distance(anchor.shape)
            if distance <= min(cap, base + spread * elapsed / 3600):
                candidate = distance, elapsed, anchor.key
                if group not in candidates or candidate < candidates[group]:
                    candidates[group] = candidate

        keys = tuple(sorted(candidates))
        if len(keys) == 1 and (keys[0], cluster.pass_key) not in occupied:
            link = Link(keys[0], candidates[keys[0]][2], "linked", keys)
        else:
            outcome = ("new", "same_pass_competition", "ambiguous")[min(len(keys), 2)]
            link = Link(cluster.key, None, outcome, keys)
        occupied.add((link.group, cluster.pass_key))
        groups[index] = link.group
        yield cluster, link


def coarse_links(observations, assigned, parameters, *, large_groups=None):
    """Compare with VIIRS anchors only. Count distinct groups within the gate."""
    tree = STRtree([cluster.shape for cluster, _ in assigned])
    margin = parameters["coarse_match_margin_m"]
    for observation in observations:
        candidates = set()
        if observation.shape is not None:
            hours = parameters["meteosat_match_hours" if observation.instrument == "SEVIRI" else "coarse_match_hours"]
            for match in tree.query(observation.shape, predicate="dwithin", distance=margin):
                cluster, group = assigned[match]
                if abs(observation.observed - cluster.observed) <= hours * 3600:
                    candidates.add(group)
        keys = tuple(sorted(candidates))
        # Test ambiguity against every group, including smaller fires and
        # persistent sites that could also explain the pixel.
        if (observation.instrument == "SEVIRI" and large_groups is not None
                and len(keys) == 1 and keys[0] not in large_groups):
            yield observation, ("unmatched", None, keys)
            continue
        yield observation, (("unmatched", "attached", "ambiguous")[min(len(keys), 2)],
                            keys[0] if len(keys) == 1 else None, keys)


def group_attributes(parameters, passes, viirs, eligible, fixed, bounds):
    extent = hypot(bounds[2] - bounds[0], bounds[3] - bounds[1])
    if fixed or (passes >= parameters["stationary_min_passes"] and extent <= parameters["stationary_max_extent_m"]):
        tier = "persistent_stationary_heat"
    elif passes >= parameters["large_min_passes"] and viirs >= parameters["large_min_viirs"]:
        tier = "large"
    elif passes >= parameters["tracked_min_passes"]:
        tier = "tracked"
    else:
        tier = "sighting"
    return extent, tier, eligible / viirs >= parameters["public_min_tree_cover_share"]
