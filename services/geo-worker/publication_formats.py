"""Bounded exports, map layers, and incremental point changes."""

import csv
import gzip
import struct
from collections import Counter
from contextlib import ExitStack, contextmanager
from datetime import timedelta
from itertools import islice

import pyarrow as pa
import pyarrow.parquet as pq
from h3.api import basic_int as h3
from osgeo import gdal, ogr, osr
from publication_rights import CC_BY, LICENSE, NOTICE, RIGHTS_URL
from publication_rows import compact, utc_text

BATCH_SIZE = 8192
RESOLUTIONS = (3, 4, 5, 6)
FINE_RESOLUTIONS = (7, 8)
MAP_RESOLUTIONS = (*RESOLUTIONS, *FINE_RESOLUTIONS)
MAP_INITIAL_BYTES = 110_000
MAP_POINT_TEXT = ("hotspot_id", "source", "confidence", "state", "state_lgd_code", "district", "district_lgd_code")
MAP_DETAIL_TEXT = ("satellite", "instrument")
POINTS = pa.schema([
    ("hotspot_id", pa.string()), ("observed_at", pa.timestamp("us", tz="UTC")),
    ("longitude", pa.float64()), ("latitude", pa.float64()),
    ("source", pa.string()), ("product", pa.string()), ("satellite", pa.string()),
    ("instrument", pa.string()), ("scan_m", pa.float32()), ("track_m", pa.float32()),
    ("brightness_k", pa.float32()), ("frp_mw", pa.float32()), ("confidence", pa.string()),
    ("day_night", pa.string()), ("tree_cover_share", pa.float64()),
    ("source_records", pa.string()), ("state", pa.string()), ("state_lgd_code", pa.string()),
    ("district", pa.string()), ("district_lgd_code", pa.string()), ("geometry", pa.binary()),
], metadata={b"geo": compact({
    "version": "1.1.0", "primary_column": "geometry",
    "columns": {"geometry": {"encoding": "WKB", "geometry_types": ["Point"]}},
}).encode()})
AGGREGATES = pa.schema([
    ("resolution", pa.int8()), ("h3_cell", pa.string()), ("tree_cover_class", pa.string()),
    ("source", pa.string()), ("count", pa.int64()),
])
ACTIVITY = pa.schema([
    ("observed_at", pa.timestamp("us", tz="UTC")), ("cell", pa.uint64()),
    ("tree_cover_class", pa.string()), ("source", pa.string()), ("cell_r8", pa.uint64()),
])
FILES = ("points.csv", "points.geoparquet", "aggregates.csv", "aggregates.parquet", "README.txt")
DOWNLOAD_METADATA = {
    b"notice": NOTICE.encode(),
    b"license": LICENSE.encode(),
    b"license_url": CC_BY.encode(),
    b"credits_url": RIGHTS_URL.encode(),
}


def json_point(row):
    fields = {name: row[name] for name in POINTS.names if name != "geometry"}
    fields["observed_at"] = utc_text(fields["observed_at"])
    return fields


def parquet_rows(path, columns=None):
    with pq.ParquetFile(path) as reader:
        for batch in reader.iter_batches(batch_size=BATCH_SIZE, columns=columns, use_threads=False):
            yield from batch.to_pylist()


def has_activity(path):
    with pq.ParquetFile(path / "activity.parquet") as reader:
        return reader.metadata.num_rows > 0


def has_fine_cells(path):
    with pq.ParquetFile(path / "activity.parquet") as reader:
        return "cell_r8" in reader.schema_arrow.names


def write_parquet(writer, schema, rows):
    while batch := list(islice(rows, BATCH_SIZE)):
        writer.write_table(pa.Table.from_pylist(batch, schema=schema))


@contextmanager
def downloads(path, name, extension, schema):
    columns = [field for field in schema.names if field != "geometry"]
    metadata = {**(schema.metadata or {}), **DOWNLOAD_METADATA}
    with (path / f"{name}.csv").open("w", encoding="utf-8", newline="") as file, \
            pq.ParquetWriter(path / f"{name}.{extension}", schema.with_metadata(metadata), compression="zstd") as writer:
        csv_writer = csv.DictWriter(file, fieldnames=columns, extrasaction="ignore")
        csv_writer.writeheader()

        def write(rows):
            def convert(row):
                csv_writer.writerow(json_point(row) if schema == POINTS else row)
                return row

            write_parquet(writer, schema, (convert(row) for row in rows))

        yield write


def cells(cell):
    for resolution in RESOLUTIONS:
        yield resolution, cell if resolution == RESOLUTIONS[-1] else h3.cell_to_parent(cell, resolution)


def aggregate_rows(counts):
    for (resolution, cell, classification, source), count in sorted(counts.items()):
        yield {"resolution": resolution, "h3_cell": h3.int_to_str(cell),
               "tree_cover_class": classification, "source": source, "count": count}


def daily(path, rows):
    counts = Counter()
    activity = []

    with pq.ParquetWriter(path / "activity.parquet", ACTIVITY, compression="zstd") as writer, \
            downloads(path, "points", "geoparquet", POINTS) as points:
        def points_and_activity():
            for observed, lat, lon, classification, source, point in rows:
                # Keep the coarse hierarchy rooted in the direct level 6 cell.
                cell = h3.latlng_to_cell(lat, lon, RESOLUTIONS[-1])
                activity.append({"observed_at": observed, "cell": cell, "tree_cover_class": classification,
                                 "source": source, "cell_r8": h3.latlng_to_cell(lat, lon, FINE_RESOLUTIONS[-1])})
                if len(activity) >= BATCH_SIZE:
                    write_parquet(writer, ACTIVITY, iter(activity))
                    activity.clear()
                for resolution, parent in cells(cell):
                    counts[resolution, parent, classification, source] += 1
                if point is not None:
                    # Little-endian OGC WKB Point, in longitude/latitude order.
                    point["geometry"] = struct.pack("<BIdd", 1, 1, lon, lat)
                    yield point

        points(points_and_activity())
        write_parquet(writer, ACTIVITY, iter(activity))
    with downloads(path, "aggregates", "parquet", AGGREGATES) as aggregates:
        aggregates(aggregate_rows(counts))


def monthly(path, days):
    with downloads(path, "points", "geoparquet", POINTS) as points:
        points(row for day in days for row in parquet_rows(day / "points.geoparquet"))
    counts = Counter()
    for day in days:
        for row in parquet_rows(day / "aggregates.parquet"):
            counts[row["resolution"], h3.str_to_int(row["h3_cell"]),
                   row["tree_cover_class"], row["source"]] += row["count"]
    with downloads(path, "aggregates", "parquet", AGGREGATES) as aggregates:
        aggregates(aggregate_rows(counts))


def age_bucket(duration):
    for limit, label in ((6, "lt_6h"), (24, "6h_24h"), (72, "1d_3d"), (168, "3d_7d")):
        if duration < timedelta(hours=limit):
            return label
    raise ValueError("Detection falls outside the map window")


def map_cells(path, days, cutoff, resolutions=MAP_RESOLUTIONS):
    counts = Counter()
    week = cutoff - timedelta(days=7)
    for day in days:
        for row in parquet_rows(day / "activity.parquet"):
            observed = row["observed_at"]
            if week < observed <= cutoff:
                age = age_bucket(cutoff - observed)
                fine = row["cell_r8"]
                for res, cell in (*cells(row["cell"]), (7, h3.cell_to_parent(fine, 7)), (8, fine)):
                    if res in resolutions:
                        counts[res, cell, row["tree_cover_class"], row["source"], age] += 1
    sorted_counts = sorted(counts.items())
    for resolution in resolutions:
        rows = [[h3.int_to_str(cell), classification, source, age, count]
                for (res, cell, classification, source, age), count in sorted_counts if res == resolution]
        (path / f"h3-r{resolution}.json").write_text(compact({
            "resolution": resolution,
            "columns": ["h3_cell", "tree_cover_class", "source", "age", "count"],
            "rows": rows,
        }) + "\n", encoding="utf-8")


def map_layers(path, days, cutoff):
    days = tuple(days)
    map_cells(path, days, cutoff)
    week = cutoff - timedelta(days=7)
    today = cutoff - timedelta(days=1)
    gdal.UseExceptions()
    ogr.UseExceptions()
    crs = osr.SpatialReference()
    crs.ImportFromEPSG(4326)
    with ExitStack() as stack:
        geojson = stack.enter_context((path / "hotspots-24h.geojson").open("w", encoding="utf-8"))
        geojson.write('{"type":"FeatureCollection","features":[')
        flat = ogr.GetDriverByName("FlatGeobuf").CreateDataSource(str(path / "hotspots-7d.fgb"))
        stack.callback(flat.Close)
        layer = flat.CreateLayer("hotspots", crs, ogr.wkbPoint)
        for field in (*MAP_POINT_TEXT, *MAP_DETAIL_TEXT, "observed_at"):
            layer.CreateField(ogr.FieldDefn(field, ogr.OFTString))
        layer.CreateField(ogr.FieldDefn("tree_cover_share", ogr.OFTReal))
        layer.CreateField(ogr.FieldDefn("frp_mw", ogr.OFTReal))
        first = True
        for day in days:
            details = (*MAP_POINT_TEXT, *MAP_DETAIL_TEXT, "tree_cover_share", "frp_mw")
            fields = [*details, "observed_at", "longitude", "latitude"]
            for row in parquet_rows(day / "points.geoparquet", fields):
                observed = row["observed_at"]
                if not week < observed <= cutoff:
                    continue
                props = {key: row[key] for key in details if row[key] is not None}
                if "frp_mw" in props:
                    props["frp_mw"] = round(props["frp_mw"], 2)
                props["observed_at"] = utc_text(observed)
                coords = [row["longitude"], row["latitude"]]
                feature = ogr.Feature(layer.GetLayerDefn())
                for key, value in props.items():
                    feature.SetField(key, value)
                geom = ogr.Geometry(ogr.wkbPoint)
                geom.AddPoint_2D(*coords)
                feature.SetGeometry(geom)
                layer.CreateFeature(feature)
                if observed > today:
                    if not first:
                        geojson.write(",")
                    first = False
                    geojson.write(compact({"type": "Feature", "geometry": {"type": "Point", "coordinates": coords},
                                           "properties": props}))
        geojson.write("]}\n")

    def gzip_bytes(name):
        return len(gzip.compress((path / name).read_bytes(), compresslevel=5, mtime=0))

    overview_size = gzip_bytes("h3-r3.json")
    points_size = gzip_bytes("hotspots-24h.geojson")
    return {
        "overview_gzip_bytes": overview_size,
        "points_24h_gzip_bytes": points_size,
        "overview_initial": overview_size <= MAP_INITIAL_BYTES,
        "points_24h_initial": overview_size + points_size <= MAP_INITIAL_BYTES,
    }


def changed_points(before, after):
    old = iter(parquet_rows(before / "points.geoparquet")) if before else iter(())
    new = iter(parquet_rows(after / "points.geoparquet")) if after else iter(())
    left, right = next(old, None), next(new, None)
    while left is not None or right is not None:
        if right is None or (left is not None and int(left["hotspot_id"]) < int(right["hotspot_id"])):
            yield {"op": "removed", "hotspot_id": left["hotspot_id"]}
            left = next(old, None)
        elif left is None or int(right["hotspot_id"]) < int(left["hotspot_id"]):
            yield {"op": "added", "point": json_point(right)}
            right = next(new, None)
        else:
            if left != right:
                yield {"op": "updated", "point": json_point(right)}
            left, right = next(old, None), next(new, None)
