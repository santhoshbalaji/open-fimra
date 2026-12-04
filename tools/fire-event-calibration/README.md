# Fire Map event calibration

The reference harness exports installation satellite observations to local Parquet and replays candidate grouping rules. Use its reports to select cases for human adjudication before choosing a tracking policy.

## Public data host

1. Apply migrations 00051 and 00056 through the usual public stack release. If the E1a migration is numbered 00055, apply it first or include it in the same release so Goose applies them in order. On an already running data-only stack, the database owner can run the migration service from the new checkout.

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
- The export contains observation and representative hashes, WGS84 footprint WKB and its provenance, source and product, satellite, confidence, FRP, tree-cover share, confirmed fixed-heat status and LGD codes. Provider delivery time comes from native publication or object-modification time where recorded and falls back to ingestion time. Pass keys use satellite and native granule information where available. The fallback uses satellite and a 15-minute UTC slot. For a future export that includes the orbit inventory, give the read-only login `SELECT` on `fire_passes` and add `--pass-inventory` to `cli.py export`. A unique fresh window covering the canonical observation supplies the inventory pass ID and end time. The run pins those windows in a private sidecar and records its hash. Ambiguous or absent inventory returns to the granule or UTC slot key. Historical inventory coverage depends on available historical elements.

## Replay and interpretation

Replay includes the pinned parameter set by default. To add candidates, set `EVENT_CONFIG_DIR` to a directory of JSON parameter sets. The CLI accepts `--candidates-only` to run just those configurations. Each file needs a unique `version` and the full `parameters` object. Start with `configuration.parameters` from the feature manifest and edit the version and parameter values. The harness calculates the hashes and runs each candidate sequentially. Each parameter set yields one JSON report.

- The reference uses an India-centered metre projection, footprint distances and a spatial index. It clusters VIIRS across tile edges within each pass. It can attach a low-confidence pixel to one seed group. It records cases where a weak connector touches multiple groups or a narrow edge joins two dense cores. A later cluster can extend a single plausible recent event under its configured time and spread limits. Multiple candidates start a separate event for review. Coarse matches are evaluated after VIIRS linking and attach only to one event.
- Reports include event counts by tier and D2 page eligibility, confirmed and inferred stationary-heat shares, near-repeat and single-pass fragmentation proxies, bridge candidates, coarse ambiguity, and a deterministic stratified review sample keyed to the exported observations. Human adjudication is needed to estimate errors. Missing tree-cover shares count in the denominator for D2. The reference baseline requires at least half of the VIIRS observations at or above the active threshold.
- Arrival replay seals a pass when its usable representatives have arrived. Replacement scenarios stage an earlier unready version and replace it under the same observation key. Default injections delay selected rows by 12 hours and replacements by 24 hours. The experiment compares provisional IDs, splits and joins against UTC grouping. It models pass assembly and reorder sensitivity. Use `--sealed` with `--arrival` for an additional order that waits through the pass grace and sorts ready passes in bounded batches. This produces its own ID, split and combination counts. Use `--arrival-clock acquisition` to simulate a delivery clock one hour after observation, preserving the delay between historical provider versions and applying the same injections. This lets backfilled exports exercise several sealed batches. Production IDs and live revision publication arrive in later slices.
- Export uses one database connection, 16 MiB PostgreSQL work memory and zero parallel database workers. Replay uses one compute worker, a 64 MiB SQLite page cache and disk-backed sorts and spatial state. The process defaults to a 2,048 MiB RSS budget and stops if it exceeds it. Set `EVENT_MEMORY_MIB`, `EVENT_PAGE_SIZE` or `EVENT_MAX_PASS_ROWS` for smaller runs. Dense passes have an edge budget. Run one job at a time on the 16 GB host. Replay rebuilds its scratch database when restarted. Finished reports are written atomically.
- On the shared-stack synthetic run with 50,000 observations, export took 19 seconds and dual-order replay took 59 seconds. Their process peaks were about 115 MiB and 130 MiB RSS. For roughly seven million archive observations, allow about 8–20 hours for export and one parameter set with the delivery comparison at an assumed 100–250 observations per second. Budget 1–2 GB process RSS, plus the database and operating system, and at least 15 GB free for features and scratch. Measure an archive subset before committing to the full run.

## Sweep and review

See [CALIBRATION.md](CALIBRATION.md) for the selected candidate, measurements and full-archive command. The CLI uses the exported manifest and writes reports and review artifacts outside Git.

```sh
archive="$HOME/fimra-event-calibration"
tool=tools/fire-event-calibration
features="$archive/features-2026-03"
sweep="$archive/sweep-2.0b"
python="$archive/venv/bin/python"

"$python" "$tool/sweep.py" generate --features "$features" --output "$sweep/grid"
cat > "$sweep/screen-shards.json" <<'JSON'
{"cores":[{"day":"2026-03-05","tile":[41,10]},{"day":"2026-03-16","tile":[39,7]},{"day":"2026-03-26","tile":[48,10]}]}
JSON
"$python" "$tool/cli.py" replay --features "$features" --config-dir "$sweep/grid" \
  --shards "$sweep/screen-shards.json" --output "$sweep/screen" \
  --arrival --sealed --delay-every 20 --replace-every 50
"$python" "$tool/sweep.py" compare --reports "$sweep/screen" --output "$sweep/screen-comparison.json"
```

The shard specification also accepts `days_halo` and `tiles_halo`, which default to zero. Tile numbers are the floor of longitude and latitude divided by two. Use disjoint cores for screening and holdout. Halos load full partitions and contribute to the reported sample. Use a complete month to remove these shard restrictions. The default grid varies one setting at a time, plus selected joint settings. Pass `--full-grid` to generate the factorial grid into a fresh directory.

Regional report keys are the UTC observation month and state LGD code, with `unknown` for missing codes. Event tiers and page eligibility are assigned to the first observation of an event. Bridge, fragmentation and coarse diagnostics use the triggering observation. Churn records renamed VIIRS within each bucket and counts split or combined groups touching it. A split or combined group can touch several buckets.

Use `--review-dir` to create a self-contained HTML kit with a JSON download form. Add `--review-land` with the Natural Earth land GeoJSON to include the physical land backdrop. Open `index.html` from disk. For independent reviews, use separate browser profiles and save separate JSON files. The sample hash in each file identifies its exact review kit. The land layer is public domain. [Natural Earth land](https://www.naturalearthdata.com/downloads/10m-physical-vectors/10m-land/)

Use `--identity-ledger` with one sealed candidate to retain IDs across corrected exports. The ledger file contains per-event observation identities and must stay private. It can be reused in place or passed to a new output directory with `--prior-ledger`. Keep the date range, shard definition and settings identical. ID reconciliation uses stable nominal and high-confidence VIIRS keys. If no such keys survive a correction, the new group receives a new ID. Run the optional ledger on bounded slices because it reads both snapshots into memory.

## Synthetic verification

In a worktree with `FIMRA_SHARED=1`, source the project environment and run the shared stack sequence.

```sh
. "$HOME/.config/open-fimra/project-env"
make shared-up
make worktree-db
make event-calibration-test EVENT_PYTHON="$EVENT_ROOT/venv/bin/python"
make worktree-db-drop
```
