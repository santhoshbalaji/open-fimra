"""GP catalog, OMM parsing and element selection for polar overpasses."""

import csv
import hashlib
import json
import math
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sgp4 import omm
from sgp4.api import Satrec
from sgp4.conveniences import check_satrec

FRESH_AGE = timedelta(days=3)
MAX_AGE = timedelta(days=7)
CATALOG_START = datetime(2024, 1, 1, tzinfo=UTC)


@dataclass(frozen=True)
class Satellite:
    norad_id: int
    name: str
    instrument: str
    launched: datetime
    retired: datetime | None = None

    def pass_id(self, orbit_number):
        return f"{self.name}|{self.instrument}|orbit|{orbit_number}"


def utc(value):
    instant = datetime.fromisoformat(value)
    # GP and the operator command use UTC for timestamps without an offset.
    return instant.replace(tzinfo=UTC) if instant.tzinfo is None else instant.astimezone(UTC)


SATELLITES = {
    sat.norad_id: sat for sat in (
        Satellite(43013, "NOAA-20", "VIIRS", utc("2017-11-18")),
        Satellite(54234, "NOAA-21", "VIIRS", utc("2022-11-10")),
        Satellite(27424, "Aqua", "MODIS", utc("2002-05-04")),
        Satellite(41335, "Sentinel-3A", "SLSTR", utc("2016-02-16")),
        Satellite(43437, "Sentinel-3B", "SLSTR", utc("2018-04-25")),
        Satellite(37849, "Suomi NPP", "VIIRS", utc("2011-10-28"), utc("2026-11-02T13:00:00")),
        # NASA reports observations through December 1 without a UTC stop time.
        Satellite(25994, "Terra", "MODIS", utc("1999-12-18"), utc("2026-12-02")),
    )
}
BY_NAME = {sat.name: sat for sat in SATELLITES.values()}
INTEGERS = ("ELEMENT_SET_NO", "REV_AT_EPOCH", "NORAD_CAT_ID", "EPHEMERIS_TYPE")
NUMBERS = ("MEAN_MOTION", "ECCENTRICITY", "INCLINATION", "RA_OF_ASC_NODE",
           "ARG_OF_PERICENTER", "MEAN_ANOMALY", "BSTAR", "MEAN_MOTION_DOT", "MEAN_MOTION_DDOT")


@dataclass(frozen=True)
class Element:
    satellite: Satellite
    epoch: datetime
    digest: str
    fields: dict
    record: Satrec

    @property
    def revolution_at_epoch(self):
        # Legacy GP revolution counts wrap at 100000. Elapsed mission time
        # anchors the wrap for these spacecraft, all near 14 revolutions/day.
        native = self.record.revnum
        if native >= 100_000:
            return native
        elapsed = (self.epoch - self.satellite.launched) / timedelta(days=1)
        return native + 100_000 * round((elapsed * 14 - native) / 100_000)


def parse_element(row):
    if not isinstance(row, dict):
        raise ValueError("Expected a GP record with named OMM fields")
    # These header values are implicit in CelesTrak CSV and JSON.
    for name, expected in (("CENTER_NAME", "EARTH"), ("REF_FRAME", "TEME"),
                           ("TIME_SYSTEM", "UTC"), ("MEAN_ELEMENT_THEORY", "SGP4")):
        if row.get(name, expected) != expected:
            raise ValueError(f"Unsupported OMM {name}: {row[name]!r}")
    epoch = utc(row["EPOCH"])
    fields = {name: int(row[name]) for name in INTEGERS}
    fields.update({name: float(row[name]) for name in NUMBERS})
    fields.update(OBJECT_ID=str(row["OBJECT_ID"]), CLASSIFICATION_TYPE=str(row["CLASSIFICATION_TYPE"]),
                  EPOCH=epoch.replace(tzinfo=None).isoformat(timespec="microseconds"))
    sat = SATELLITES.get(fields["NORAD_CAT_ID"])
    if sat is None:
        raise ValueError(f"Unsupported catalog number {fields['NORAD_CAT_ID']}")
    if epoch < sat.launched or not all(math.isfinite(fields[name]) for name in NUMBERS):
        raise ValueError("Invalid GP epoch or numeric fields")
    if not (10 < fields["MEAN_MOTION"] < 18 and 0 <= fields["ECCENTRICITY"] < 0.1
            and 80 < fields["INCLINATION"] < 110 and fields["REV_AT_EPOCH"] >= 0):
        raise ValueError("GP record is outside the supported near-polar orbit range")
    record = Satrec()
    omm.initialize(record, fields)
    check_satrec(record)
    digest = hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()
    return Element(sat, epoch, digest, fields, record)


def parse_gp(body):
    stripped = body.lstrip("\ufeff \r\n\t")
    if stripped.startswith(("[", "{")):
        rows = json.loads(stripped)
        rows = [rows] if isinstance(rows, dict) else rows
    else:
        rows = csv.DictReader(stripped.splitlines())
    return [parse_element(row) for row in rows]


def element_confidence(age):
    if age <= FRESH_AGE:
        return "fresh"
    if age <= MAX_AGE:
        return "stale"
    return "missing"


def availability(satellite, elements, start, end):
    """Half-open UTC intervals with fresh, stale, missing or retired elements."""
    stop = min(end, satellite.retired or end)
    epochs = [element.epoch for element in elements]
    cuts = {start, end}
    if start < stop < end:
        cuts.add(stop)
    for epoch in epochs:
        for age in (-MAX_AGE, -FRESH_AGE, FRESH_AGE, MAX_AGE):
            if start < epoch + age < stop:
                cuts.add(epoch + age)
    intervals = []
    ordered = sorted(cuts)
    for left, right in zip(ordered, ordered[1:]):
        middle = left + (right - left) / 2
        age = min((abs(middle - epoch) for epoch in epochs), default=timedelta.max)
        confidence = "retired" if middle >= stop else element_confidence(age)
        if intervals and intervals[-1]["confidence"] == confidence:
            intervals[-1]["end"] = right
        else:
            intervals.append({"start": left, "end": right, "confidence": confidence})
    return intervals
