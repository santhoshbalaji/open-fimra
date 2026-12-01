"""Attribution and terms distributed with every Fire Map snapshot."""

CC_BY = "https://creativecommons.org/licenses/by/4.0/"
NOTICE = (
    "Independent satellite observations, not an official service. Hotspots are possible fires: fires can be missed, "
    "other heat can appear, and data can be late. Do not use this map for emergencies. "
    "To report a fire, contact the local forest department or call 112."
)
FIRMS_ACKNOWLEDGEMENT = (
    "We acknowledge the use of data and/or imagery from NASA's Fire Information for Resource Management System "
    "(FIRMS) (https://earthdata.nasa.gov/firms), part of NASA's Land, Atmosphere Near real-time Capability "
    "for Earth observations (LANCE) (https://earthdata.nasa.gov/lance) and NASA's Earth Science Data and "
    "Information System (ESDIS)."
)
TREE_COVER_LABEL = "Tree cover (ESA WorldCover 2021)"
MASK_VERSION = "natural-earth-5.1.2-india-pov"
MASK_SHA256 = "3e67a5a6ddeff3247ca8400cd2514fd4a5ac6e5432823b25d610a7028597d45f"

UPSTREAM = [
    {
        "id": "firms", "dataset": "NASA FIRMS", "terms": "Open with citation",
        "url": "https://www.earthdata.nasa.gov/data/tools/firms",
        "citation_url": "https://earthdata.nasa.gov/earth-observation-data/near-real-time/citation#ed-lance-disclaimer",
        "credit": FIRMS_ACKNOWLEDGEMENT,
        "use": "FIRMS satellite observations and their aggregates",
    },
    {
        "id": "noaa_nodd", "dataset": "NOAA JPSS VIIRS Enterprise Active Fire", "terms": "Public domain",
        "url": "https://registry.opendata.aws/noaa-jpss/",
        "credit": ("NOAA/NESDIS JPSS VIIRS Enterprise Active Fire, via NOAA Open Data Dissemination (NODD). "
                   "Processed by Open FIMRA; not original NOAA data."),
        "use": "NOAA satellite observations and their aggregates when present",
    },
    {
        "id": "worldcover", "dataset": "ESA WorldCover 2021 v200", "terms": "CC BY 4.0",
        "url": "https://esa-worldcover.org/en/data-access", "license_url": CC_BY,
        "citation_url": "https://doi.org/10.5281/zenodo.7254221",
        "credit": "© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium.",
        "use": "Open FIMRA derives tree-cover shares and classes from the map",
    },
    {
        "id": "cdse", "dataset": "Copernicus Sentinel-3 SLSTR", "terms": "Free to use with attribution",
        "url": "https://dataspace.copernicus.eu/terms-and-conditions",
        "use": "Copernicus satellite observations and their aggregates when present",
    },
    {
        "id": "lsasaf", "dataset": "EUMETSAT LSA SAF SEVIRI FRP", "terms": "CC BY 4.0",
        "url": "https://lsa-saf.eumetsat.int/en/data/products/fire-products/", "license_url": CC_BY,
        "credit": "EUMETSAT LSA SAF fire radiative power data.",
        "use": "Meteosat satellite observations and their aggregates when present",
    },
    {
        "id": "natural_earth", "dataset": "Natural Earth", "terms": "Public domain",
        "url": "https://www.naturalearthdata.com/about/terms-of-use/",
        "credit": "Made with Natural Earth.",
        "use": "Server-side country mask and separately distributed physical basemap",
    },
]


def sentinel_credit(years):
    if not years:
        return "No Copernicus Sentinel-3 observations in this snapshot."
    first, last = min(years), max(years)
    period = str(first) if first == last else f"{first}–{last}"
    return f"Contains modified Copernicus Sentinel data {period}."


def rights(sentinel_years):
    observations = [item["id"] for item in UPSTREAM if item["id"] not in {"worldcover", "natural_earth"}]
    classified = observations + ["worldcover", "natural_earth"]
    return {
        "notice": NOTICE, "tree_cover_label": TREE_COVER_LABEL,
        "derived_data": {"license": "CC BY 4.0", "url": CC_BY, "credit": "Open FIMRA Fire Map"},
        "upstream": [dict(item, credit=sentinel_credit(sentinel_years)) if item["id"] == "cdse" else item
                     for item in UPSTREAM],
        "datasets": {
            "hotspot_points": classified,
            "h3_counts": classified,
            "point_changes": classified,
            "source_freshness": observations,
        },
    }
