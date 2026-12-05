# Connectors

This folder holds connector specifications and synthetic test fixtures. Never commit real observations.

## NASA FIRMS

The [Go connector](../../services/api/internal/firms/) uses the [area API](https://firms.modaps.eosdis.nasa.gov/api/area/) for `VIIRS_NOAA20_NRT`, `VIIRS_NOAA21_NRT` and `MODIS_NRT` for Aqua. Suomi NPP and Terra are retired as live sources. Their historical records remain available for ingest and linking. Set `FIMRA_FIRMS_POLL_PRODUCTS` to override the live products and `FIMRA_FIRMS_POLL_INTERVAL` to change the five-minute cadence (minimum one minute). Live polls share identical requests for the same key, product, bounds and day range. [NASA FIRMS transition notices](https://firms.modaps.eosdis.nasa.gov/content/notifications/firms/news.html)

Backfill defaults to `VIIRS_NOAA20_SP,VIIRS_NOAA21_SP,MODIS_SP` for continuity with the live satellites and to include historical Terra observations alongside Aqua in `MODIS_SP`. Add `VIIRS_SNPP_SP` when you also need historical Suomi NPP data. Override the list with `FIMRA_FIRMS_BACKFILL_PRODUCTS` or select products on the command line. Backfill uses the date form of the area API and requests at most five days per call. Save an installation key or set `FIMRA_FIRMS_MAP_KEY` as a fallback. Requests include the key in the URL and the connector redacts it in reported errors.

[The fixtures](firms/fixtures/) use the FIRMS column layout with made-up observations in Demo State. The VIIRS replay file spans two months. The MODIS file covers numeric confidence and a time without leading zeroes. Tests serve these files from memory.

`viirs_noaa20_sp.csv` and `modis_sp.csv` stand in for standard-processing files in `make backfill-demo`. The historical `viirs_snpp_sp.csv` fixture remains available for tests. Standard-processing fixtures add the `type` column and have made-up `version` values. Records fall between January 1 and February 15, 2000, across several 5-day chunks and a month boundary. Some records in `viirs_snpp_sp.csv` and `modis_sp.csv` are within a metre of their counterparts in `viirs.csv` and `modis.csv` to test linking.

The demo file stores offsets as acquisition times relative to midnight UTC on January 8, 2000. For instance, January 7 at 22:00 means two hours before the anchor. `make demo-detections` moves the anchor to the start of the current UTC hour. A rerun within that hour reuses the keys. Imports in later hours create fresh demo observations.

See the [core API guide](../../services/api/README.md) for ingest commands.

## NOAA VIIRS I-band Enterprise Fire

The [Go connector](../../services/api/internal/nodd/) uses anonymous S3 ListObjectsV2 and ranged GETs against NOAA's NODD buckets `noaa-nesdis-n20-pds` and `noaa-nesdis-n21-pds` in `us-east-1`. Both publish `VIIRS_EFIRE_VIIRSI_EDR/YYYY/MM/DD/EFIRE-VIIRSI_v<version>_<n20|n21>_s<start>_e<end>_c<created>.nc`. Times in the key are UTC with tenths of a second. See [NOAA JPSS data access](https://www.star.nesdis.noaa.gov/jpss/DataAccess.php), the [AWS JPSS registry](https://registry.opendata.aws/noaa-jpss/) and the [NOAA Enterprise Active Fire user manual](https://www-cdn.eumetsat.int/files/2023-11/EFIRE_EUM_v2.0.docx_.pdf).

The operational files are NetCDF4/HDF5. The connector uses the MIT-licensed [go-native-netcdf](https://github.com/batchatco/go-native-netcdf) reader, verified on NOAA-20 and NOAA-21 granules with and without fires. Range requests read the `geospatial_bounds` attribute and the sparse `FP_*` fire-pixel columns on the `nfire` dimension. Observation time comes from the granule start. The [fixtures](noaa-nodd/fixtures/) contain only synthetic Demo State points or an empty fire-pixel dimension.

`FP_FireMask` supplies the VIIRS confidence class (7 low, 8 nominal, 9 high). Other values leave confidence unknown. `FP_Confidence` stays in raw as source evidence even when it contains a valid percentage. The Enterprise Fire field table defines `FP_PixelArea` in km². The EFIRE ATBD identifies the 375 m algorithm as a hybrid of I and M bands, and the I-band ATBD specifies the co-located 750 m M13 area for fire radiative power retrieval. NOAA-20 granule values are consistent with that M-band area, so the connector retains `FP_PixelArea` in raw as the FRP reference area. [Enterprise Fire user manual, Table 1-5](https://www-cdn.eumetsat.int/files/2023-11/EFIRE_EUM_v2.0.docx_.pdf) · [EFIRE ATBD, section 3.1](https://www.star.nesdis.noaa.gov/jpss/documents/ATBD/ATBD_EFIRE_v1.3.pdf) · [VIIRS I-band fire ATBD, section 2.3.2.10 and Table 2-2](https://www.star.nesdis.noaa.gov/atmospheric-composition-training/documents/VIIRS_AF_Iband_ATBD.pdf)

Scan and track approximate the 375 m detection footprint from `FP_Sample`, the zero-based swath column (0–6399). Each half-swath has 1,184 three-sample, 736 two-sample and 1,280 single-sample columns moving away from nadir. The connector converts each column centre to an angle using the cumulative native sample count and projects the along-scan and along-track angular widths onto a spherical Earth at the nominal orbit height. Missing or out-of-range samples in existing records leave these dimensions unknown. [VIIRS I-band fire ATBD, section 1.1.1](https://www.star.nesdis.noaa.gov/atmospheric-composition-training/documents/VIIRS_AF_Iband_ATBD.pdf) · [Schroeder et al., Figure 1](https://directreadout.sci.gsfc.nasa.gov/publications_documents/Schroeder_et_al_2014b_RSE.pdf) · [Ground projection equations, section 3.1](https://gmd.copernicus.org/articles/19/10123/2026/#section3)

### India bucket latency sample

On 27 November 2026 UTC, listed both buckets for 25–27 November and screened 2,071 available granules with starts in 06:00–11:00 and 18:00–23:00 UTC. The latter window on the 27th had yet to occur. Intersected each granule's `geospatial_bounds` with the [Natural Earth 1:50m India polygon](https://www.naturalearthdata.com/downloads/50m-cultural-vectors/50m-admin-0-countries/), then downloaded the 132 matching NetCDF4 files to confirm their bounds and group them by `start_orbit_number`. Empty granules were included. The difference between S3 `LastModified` and the acquisition start in the object name, to whole seconds, gives the following minutes.

| Satellite | Granules | Passes | Minimum | Median | P95 | Max |
|---|---:|---:|---:|---:|---:|---:|
| NOAA-20 | 66 | 13 | 20.3 | 28.5 | 47.4 | 48.6 |
| NOAA-21 | 66 | 10 | 20.4 | 28.7 | 46.3 | 49.0 |

Taking the median within each pass first, the median and P95 across passes were 25.7 and 46.6 minutes for NOAA-20, and 27.1 and 45.4 for NOAA-21. This sample measures the current object's bucket timestamp and can include replacement uploads. It covers selected orbit windows and excludes Open FIMRA polling and processing time. Comparing the same pixels against FIRMS would require a separate paired first-seen sample.

Data source: NOAA/NESDIS JPSS VIIRS Enterprise Active Fire, distributed through NOAA Open Data Dissemination. NODD data are open for public use. Credit NOAA and identify any modified records as derived data. See the [NODD usage terms](https://registry.opendata.aws/noaa-jpss/#license).

The event worker uses these sparse receipts to find corresponding NOAA-20 and NOAA-21 VIIRS Enterprise Cloud Mask objects (`VIIRS-JRR-CloudMask`). The Active Fire product gives exact coordinates for sparse fire pixels and a separate two-dimensional class mask. It lacks a full latitude and longitude grid for placing that class mask at points without detections. Enterprise Cloud Mask supplies a co-registered 750 m geolocation grid. Both NOAA products have the same open-use and redistribution terms through NODD. Credit NOAA/NESDIS, identify Open FIMRA's derived classifications and avoid implying NOAA endorsement. [Active Fire user manual, tables 1-5 and 1-6](https://www-cdn.eumetsat.int/files/2023-11/EFIRE_EUM_v2.0.docx_.pdf) · [Enterprise Cloud Mask product layout](https://www.star.nesdis.noaa.gov/pub/smcd/assistt/yxhe/snowmask/compare2_2/) · [NODD usage terms](https://registry.opendata.aws/noaa-jpss/#license).

## Copernicus Sentinel-3 SLSTR

The [Go connector](../../services/api/internal/cdse/) searches the public CDSE OData catalogue for `SL_2_FRP___` near-real-time (`_NR_`) granules from Sentinel-3A and Sentinel-3B. It searches the union of workspace bounding boxes, checks returned swath footprints against actual workspace boundaries in PostGIS, and downloads `FRP_MWIR1km_standard.csv` directly from the CDSE S3 bucket. [Catalogue documentation](https://documentation.dataspace.copernicus.eu/APIs/OData.html) · [S3 access](https://documentation.dataspace.copernicus.eu/APIs/S3.html).

Standard MWIR uses the operational thermal grid at a nominal 1 km resolution and covers day and night. Its F1 channel also covers hot pixels that saturate S7. The CSV supplies per-pixel UTC time, scan and track dimensions, FRP in megawatts, and summary confidence. The connector preserves the confidence class, used channel, view geometry and other CSV columns as source evidence. EUMETSAT recommends the alternative MWIR for expert analysis of small fires in relatively cloud-free, homogeneous scenes. The SWIR-only feed needs separate quality screening and reconciliation with MWIR, including the South Atlantic Anomaly flags. This connector uses the standard MWIR summary, which can include cloud-edge false alarms and does not carry the full NetCDF confidence flags. [EUMETSAT product notice, pp. 5–6, 12–13](https://user.eumetsat.int/s3/ope-eup-strapi-media/Sentinel_3_Product_Notice_SLSTR_Level_2_Near_Real_Time_Fire_Radiative_Power_PB_3_24_cfb5a27ab2.pdf).

The archived sample of 200 India-intersecting granules had a median publication delay of about 105 minutes and a p95 of about 119 minutes after sensing end, estimated as sensing start plus the nominal three-minute granule duration. Those figures measure CDSE publication, before local polling and matching. In the sample the passes over India fell around 03:00–06:00 and 14:00–17:00 UTC, adding morning and night coverage to the platform.

Contains modified Copernicus Sentinel data [year of observation]. Use the UTC year of the pixel for derived outputs. [Copernicus attribution guidance](https://documentation.dataspace.copernicus.eu/notebook-samples/sentinelhub/data_integration/ship_detection_and_ais_identification.html#attribution-licensing).

See the [API guide](../../services/api/README.md#copernicus-sentinel-3-ingestion) for deployment and polling settings. Run `make cdse-test-integration` on a migrated database to exercise the fake catalogue and object store, catch-up, replay, incident grouping and feed health.

## Meteosat-9 SEVIRI fire pixels

The [Go connector](../../services/api/internal/lsasaf/) lists the authenticated LSA SAF UTC day directories and reads the gzip-compressed HDF5 **MSG-IODC FRP-PIXEL ListProduct**. The IODC service operates at 45.5°E and provides a nominal 15-minute scan cadence. The MIT-licensed [scigolib/hdf5 reader](https://github.com/scigolib/hdf5) reads the data without a native HDF5 runtime.

The scan slot is checked against `IMAGE_ACQUISITION_TIME`. The native ID is the UTC slot plus `ABS_LINE` and `ABS_PIXEL`. The file's grid navigation yields four projected pixel corners. The supplied latitude and longitude check that navigation. Dataset scaling and missing-value attributes apply to FRP (MW), effective pixel area (km²), brightness (K) and the fire confidence fraction. The stored raw record retains packed values, the provider's scan quality flag, file name and processing metadata. This connector uses ListProduct detections and its overall scan quality flag. Full-disk cloud and per-pixel quality masks are in the separate QualityProduct. A missing or invalid scan is a gap. A valid empty scan counts toward the sequence but adds no fire observation.

Credit **EUMETSAT LSA SAF**, MSG-IODC FRP-PIXEL (**Demonstration**), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Open FIMRA derives search footprints from the product grid. See the [product catalogue](https://lsa-saf.eumetsat.int/en/data/products/fire-products/) and [Wooster et al. (2015), doi:10.5194/acp-15-13217-2015](https://doi.org/10.5194/acp-15-13217-2015).

The separate QualityProduct describes the Meteosat scan on its own 3 km nominal grid. It can support evidence for that instrument's own scans. The current event pass status uses VIIRS observation times. EUMETSAT permits reuse and redistribution with attribution under CC BY 4.0. Credit the provider and identify derived work. [LSA SAF usage policy](https://lsa-saf.eumetsat.int/en/data/data-access/).

Run `make lsasaf-test-integration` on a migrated worktree database to test the authenticated listing, late slots, valid empty scans, multi-beat footprints and promotion using [synthetic HDF5 fixtures](../../services/api/internal/lsasaf/testdata/). No account is needed for the test.
