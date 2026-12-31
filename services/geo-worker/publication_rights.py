"""Attribution and terms distributed with every Fire Map snapshot."""

from datetime import UTC, datetime

CC_BY = "https://creativecommons.org/licenses/by/4.0/"
LICENSE = "CC BY 4.0"
CREDIT = "Open FIMRA Fire Map"
RIGHTS_URL = "https://fimra.cloud/data/#rights"
NOTICE = (
    "In an emergency in India, call 112. To report a fire, contact the local forest department. "
    "Do not use this map for emergencies. These are independent satellite observations. Hotspots show possible fires. "
    "Satellites can miss fires or pick up other heat. Data can arrive late."
)
FIRMS_ACKNOWLEDGEMENT = (
    "We acknowledge the use of data and/or imagery from NASA's Fire Information for Resource Management System "
    "(FIRMS) (https://earthdata.nasa.gov/firms), part of NASA's Land, Atmosphere Near real-time Capability "
    "for Earth observations (LANCE) (https://earthdata.nasa.gov/lance) and NASA's Earth Science Data and "
    "Information System (ESDIS)."
)
TREE_COVER_LABEL = "Tree cover (ESA WorldCover 2021)"
SELECTION = (
    "A hotspot is published as a point, and counted as in_tree_cover, when at least half of its pixel is tree cover "
    "or lies on recorded forest. Hotspots at places that are hot all year, such as mines and factories, are counted as "
    "outside_tree_cover instead. The recorded forest areas and the list of places are not part of these files."
)
FARMLAND_SELECTION = (
    " Hotspots mostly on mapped cropland (at least 65% of the pixel) are counted as outside_tree_cover too, "
    "unless there is tree cover in the pixel or heat in tree cover close by."
)
MASK_VERSION = "natural-earth-5.1.2-india-pov"
MASK_SHA256 = "3e67a5a6ddeff3247ca8400cd2514fd4a5ac6e5432823b25d610a7028597d45f"
ADMIN_ASSIGNMENT = (
    "State and district labels use the point from the hotspot's first linked observation. "
    "Fields can be empty in disputed inter-state areas, outside the mapped polygons, or where "
    "there is no current Local Government Directory district. Where the former district is mapped, "
    "hotspots in districts created after the boundary release are reported under their former district."
)
ADMIN_SOURCES = [
    {
        "id": "survey_of_india", "dataset": "Survey of India", "terms": "Restricted sharing",
        "url": "https://www.surveyofindia.gov.in/",
        "terms_url": "https://onlinemaps.surveyofindia.gov.in/addtocart.aspx",
        "credit": "Boundary data by the Survey of India.",
        "use": "Used on the server to assign state and district, calculate approximate map viewports and draw the boundary pictures on the Fire Map. No boundary shapes are published.",
    },
    {
        "id": "lgd", "dataset": "Local Government Directory", "terms": "LGD Copyright Policy",
        "url": "https://lgdirectory.gov.in/",
        "terms_url": "https://lgdirectory.gov.in/copyRightPolicy.do",
        "credit": "Local Government Directory, Ministry of Panchayati Raj, Government of India.",
        "use": "State and district names and LGD codes in point records, area and season summaries, detection recurrence, and place search.",
    },
]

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
        "license_url": "https://registry.opendata.aws/noaa-jpss/#license",
        "credit": ("NOAA/NESDIS JPSS VIIRS Enterprise Active Fire, via NOAA Open Data Dissemination (NODD). "
                   "Source: NOAA/NESDIS. Open FIMRA filters and processes these observations."),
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
        "status": "Demonstration",
        "disclaimer_url": "https://lsa-saf.eumetsat.int/en/data/data-access/",
        "consortium_url": "https://lsa-saf.eumetsat.int/en/about/about-us/",
        "acknowledgement": (
            "Data source: EUMETSAT LSA SAF, MSG-IODC Fire Radiative Power – Pixel (FRP-PIXEL, Demonstration). "
            "Open FIMRA grouped the satellite detections into events and computed the published statistics. "
            "Source data licensed by EUMETSAT under CC BY 4.0."
        ),
        "changes": (
            "Open FIMRA excluded persistent and ambiguous pixels and added the available power readings "
            "from each fire's linked pixels within each 15-minute scan."
        ),
        "use": "Feed freshness and supplementary detections for large fires",
    },
    {
        "id": "natural_earth", "dataset": "Natural Earth", "terms": "Public domain",
        "url": "https://www.naturalearthdata.com/about/terms-of-use/",
        "credit": "Made with Natural Earth.",
        "use": "Server-side country mask and separately distributed physical basemap",
    },
]

TERRAIN_SOURCE = {
    "id": "glo90", "dataset": "Copernicus DEM GLO-90",
    "terms": "Copernicus DEM GLO-30/GLO-90 licence",
    "url": "https://dataspace.copernicus.eu/explore-data/data-collections/copernicus-contributing-missions/collections-description/COP-DEM",
    "license_url": ("https://dataspace.copernicus.eu/sites/default/files/media/files/2025-06/"
                    "copernicus_contributing_mission_data_access_v2_cop_dem_licenses.pdf#page=19"),
    "credit": ("Derived terrain produced using Copernicus WorldDEM™-90 © DLR e.V. 2010-2014 and "
               "© Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union "
               "and ESA; all rights reserved. The organisations in charge of the Copernicus programme by law "
               "or by delegation do not incur any liability for any use of the Copernicus WorldDEM™-90."),
    "use": "Elevation, slope and aspect sampled at satellite footprints",
}

GHSL_SOURCE = {
    "id": "ghsl", "dataset": "Global Human Settlement Layer (GHSL)",
    "terms": LICENSE, "license_url": CC_BY,
    "url": "https://human-settlement.emergency.copernicus.eu/ghs_buS2023.php",
    "citation_url": "https://doi.org/10.2905/9F06F36F-4B11-47EC-ABB0-4F8B7B1D72EA",
    "methodology_url": "https://doi.org/10.1080/17538947.2024.2390454",
    "credit": (
        "© European Union. GHS-BUILT-S R2023A by Martino Pesaresi and Panagiotis Politis (2023), "
        "European Commission, Joint Research Centre (JRC). CC BY 4.0. "
        "Open FIMRA clipped, regridded and thresholded the built-up surface to derive distance bands."
        " The GHSL methods and validation are described by Pesaresi et al. (2024), International Journal of Digital Earth."
    ),
    "use": "Distance bands from VIIRS footprints to mapped built-up cells.",
}

GIBS_SOURCE = {
    "id": "nasa_gibs", "dataset": "NASA Global Imagery Browse Services (GIBS)",
    "terms": "Open with acknowledgement",
    "url": "https://wvs.earthdata.nasa.gov/",
    "citation_url": "https://nasa-gibs.github.io/gibs-api-docs/#data-use-guidance-and-acknowledgements",
    "credit": ("We acknowledge the use of imagery provided by services from NASA's Global Imagery Browse "
               "Services (GIBS), part of NASA's Earth Science Data and Information System (ESDIS)."),
    "use": "Direct links to NASA Worldview Snapshots in qualifying fire dossiers.",
}

SENTINEL_CROP_SOURCE = {
    "id": "sentinel_2_crops", "dataset": "Copernicus Sentinel-2 L2A",
    "terms": "Free and open with attribution",
    "url": "https://registry.opendata.aws/sentinel-2-l2a-cogs/",
    "license_url": "https://ewds.climate.copernicus.eu/licences/ec-sentinel",
    "credit": "Copernicus Sentinel-2 imagery. The acquisition year appears beside each image.",
    "use": "Pictures of the area before, during and after large fires.",
}

CLOUD_MASK_SOURCE = {
    "id": "noaa_cloud_mask", "dataset": "NOAA VIIRS Enterprise Cloud Mask",
    "terms": "Public domain",
    "url": "https://registry.opendata.aws/noaa-jpss/",
    "license_url": "https://registry.opendata.aws/noaa-jpss/#license",
    "credit": "NOAA/NESDIS VIIRS Enterprise Cloud Mask (JRR-CloudMask), via NOAA NODD. "
              "Open FIMRA derives point-level sky classifications from this product.",
    "use": "Sky classifications at tracked fire locations.",
}

GFS_SOURCE = {
    "id": "noaa_gfs", "dataset": "NOAA GFS", "terms": "Public domain",
    "url": "https://registry.opendata.aws/noaa-gfs-bdp-pds/",
    "credit": "NOAA/NCEP Global Forecast System via NOAA Open Data Dissemination (NODD). Processed by Open FIMRA.",
    "use": "Modelled weather near fire detections.",
}
ERA5_LAND_SOURCE = {
    "id": "era5_land", "dataset": "ERA5-Land reanalysis", "terms": LICENSE,
    "url": "https://doi.org/10.24381/cds.e2161bac", "license_url": CC_BY,
    "use": "Modelled weather near fire detections.",
}


def era5_land_credit(year):
    return (f"Contains modified Copernicus Climate Change Service information {year}. "
            "Neither the European Commission nor ECMWF is responsible for any use that may be made of "
            "the Copernicus information or data it contains.")


def sentinel_credit(years):
    if not years:
        return "No Copernicus Sentinel-3 observations in this snapshot."
    first, last = min(years), max(years)
    period = str(first) if first == last else f"{first}–{last}"
    return f"Contains modified Copernicus Sentinel data {period}."


def meteosat_attribution(item, year):
    return dict(item, credit=f"Contains modified EUMETSAT Meteosat-9 MSG-IODC FRP-PIXEL data {year}.")


def event_credits(sources, sentinel_years, publication_year):
    credits = [
        meteosat_attribution(item, publication_year) if item["id"] == "lsasaf" else {
            "dataset": item["dataset"],
            "credit": sentinel_credit(sentinel_years) if item["id"] == "cdse" else item["credit"],
        }
        for item in [*UPSTREAM, *ADMIN_SOURCES, TERRAIN_SOURCE, CLOUD_MASK_SOURCE] if item["id"] in sources
    ]
    if GHSL_SOURCE["id"] in sources:
        credits.append(GHSL_SOURCE)
    if GFS_SOURCE["id"] in sources:
        credits.append(GFS_SOURCE)
    if ERA5_LAND_SOURCE["id"] in sources:
        credits.append(dict(ERA5_LAND_SOURCE, credit=era5_land_credit(publication_year)))
    return credits


def selection(farmland=False):
    return SELECTION + FARMLAND_SELECTION if farmland else SELECTION


def download_readme(sentinel_years, admin_version=None, farmland=False):
    lines = [
        CREDIT, "", NOTICE, "", selection(farmland), "",
        f"Open FIMRA's own derived data are licensed under {LICENSE} ({CC_BY}).",
        f"Credit {CREDIT}, give the snapshot date or version, link to {RIGHTS_URL} and indicate any changes.",
        "Keep the credits for any upstream data you reuse. Their terms still apply.", "",
        "Fire Map source credits (where used in these downloads)",
    ]
    for item in UPSTREAM:
        if item["id"] == "lsasaf":
            continue
        if item["id"] == "cdse":
            if not sentinel_years:
                continue
            years = ", ".join(str(year) for year in sorted(sentinel_years))
            credit = f"Contains modified Copernicus Sentinel data {years}."
        else:
            credit = item["credit"]
        lines.append(f"- {credit} {item.get('citation_url', item['url'])}")
    if admin_version:
        lines.extend(f"- {item['credit']} {item['use']} {item['url']}" for item in ADMIN_SOURCES)
        lines.extend(("", f"Administrative reference version {admin_version}.", ADMIN_ASSIGNMENT))
    lines.extend(("", f"Full credits and source terms at {RIGHTS_URL}"))
    return "\n".join(lines) + "\n"


def rights(sentinel_years, admin_version=None, *, event_sources=None, publication_year=None, recurrence=False,
           outlook_source=None, briefs=False, priority=False, outside=None, farmland=False, parks=False, seen_before=False):
    observations = [item["id"] for item in UPSTREAM if item["id"] not in {"worldcover", "natural_earth"}]
    classified = [source for source in observations if source != "lsasaf"] + ["worldcover", "natural_earth"]
    point_sources = classified + ([item["id"] for item in ADMIN_SOURCES] if admin_version else [])
    upstream = []
    for item in UPSTREAM:
        if item["id"] == "cdse":
            item = dict(item, credit=sentinel_credit(sentinel_years))
        elif item["id"] == "lsasaf":
            item = meteosat_attribution(item, publication_year or datetime.now(UTC).year)
        upstream.append(item)
    upstream.extend(item for item in ADMIN_SOURCES if admin_version or parks or item["id"] in (event_sources or ()))
    upstream.extend(item for item in (TERRAIN_SOURCE, GIBS_SOURCE, CLOUD_MASK_SOURCE, GHSL_SOURCE, GFS_SOURCE,
                                      SENTINEL_CROP_SOURCE) if item["id"] in (event_sources or ()))
    if ERA5_LAND_SOURCE["id"] in (event_sources or ()):
        upstream.append(dict(ERA5_LAND_SOURCE, credit=era5_land_credit(publication_year or datetime.now(UTC).year)))
    register = {
        "notice": NOTICE, "tree_cover_label": TREE_COVER_LABEL, "selection": selection(farmland),
        "derived_data": {"license": LICENSE, "url": CC_BY, "credit": CREDIT},
        "upstream": upstream,
        "administrative_assignment": {"source_version": admin_version, "note": ADMIN_ASSIGNMENT} if admin_version else None,
        "datasets": {
            "hotspot_points": point_sources,
            "h3_counts": classified,
            "point_changes": point_sources,
            "source_freshness": observations,
            "area_summaries": point_sources,
            "season_summaries": point_sources,
            "place_search": ["lgd"] if admin_version else [],
        },
    }
    if parks:
        upstream.append({
            "id": "openstreetmap", "dataset": "Park boundaries", "url": "https://www.openstreetmap.org/",
            "credit": "© OpenStreetMap contributors", "terms": "Open Database License (ODbL) 1.0",
            "license_url": "https://opendatacommons.org/licenses/odbl/1-0/",
            "terms_url": "https://www.openstreetmap.org/copyright",
            "use": "Boundaries used to count hotspots and draw the simplified counted area",
        })
        register["datasets"]["parks"] = classified + [item["id"] for item in ADMIN_SOURCES] + ["openstreetmap"]
    if seen_before:
        register["datasets"]["seen_before"] = point_sources
    if event_sources is not None:
        register["datasets"]["fire_events"] = [item["id"] for item in upstream if item["id"] in event_sources]
    if recurrence:
        archive = ["firms", "noaa_nodd", "worldcover", "natural_earth"]
        register["datasets"]["recurrence_grid"] = archive
        register["datasets"]["recurrence_districts"] = archive + (
            [item["id"] for item in ADMIN_SOURCES] if admin_version else []
        )
        if priority:
            register["datasets"]["repeated_detections"] = register["datasets"]["recurrence_districts"]
    if briefs:
        register["datasets"]["briefs"] = sorted(set(point_sources) | set(event_sources or ()))
    if outlook_source:
        upstream.append(outlook_source)
        sources = [outlook_source["id"], "natural_earth"]
        register["datasets"]["fire_weather_outlook_grid"] = sources
        if admin_version:
            register["datasets"]["fire_weather_outlook_regions"] = sources + [item["id"] for item in ADMIN_SOURCES]
    for dataset, item in (outside or {}).items():
        if item["id"] not in {known["id"] for known in upstream}:
            upstream.append(item)
        register["datasets"][dataset] = [item["id"]]
    return register
