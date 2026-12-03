"""Load owner-supplied state and district polygons with LGD codes into private PostGIS."""
import argparse
from collections import Counter
import csv
from datetime import date
import math
import os
from pathlib import Path

import psycopg
from psycopg.types.json import Jsonb
from osgeo import gdal, ogr, osr

from basemap import spatial_ref
from reference import version_name
from sources import fingerprint

SOI = "https://onlinemaps.surveyofindia.gov.in/Digital_Product_Show.aspx/Home.aspx"
SOI_TERMS = "https://onlinemaps.surveyofindia.gov.in/addtocart.aspx"
LGD = "https://lgdirectory.gov.in/downloadDirectory.do"
LGD_POLICY = "https://lgdirectory.gov.in/copyRightPolicy.do"


def csv_rows(path, columns):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        if reader.fieldnames != columns:
            raise ValueError(f"Expected CSV columns: {','.join(columns)}")
        for row in reader:
            if None in row or any(field is None for field in row.values()):
                raise ValueError(f"Malformed CSV row {reader.line_num}")
            yield {key: value.strip() for key, value in row.items()}


def code_value(text):
    if not text.isascii() or not text.isdecimal() or not 0 < int(text) <= 2_147_483_647:
        raise ValueError("Expected a positive numeric LGD code")
    return int(text)


def directory_and_crosswalk(directory_path, crosswalk_path):
    directory = {}
    for row in csv_rows(directory_path, ["level", "lgd_code", "name", "state_lgd_code"]):
        level = row["level"]
        code = code_value(row["lgd_code"])
        parent = code_value(row["state_lgd_code"]) if row["state_lgd_code"] else None
        if level not in ("state", "district") or (level == "district") != (parent is not None):
            raise ValueError("LGD directory requires states and districts with parent state codes")
        if not row["name"] or (level, code) in directory:
            raise ValueError("Duplicate LGD code or missing English name")
        directory[level, code] = (row["name"], parent)
    for _, parent in directory.values():
        if parent is not None and ("state", parent) not in directory:
            raise ValueError("District references a missing LGD state")

    crosswalk = {}
    for row in csv_rows(crosswalk_path, ["level", "source_id", "lgd_code"]):
        key = (row["level"], row["source_id"])
        code = code_value(row["lgd_code"])
        if not key[1] or key in crosswalk or (key[0], code) not in directory:
            raise ValueError("Crosswalk contains a duplicate source ID or a missing LGD entry")
        crosswalk[key] = code
    if {level for level, _ in crosswalk} != {"state", "district"}:
        raise ValueError("Crosswalk must map both states and districts")
    if len({(level, code) for (level, _), code in crosswalk.items()}) != len(crosswalk):
        raise ValueError("Crosswalk must use each state or district LGD code at most once")
    return directory, crosswalk


def shapefile_inputs(path):
    if path.suffix.lower() != ".shp":
        raise ValueError("Supply a shapefile for each boundary level")
    paths = [path, *(path.with_suffix(suffix) for suffix in (".dbf", ".prj", ".shx"))]
    encoding = path.with_suffix(".cpg")
    if encoding.is_file():
        paths.append(encoding)
    return [{"file": item.name, **fingerprint(item)} for item in paths]


def excluded_features(path, crosswalk):
    excluded = {}
    if path:
        for row in csv_rows(path, ["level", "source_id", "reason"]):
            key = (row["level"], row["source_id"])
            if (key[0] not in ("state", "district") or not key[1] or not row["reason"]
                    or key in excluded or key in crosswalk):
                raise ValueError("Exclusions require a unique source ID, valid level and reason outside the crosswalk")
            excluded[key] = row["reason"]
    return excluded


def units(path, level, id_field, directory, crosswalk, excluded):
    source_ids = {source for entry_level, source in crosswalk.keys() | excluded.keys() if entry_level == level}
    with gdal.OpenEx(str(path), gdal.OF_VECTOR) as source:
        layer = source.GetLayer()
        reference = layer.GetSpatialRef()
        if reference is None or (id_field != "@fid" and layer.GetLayerDefn().GetFieldIndex(id_field) < 0):
            raise ValueError(f"Missing CRS or source ID field for {level} boundaries")
        reference = reference.Clone()
        reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        project = osr.CoordinateTransformation(reference, spatial_ref(4326))
        for feature in layer:
            raw_id = feature.GetFID() if id_field == "@fid" else feature.GetField(id_field)
            source_id = str(raw_id).strip() if raw_id is not None else ""
            if source_id not in source_ids:
                raise ValueError(f"Duplicate or unmapped {level} source ID: {source_id}")
            source_ids.remove(source_id)
            if (level, source_id) in excluded:
                continue
            geometry = feature.GetGeometryRef()
            if geometry is None or geometry.GetGeometryName() not in ("POLYGON", "MULTIPOLYGON"):
                raise ValueError(f"Expected a polygon for {level} source ID {source_id}")
            geometry = geometry.Clone()
            geometry.FlattenTo2D()
            geometry.Transform(project)
            geometry = ogr.ForceToMultiPolygon(geometry)
            west, east, south, north = geometry.GetEnvelope()
            if (not all(map(math.isfinite, (west, east, south, north)))
                    or not (-180 <= west < east <= 180 and -90 <= south < north <= 90)):
                raise ValueError(f"Invalid WGS 84 extent for {level} source ID {source_id}")
            code = crosswalk[level, source_id]
            name, parent = directory[level, code]
            yield level, code, name, parent, bytes(geometry.ExportToWkb())
    if source_ids:
        raise ValueError(f"Crosswalk or exclusions reference {len(source_ids)} missing {level} polygons")


def load(connection, version, states, districts, state_id, district_id, directory_path, crosswalk_path,
         soi_retrieved, lgd_retrieved, *, excluded_path=None, synthetic=False):
    directory, crosswalk = directory_and_crosswalk(directory_path, crosswalk_path)
    excluded = excluded_features(excluded_path, crosswalk)
    mapped = {(level, code) for (level, _), code in crosswalk.items()}
    if mapped != directory.keys():
        raise ValueError("Boundary release and directory must cover exactly the same LGD units")
    boundary_files = {"state": shapefile_inputs(states), "district": shapefile_inputs(districts)}
    sources = {
        "boundaries": {
            "url": SOI, "terms_url": SOI_TERMS, "terms": "Survey of India portal terms, server-side use only",
            "attribution": "Survey of India", "retrieved_at": soi_retrieved, "inputs": boundary_files,
        },
        "lgd": {
            "url": LGD, "terms_url": LGD_POLICY,
            "terms": "LGD Copyright Policy permits accurate reproduction with prominent credit, excluding third-party material",
            "attribution": "Local Government Directory, Ministry of Panchayati Raj, Government of India",
            "retrieved_at": lgd_retrieved,
            "inputs": [{"file": directory_path.name, **fingerprint(directory_path)}],
        },
        "crosswalk": {"file": crosswalk_path.name, **fingerprint(crosswalk_path)},
    }
    if synthetic:
        sources = {"synthetic": {"inputs": boundary_files, "csv": [
            {"file": path.name, **fingerprint(path)} for path in (directory_path, crosswalk_path)
        ]}}
    if excluded_path:
        counts = {level: Counter() for level in ("state", "district")}
        for (level, _), reason in excluded.items():
            counts[level][reason] += 1
        sources["excluded"] = {
            "file": excluded_path.name, **fingerprint(excluded_path),
            "counts": {
                level: {"total": sum(reasons.values()), "by_reason": dict(reasons)}
                for level, reasons in counts.items()
            },
        }
    with connection.transaction():
        connection.execute(Path(__file__).with_name("admin.sql").read_text(encoding="utf-8"))
        server = connection.execute("SELECT version(), public.postgis_full_version()").fetchone()
        manifest = {
            "schema_version": 2, "source_version": version, "sources": sources,
            "source_id_fields": {"state": state_id, "district": district_id},
            "steps": ["Match source IDs using the reviewed LGD crosswalk and skip reviewed exclusions",
                      "Reproject polygons to WGS 84 and store as MultiPolygon with LGD names"],
            "tools": {"gdal": gdal.VersionInfo("RELEASE_NAME"), "psycopg": psycopg.__version__,
                      "postgres": server[0], "postgis": server[1]},
        }
        connection.execute("INSERT INTO ref_admin.builds (source_version, manifest) VALUES (%s, %s)",
                           (version, Jsonb(manifest)))
        sql = """INSERT INTO ref_admin.units (source_version, level, lgd_code, name, state_lgd_code, geom)
                 VALUES (%s, %s, %s, %s, %s, public.ST_GeomFromWKB(%s, 4326))"""
        with connection.cursor() as cursor:
            for path, level, id_field in ((states, "state", state_id), (districts, "district", district_id)):
                cursor.executemany(sql, ((version, *unit)
                                         for unit in units(path, level, id_field, directory, crosswalk, excluded)))
        # Upgrade previously loaded versions too, using their unchanged polygons.
        connection.execute("""
            INSERT INTO ref_admin.unit_parts (source_version, level, lgd_code, geom)
            SELECT u.source_version, u.level, u.lgd_code, part.geom
            FROM ref_admin.units u CROSS JOIN LATERAL public.ST_Subdivide(u.geom, 256) AS part(geom)
            WHERE NOT EXISTS (SELECT FROM ref_admin.unit_parts p
                              WHERE (p.source_version, p.level, p.lgd_code) = (u.source_version, u.level, u.lgd_code))
        """)
        connection.execute("ANALYZE ref_admin.units")
        connection.execute("ANALYZE ref_admin.unit_parts")


def private_input(value):
    path = Path(value).expanduser().resolve(strict=True)
    if any((parent / ".git").exists() for parent in path.parents):
        raise ValueError("Real administrative inputs must live outside Git working trees")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-version", type=version_name, required=True)
    for name in ("states", "districts", "lgd", "crosswalk"):
        parser.add_argument("--" + name, type=private_input, required=True)
    parser.add_argument("--excluded", type=private_input)
    parser.add_argument("--state-id-field", required=True)
    parser.add_argument("--district-id-field", required=True)
    parser.add_argument("--soi-retrieved", type=date.fromisoformat, required=True)
    parser.add_argument("--lgd-retrieved", type=date.fromisoformat, required=True)
    args = parser.parse_args()
    gdal.UseExceptions()
    ogr.UseExceptions()
    osr.UseExceptions()
    gdal.SetConfigOption("PROJ_NETWORK", "OFF")
    with psycopg.connect(os.environ["FIMRA_REFERENCE_DATABASE_URL"]) as connection:
        load(connection, args.source_version, args.states, args.districts,
             args.state_id_field, args.district_id_field, args.lgd, args.crosswalk,
             args.soi_retrieved.isoformat(), args.lgd_retrieved.isoformat(), excluded_path=args.excluded)
    print(f"Loaded private administrative version {args.source_version}")


if __name__ == "__main__":
    main()
