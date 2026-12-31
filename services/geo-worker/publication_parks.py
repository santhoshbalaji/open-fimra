"""Possible fires in and around parks, from the same points as the public map."""

from collections import defaultdict
from datetime import UTC, datetime, timedelta

import numpy as np
import pyarrow.parquet as pq
import shapely
from h3.api import basic_int as h3
from pyproj import Transformer

from publication_area_cache import DAY, IST
from publication_areas import bounds as season_bounds, current_season, seasons
from publication_files import digest, read_json
from publication_months import months_between
from publication_rows import utc_text

INDEX = "parks/index.json"
METRIC = 7755
NEAR_METRES = 10_000
SCHEMA = 1
COLUMNS = ["inside", "near_10km", "other_land_estimate"]


class Parks:
    def __init__(self, reference):
        self.identity = digest([SCHEMA, reference])
        self.public = []
        self.inside = []
        inverse = Transformer.from_crs(METRIC, 4326, always_xy=True)
        forward = Transformer.from_crs(4326, METRIC, always_xy=True)
        self.project = forward.transform
        if reference["schema_version"] != 1:
            raise ValueError("Unsupported park reference")
        for item in reference["parks"]:
            polygon = shapely.from_wkb(bytes.fromhex(item["wkb"]))
            if polygon.is_empty or polygon.geom_type not in ("Polygon", "MultiPolygon") or not polygon.is_valid:
                raise ValueError(f"Invalid park outline for {item['slug']}")
            counted = polygon.buffer(NEAR_METRES, quad_segs=32)
            boundary = shapely.transform(counted.simplify(300), inverse.transform, interleaved=False)
            middle = inverse.transform(*polygon.representative_point().coords[0])
            self.public.append({
                **{key: item[key] for key in ("slug", "name", "aliases", "kind", "states", "districts", "outline_kind")},
                "middle": [round(n, 5) for n in middle],
                "bounds": [round(n, 5) for n in shapely.transform(counted, inverse.transform, interleaved=False).bounds],
                "area_km2": round(polygon.area / 1e6),
                "counted_area": shapely.geometry.mapping(shapely.set_precision(boundary, 0.00001)),
            })
            self.inside.append(polygon)
        self.index = shapely.STRtree(self.inside)
        self.daily = {}

    @classmethod
    def load(cls, path):
        return cls(read_json(path))

    def hits(self, lon, lat):
        if not len(lon):
            return
        if len(lon) == 1:
            x, y = self.project(float(lon[0]), float(lat[0]))
            points = shapely.points([x], [y])
        else:
            points = shapely.points(*self.project(lon, lat))
        rows, parks = self.index.query(points, predicate="dwithin", distance=NEAR_METRES)
        for park in np.unique(parks):
            own = rows[parks == park]
            inside = shapely.covers(self.inside[park], points[own])
            yield int(park), own, inside

    def month_points(self, counts, lon, lat):
        for park, rows, inside in self.hits(lon, lat):
            inner = np.count_nonzero(inside)
            counts[park, :2] += (inner, len(rows) - inner)

    def other_land_times(self, path):
        """Use the finest published activity grid in this cached day."""
        with pq.ParquetFile(path / "activity.parquet") as file:
            cell = "cell_r8" if "cell_r8" in file.schema_arrow.names else "cell"
            for batch in file.iter_batches(columns=[cell, "tree_cover_class", "observed_at"], use_threads=False):
                other = batch[1].to_numpy(zero_copy_only=False) != "in_tree_cover"
                cells, indexes = np.unique(batch[0].to_numpy()[other], return_inverse=True)
                if not len(cells):
                    continue
                lat, lon = np.array([h3.cell_to_latlng(int(n)) for n in cells]).T
                seen = batch[2].cast("int64").to_numpy()[other]
                for park, rows, _ in self.hits(lon, lat):
                    yield park, seen[np.isin(indexes, rows)]

    def day_times(self, path):
        counts = defaultdict(lambda: [[], [], []])
        with pq.ParquetFile(path / "points.geoparquet") as file:
            for batch in file.iter_batches(columns=["longitude", "latitude", "observed_at"], use_threads=False):
                seen = batch[2].cast("int64").to_numpy()
                for park, rows, inside in self.hits(batch[0].to_numpy(), batch[1].to_numpy()):
                    counts[park][0].append(seen[rows[inside]])
                    counts[park][1].append(seen[rows[~inside]])
        for park, seen in self.other_land_times(path):
            counts[park][2].append(seen)
        return {park: [np.sort(np.concatenate(parts)) if parts else np.empty(0, dtype=np.int64)
                       for parts in columns] for park, columns in counts.items()}

    def rolling(self, day_paths, cutoff):
        """Only the changed day artifacts are read on a regular update."""
        day_paths = list(day_paths)
        self.daily = {path: self.daily[path] for path in day_paths if path in self.daily}
        periods = np.zeros((len(self.public), 2, len(COLUMNS)), dtype=np.int64)
        start_times = np.array([micros(cutoff - timedelta(days=n)) for n in (1, 7)])
        end_time = micros(cutoff)
        for path in day_paths:
            if path not in self.daily:
                self.daily[path] = self.day_times(path)
            for park, columns in self.daily[path].items():
                for col, seen in enumerate(columns):
                    periods[park, :, col] += np.searchsorted(seen, end_time, side="right") - np.searchsorted(
                        seen, start_times, side="right")
        return periods.tolist()

    def write(self, output, day_paths, cutoff, monthly):
        periods = self.rolling(day_paths, cutoff)
        today = cutoff.astimezone(IST).date()
        current = current_season(today)
        season_months = {year: list(months_between(first, end - DAY))
                         for year in seasons(today) for first, end in [season_bounds(year)]}
        places = []
        for i, place in enumerate(self.public):
            slug = place["slug"]
            season_counts = {}
            for year, months in season_months.items():
                counts = [monthly[month]["counts"][i] for month in months if month in monthly]
                if counts:
                    season_counts[year] = [sum(column) if None not in column else None
                                           for column in zip(*counts, strict=True)]
            name = f"parks/{slug}.json"
            output.put(name, None, {
                "schema_version": SCHEMA, "slug": slug,
                "last_24h": periods[i][0], "last_7d": periods[i][1],
                "season_to_date": season_counts.get(current), "seasons": season_counts,
                "months": {month: item["counts"][i] for month, item in monthly.items()},
                "counted_area": place["counted_area"],
            })
            places.append({key: value for key, value in place.items() if key != "counted_area"}
                          | {"file": output.files[name]["path"]})
        output.put(INDEX, 45_000, {
            "schema_version": SCHEMA, "as_of": utc_text(cutoff), "columns": COLUMNS,
            "current_season": current, "radius_m": NEAR_METRES, "timezone": IST.key,
            "month_coverage": {month: item["until"] for month, item in monthly.items()},
            "parks": places,
        })


def micros(value):
    return (value - datetime(1970, 1, 1, tzinfo=UTC)) // timedelta(microseconds=1)


def month_other_land(parks, counts, paths, start, end, running):
    first, last = micros(start), micros(end)
    for path in paths:
        for park, seen in parks.other_land_times(path):
            counts[park, 2] += np.count_nonzero((seen >= first) & ((seen <= last) if running else (seen < last)))
