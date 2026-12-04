"""Versioned calibration parameters and deterministic file encodings."""

import hashlib
import json
import math
import re
from dataclasses import dataclass, fields
from datetime import UTC
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
FORMAT_VERSION = 1


def canonical(value):
    def encode(item):
        if isinstance(item, bytes):
            return item.hex()
        return item.astimezone(UTC).isoformat(timespec="microseconds")

    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False, default=encode).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def source_hash(*paths):
    return digest([(path.name, path.read_bytes()) for path in paths])


def read_json(path):
    return json.loads(path.read_text())


def write_json(path, value):
    temp = path.with_suffix(".partial")
    with temp.open("wb") as stream:
        stream.write(canonical(value) + b"\n")
    temp.replace(path)


def outside_repo(path):
    path = Path(path).expanduser().resolve()
    if any((parent / ".git").exists() for parent in (path, *path.parents)):
        raise ValueError("Calibration files must be outside Git checkouts")
    return path


@dataclass(frozen=True)
class Parameters:
    adjacency_gap_m: float
    near_neighbor_seconds: float
    geolocation_allowance_m: float
    spread_m_per_hour: float
    cap_radius_m: float
    maximum_gap_hours: float
    coarse_match_margin_m: float
    coarse_match_hours: float
    meteosat_match_hours: float
    sighting_min_passes: int
    tracked_min_passes: int
    large_min_passes: int
    large_min_viirs: int
    stationary_min_passes: int
    stationary_max_extent_m: float
    public_min_tree_cover_share: float

    def __post_init__(self):
        for field in fields(self):
            value = getattr(self, field.name)
            if type(value) not in (float, int) or not math.isfinite(value) or value < 0:
                raise ValueError(f"Invalid parameter {field.name}")
            if field.type is int and (type(value) is not int or value < 1):
                raise ValueError(f"Invalid count {field.name}")
        if not 1 == self.sighting_min_passes < self.tracked_min_passes < self.large_min_passes:
            raise ValueError("Tier pass thresholds must increase from one pass")
        if not (0.5 <= self.public_min_tree_cover_share <= 1):
            raise ValueError("Public eligibility requires at least half the VIIRS observations")
        if self.geolocation_allowance_m > self.cap_radius_m or self.cap_radius_m <= 0:
            raise ValueError("The cap must cover the geolocation allowance and be positive")
        if self.near_neighbor_seconds <= 0 or self.maximum_gap_hours <= 0:
            raise ValueError("VIIRS time limits must be positive")


def validate_config(config):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_.-]{0,63}", config["version"]):
        raise ValueError("Invalid parameter version")
    if config["sha256"] != digest(config["parameters"]):
        raise ValueError(f"Invalid parameter hash for {config['version']}")
    return Parameters(**config["parameters"])


def config_for(version, parameters):
    config = {"version": version, "parameters": parameters, "sha256": digest(parameters)}
    validate_config(config)
    return config
