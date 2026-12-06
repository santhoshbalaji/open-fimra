"""Publish the outlook's model grid and geometry-free regional summaries."""

from datetime import datetime

import numpy as np
import shapely
from osgeo import gdal, ogr, osr
from pyproj import Transformer

from fire_weather_outlook import CPC_ID, CACHE_FILE, LEADS, MAX_AGE, MAX_CELLS, read_cache
from publication_rows import utc_text

SCHEMA = 1
PREFIX = "outlook/"
INDEX = PREFIX + "index.json"
SUMMARY = "outlook.json"
CLASSES = ("Low", "Moderate", "High", "Very high", "Extreme", "Very extreme")
BREAKS = (11.2, 21.3, 38.0, 50.0, 70.0)
CLASS_SOURCE = "https://gwis.jrc.ec.europa.eu/about-gwis/technical-background/fire-danger-forecast"
EQUAL_AREA = Transformer.from_crs(4326, 6933, always_xy=True)
CPC_RIGHTS = {
    "id": CPC_ID, "dataset": "NOAA CPC GEFS Fire Weather Index", "terms": "Public domain",
    "url": "https://ftp.cpc.ncep.noaa.gov/CPC/li.xu/FWI/",
    "license_url": "https://www.weather.gov/disclaimer",
    "credit": ("Source: NOAA/NWS/NCEP Climate Prediction Center, Global Wildfire Forecast Dashboard, "
               "GEFS 00 UTC Canadian Fire Weather Index ensemble mean. "
               "India subset and area statistics by Open FIMRA Fire Map."),
    "use": "Fire Weather Index outlook grid and regional summaries",
}


SOURCE_RIGHTS = {CPC_ID: CPC_RIGHTS}


def outlook_at(cache, source, cutoff):
    """Withhold any cached run outside its publication window."""
    status = {"schema_version": SCHEMA, "status": "unavailable", "reason": "missing", "source": source}
    if source not in SOURCE_RIGHTS:
        return {**status, "reason": "source_inactive"}, None
    record = read_cache(cache / CACHE_FILE)
    if not record or record.get("source") != source:
        return status, None
    try:
        run = datetime.fromisoformat(record["model_run_at"])
        issued = datetime.fromisoformat(record["issued_at"])
        retrieved = datetime.fromisoformat(record["retrieved_at"])
        valid = [datetime.fromisoformat(value) for value in record["valid_at"]]
        grid = record["grid"]
        cells = grid["width"] * grid["height"]
        if not (len(valid) == LEADS and len(record["values"]) == LEADS and 1 <= cells <= MAX_CELLS and
                all(len(values) == cells for values in record["values"]) and run <= issued <= retrieved):
            return status, None
        expires = run + MAX_AGE
        # The publisher cutoff rounds down to its cadence. A new retrieval
        # can arrive later within the same cycle.
        if issued > cutoff or cutoff < run:
            return status, None
        if cutoff >= expires:
            return {**status, "reason": "stale"}, None
    except (TypeError, KeyError, ValueError, OverflowError):
        return status, None
    return {
        "schema_version": SCHEMA, "status": "available", "source": source,
        **{name: record[name] for name in ("model_run_at", "issued_at", "retrieved_at")},
        "expires_at": utc_text(expires), "grid_degrees": grid["step"],
        "class_names": CLASSES, "class_breaks": BREAKS, "class_source": CLASS_SOURCE,
        "attribution": SOURCE_RIGHTS[source],
    }, record


def classify(values):
    # The published GWIS table includes 70 in Extreme and starts Very extreme above 70.
    limits = np.array(BREAKS, dtype=values.dtype)
    bins = np.searchsorted(limits, values, side="right")
    return np.where(values == limits[-1], len(limits) - 1, bins)


def summarize(values, weights, region_area):
    valid = np.isfinite(values) & (weights > 0)
    covered = weights[valid].sum()
    if not covered:
        return {"mean_fwi": None, "covered_share": 0, "class_shares": None}
    classes = np.bincount(classify(values[valid]), weights=weights[valid], minlength=len(CLASSES))
    return {
        "mean_fwi": round(float(np.average(values[valid], weights=weights[valid])), 1),
        "covered_share": round(min(1, float(covered / region_area)), 4),
        "class_shares": (classes / covered).round(4).tolist(),
    }


def summary_rows(db, admin_version, places, mask, cells, values):
    if not admin_version:
        return
    # Keep the private geometry on the server and fetch one unit at a time.
    projected_cells = shapely.transform(cells, EQUAL_AREA.transform, interleaved=False)
    index = shapely.STRtree(projected_cells)
    with db.cursor(name="outlook_areas") as cursor:
        cursor.itersize = 1
        cursor.execute("""
            SELECT level, lgd_code, ST_AsBinary(geom) AS geometry
            FROM ref_admin.units WHERE source_version = %s ORDER BY level, lgd_code
        """, (admin_version,))
        for row in cursor:
            key = f'{row["level"]}/{row["lgd_code"]}'
            place = places[key]
            region = shapely.intersection(shapely.from_wkb(row["geometry"]), mask)
            region = shapely.transform(region, EQUAL_AREA.transform, interleaved=False)
            candidates = np.sort(index.query(region, predicate="intersects"))
            weights = shapely.area(shapely.intersection(projected_cells[candidates], region))
            regional = [summarize(day[candidates], weights, region.area) for day in values]
            yield key, {"name": place["name"], "lgd_code": place["lgd_code"]}, regional


def write_tiles(path, cells, values, valid_at, attribution):
    with gdal.config_options({"GDAL_NUM_THREADS": "1"}), gdal.ExceptionMgr(), ogr.ExceptionMgr(), osr.ExceptionMgr():
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(4326)
        srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        with gdal.GetDriverByName("PMTiles").Create(str(path), 0, 0, 0, gdal.GDT_Unknown, [
            "NAME=Fire weather outlook", "MINZOOM=2", "MAXZOOM=7", "MAX_SIZE=500000",
            f'DESCRIPTION={valid_at}. {attribution["credit"]} {attribution["url"]} {attribution["license_url"]}',
        ]) as dataset:
            layer = dataset.CreateLayer("fwi", srs, ogr.wkbPolygon)
            layer.CreateField(ogr.FieldDefn("fwi", ogr.OFTReal))
            layer.CreateField(ogr.FieldDefn("class", ogr.OFTInteger))
            layer_definition = layer.GetLayerDefn()
            for geometry, value, category in zip(shapely.to_wkb(cells), values, classify(values)):
                feature = ogr.Feature(layer_definition)
                feature.SetGeometry(ogr.CreateGeometryFromWkb(geometry))
                feature.SetField("fwi", float(value))
                feature.SetField("class", int(category))
                layer.CreateFeature(feature)


def write_outlook(output, scratch, reuse, db, admin_version, places, mask, status, record):
    if reuse:
        for name in output.previous_files:
            if name.startswith(PREFIX) or name.startswith("areas/") and name.endswith("/" + SUMMARY):
                output.reuse(name)
        return
    if record is None:
        output.put(INDEX, 4000, status)
        return
    grid = record["grid"]
    step = grid["step"]
    values = np.array(record["values"], dtype=np.float32)
    index, = np.nonzero(np.isfinite(values).any(axis=0))
    rows, columns = np.divmod(index, grid["width"])
    x, y = grid["west"] + columns * step, grid["north"] - rows * step
    cells = shapely.box(x, y - step, x + step, y)
    values = values[:, index]
    valid = record["valid_at"]
    days = []
    for start, day in zip(valid, values):
        filename = f"fwi-{start[:10]}.pmtiles"
        path = scratch / filename
        measured = np.isfinite(day)
        write_tiles(path, cells[measured], day[measured], start, status["attribution"])
        if path.stat().st_size > 8_000_000:
            raise ValueError("Outlook tile archive exceeds its byte budget")
        logical = PREFIX + filename
        output.move(logical, path)
        days.append({"valid_at": start, "tiles": output.files[logical]["path"]})
    output.put(INDEX, 4000, {**status, "days": days, "regional_summaries": bool(admin_version)})
    for key, place, regional in summary_rows(db, admin_version, places, mask, cells, values):
        output.put(f"areas/{key}/{SUMMARY}", 4000, {
            **place, "model_run_at": status["model_run_at"], "attribution": status["attribution"],
            "days": [{"valid_at": start, **summary} for start, summary in zip(valid, regional)],
        })
