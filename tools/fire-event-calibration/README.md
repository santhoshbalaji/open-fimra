# Fire Map event calibration

The reference harness exports installation satellite observations to local Parquet and replays candidate grouping rules. Use its reports to select cases for human adjudication before choosing a tracking policy.

## Public data host

1. Apply migration 00051 through the usual public stack release. On an already running data-only stack, the database owner can run the migration service from the new checkout.

   ```sh
   docker compose -p open-fimra-public --env-file .env.public \
     -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
     run --rm --build --no-deps public-migrate
   ```

2. Give a dedicated calibration login connectivity to the public database on a private route, with the grants below. Keep its URL in the operator environment. The exporter uses read-only repeatable-read transactions, including when pointed at a replica or restored copy. Load the active tree-cover threshold before exporting. Set `FIMRA_ADMIN_SOURCE_VERSION` to the same ready version the publisher uses. Omitting it gives null admin codes. The `reference-v1` parameter baseline is inserted by the migration. Insert a new registry row and change `FIMRA_FIRE_TRACKING_VERSION` to pin a different baseline.

   ```sql
   GRANT CONNECT ON DATABASE fimra_public TO fimra_calibration;
   GRANT USAGE ON SCHEMA public TO fimra_calibration;
   GRANT SELECT ON detections, detection_links, detection_enrichment, lsasaf_footprints,
       fire_map_thresholds, fire_map_threshold_setting, fixed_heat_sites, fire_map_publish_days,
       fire_map_admin_versions, fire_map_admin_days, fire_map_admin_assignments, fire_tracking_parameters
       TO fimra_calibration;
   ALTER ROLE fimra_calibration IN DATABASE fimra_public SET default_transaction_read_only = on;
   ```

3. Keep the scratch directory private and outside Git and the publication root. On a Mac with the project environment installed, source `~/.config/open-fimra/project-env` before running Make. Create the environment once with Python 3.13. Export `EVENT_DATABASE_URL` from the approved connection settings in step 2 and export the ready admin version if configured. Run from the repository root.

   ```sh
   umask 077
   export EVENT_ROOT="$HOME/fimra-event-calibration"
   mkdir -p "$EVENT_ROOT"
   python3.13 -m venv "$EVENT_ROOT/venv"
   "$EVENT_ROOT/venv/bin/python" -m pip install -r tools/fire-event-calibration/requirements.txt
   ```

   Run the full UTC and provider-delivery replay through the last complete UTC day. Save the value of `EVENT_TO` with the run so you can reuse it on resume.

   ```sh
   export FIMRA_FIRE_TRACKING_VERSION=reference-v1
   export EVENT_TO="$(date -u +%F)"
   make FIMRA_SHARED=0 event-calibration-export \
     EVENT_PYTHON="$EVENT_ROOT/venv/bin/python" \
     EVENT_FROM=2012-01-01 EVENT_TO="$EVENT_TO" EVENT_FEATURES="$EVENT_ROOT/features" \
   && make FIMRA_SHARED=0 event-calibration-replay \
     EVENT_PYTHON="$EVENT_ROOT/venv/bin/python" \
     EVENT_FEATURES="$EVENT_ROOT/features" EVENT_RESULTS="$EVENT_ROOT/results" \
     EVENT_ARRIVAL=1 EVENT_DELAY_EVERY=20 EVENT_REPLACE_EVERY=50
   ```

   On the default public Compose setup, the origin has no host database port. In that case, use `public-db:5432` in the dedicated login's `EVENT_DATABASE_URL` and run the export in a short-lived runner on the existing private network. Then run the replay Make target above on the host.

   ```sh
   FIMRA_DATABASE_URL="$EVENT_DATABASE_URL" docker run --rm \
     --network open-fimra-public-ingest --memory 3g --cpus 1 \
     -e FIMRA_DATABASE_URL -e FIMRA_FIRE_TRACKING_VERSION -e FIMRA_ADMIN_SOURCE_VERSION -e EVENT_TO \
     -v "$PWD:/source:ro" -v "$EVENT_ROOT:/archive" -w /source \
     python:3.13-bookworm sh -ec '
       python -m pip install -r tools/fire-event-calibration/requirements.txt
       exec python tools/fire-event-calibration/cli.py export \
         --from 2012-01-01 --to "$EVENT_TO" --output /archive/features
     '
   ```

## Inputs and restart

- Dates are UTC and the end date is exclusive. The anchor time assigns each observation group to one day, including when its representative crosses midnight. Each day uses a fresh read-only snapshot and keyset pages on `(observed_at, id)`. The export follows linked aliases by their indexed observation keys across partition boundaries. The representative favors a ready footprint, current enrichment and then FIRMS standard processing. Unready, low-confidence, outside-tree-cover and confirmed fixed-heat evidence remain in the export.
- The database clock supplies the ingestion and link cutoff. `EVENT_WATERMARK` accepts an explicit ISO timestamp with offset. The opening snapshot also records the highest visible observation ID and the in-flight transactions. Each completed day records the publication and admin revisions it read. Mutable enrichments and admin assignments reflect that day's snapshot. A restored snapshot can freeze all of those inputs for a comparative run.
- Completed UTC days are promoted atomically. To resume an interrupted export, repeat the same command with its original date range, settings and path. The partial day is regenerated. Use a new features path for another date span, updated source data or changed pinned settings. `manifest.json` records the parameter and source hashes, day hashes, row counts and the Parquet checksums. The logical feature hash is independent of keyset page size. Files are partitioned by UTC day and two-degree tiles.
- The export contains observation and representative hashes, WGS84 footprint WKB and its provenance, source and product, satellite, confidence, FRP, tree-cover share, confirmed fixed-heat status and LGD codes. Provider delivery time comes from native publication or object-modification time where recorded and falls back to ingestion time. Pass keys use satellite and native granule information where available. The fallback uses satellite and a 15-minute UTC slot. The report counts inferred keys because the time slots and granules are provisional pass proxies.

## Replay and interpretation

Replay always includes the pinned parameter set. To add candidates, place JSON files in an external directory and set `EVENT_CONFIG_DIR` to that path. Each file needs a unique `version` and the full `parameters` object. Start with `configuration.parameters` from the feature manifest and edit the version and parameter values. The harness calculates the hashes and runs each candidate sequentially. Each parameter set yields one JSON report.

- The reference uses an India-centered metre projection, footprint distances and a spatial index. It clusters VIIRS across tile edges within each pass. It can attach a low-confidence pixel to one seed group. It records cases where a weak connector touches multiple groups or a narrow edge joins two dense cores. A later cluster can extend a single plausible recent event under its configured time and spread limits. Multiple candidates start a separate event for review. Coarse matches are evaluated after VIIRS linking and attach only to one event.
- Reports include event counts by tier and D2 page eligibility, confirmed and inferred stationary-heat shares, near-repeat and single-pass fragmentation proxies, bridge candidates, coarse ambiguity, and a deterministic stratified review sample keyed to the exported observations. Human adjudication is needed to estimate errors. Missing tree-cover shares count in the denominator for D2. The reference baseline requires at least half of the VIIRS observations at or above the active threshold.
- Arrival replay seals a pass when its usable representatives have arrived. Replacement scenarios stage an earlier unready version and replace it under the same observation key. Default injections delay selected rows by 12 hours and replacements by 24 hours. The experiment compares provisional IDs, splits and joins against UTC grouping. It models pass assembly and reorder sensitivity. The authoritative ID ledger and revision handling arrive in later slices.
- Export uses one database connection, 16 MiB PostgreSQL work memory and zero parallel database workers. Replay uses one compute worker, a 64 MiB SQLite page cache and disk-backed sorts and spatial state. The process defaults to a 2,048 MiB RSS budget and stops if it exceeds it. Set `EVENT_MEMORY_MIB`, `EVENT_PAGE_SIZE` or `EVENT_MAX_PASS_ROWS` for smaller runs. Dense passes have an edge budget. Run one job at a time on the 16 GB host. Replay rebuilds its scratch database when restarted. Finished reports are written atomically.
- On the shared-stack synthetic run with 50,000 observations, export took 19 seconds and dual-order replay took 59 seconds. Their process peaks were about 115 MiB and 130 MiB RSS. For roughly seven million archive observations, allow about 8–20 hours for export and one parameter set with the delivery comparison at an assumed 100–250 observations per second. Budget 1–2 GB process RSS, plus the database and operating system, and at least 15 GB free for features and scratch. Measure an archive subset before committing to the full run.

## Synthetic verification

In a worktree with `FIMRA_SHARED=1`, source the project environment and run the shared stack sequence.

```sh
. "$HOME/.config/open-fimra/project-env"
make shared-up
make worktree-db
make event-calibration-test EVENT_PYTHON="$EVENT_ROOT/venv/bin/python"
make worktree-db-drop
```
