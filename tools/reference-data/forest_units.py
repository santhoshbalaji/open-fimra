"""Make one indexed file of forest beats and recorded forest areas, for private use.

The Forest Survey of India has not given permission to put these layers on the internet.
Keep the inputs, this file and everything made from it off public hosts until it does.
"""
import argparse
from pathlib import Path
import re

from osgeo import gdal, ogr, osr
import pyarrow.parquet as parquet

# The beat file already names the range and division of each beat.
FIELDS = {"beat": "beat_name", "range": "range", "division": "division", "forest": "name_of_rf"}
BLANK = {"", "na", "n/a", "nil", "null", "none", "0", "-"}


def clean(value):
    words = " ".join((value or "").replace("_", " ").split())
    # The page already says which one is the beat, the range and the division.
    words = re.sub(r"(?i)(?<=\w)( forest)?,? (beat|range|division)$", "", words)
    if words.lower() in BLANK:
        return None
    return words.title() if words.isupper() or words.islower() else words


def add(layer, path, recorded):
    source = parquet.ParquetFile(path)
    names = {name.lower(): name for name in source.schema_arrow.names}
    columns = {field: names[name] for field, name in FIELDS.items()}
    definition = layer.GetLayerDefn()
    count = 0
    for batch in source.iter_batches(batch_size=5_000, columns=[*columns.values(), names["geometry"]]):
        for row in batch.to_pylist():
            if not row[names["geometry"]]:
                continue
            feature = ogr.Feature(definition)
            for field, name in columns.items():
                if value := clean(row[name]):
                    feature.SetField(field, value)
            feature.SetField("recorded", int(recorded))
            feature.SetGeometryDirectly(ogr.CreateGeometryFromWkb(bytes(row[names["geometry"]])))
            layer.CreateFeature(feature)
            count += 1
    return count


def build(beats, recorded, output):
    gdal.UseExceptions()
    if output.exists():
        raise ValueError(f"{output} exists. Use a new name for a new build")
    temporary = output.with_name(f".{output.name}")
    temporary.unlink(missing_ok=True)
    grid = osr.SpatialReference()
    grid.ImportFromEPSG(4326)
    data = ogr.GetDriverByName("FlatGeobuf").CreateDataSource(str(temporary))
    layer = data.CreateLayer("forest-units", grid, ogr.wkbUnknown, ["SPATIAL_INDEX=YES"])
    for field in FIELDS:
        layer.CreateField(ogr.FieldDefn(field, ogr.OFTString))
    layer.CreateField(ogr.FieldDefn("recorded", ogr.OFTInteger))
    counts = {"beats": add(layer, beats, False), "recorded": add(layer, recorded, True)}
    layer = data = None
    temporary.rename(output)
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--beats", type=Path, required=True)
    parser.add_argument("--recorded", type=Path, required=True, help="Recorded forest areas")
    parser.add_argument("--output", type=Path, required=True, help="A new .fgb file")
    args = parser.parse_args()
    print(build(args.beats, args.recorded, args.output))


if __name__ == "__main__":
    main()
