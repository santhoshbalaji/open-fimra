# Database migrations

Plain SQL migrations for PostgreSQL with PostGIS, run with [goose](https://github.com/pressly/goose). Each file has an `Up` and a `Down` section, and every migration must roll back cleanly.

| Migration | Creates |
|---|---|
| `00001_extensions` | PostGIS and `ltree` |
| `00002_workspaces_and_hierarchy` | Workspaces, hierarchies, hierarchy levels and units with `ltree` paths and validity dates |
| `00003_layers` | Layers, layer versions (one published at a time) and layer features |
| `00004_detections` | Detections partitioned by UTC month, `ensure_detection_partition()`, and per-workspace detection matches |
| `00005_job_queue` | River's job queue tables, exported from River's own migrations |
| `00006_audit_log` | The append-only audit log |
| `00007_users_and_roles` | User records, roles and grants at current unit paths |
| `00008_ingest_runs` | Feed run history and matched paths grouped by hierarchy |
| `00009_layer_import` | Import jobs, draft units and review problems |
| `00010_alerts` | Alerts, the workspace setting for near-edge review, and routing of existing matches |
| `00011_backfill_runs_and_links` | Run kinds (poll, backfill, import), fetch and observation times on runs, the run that stored each detection, and links between records of the same observation |
| `00012_feed_health_alerts` | Feed-health alerts, at most one open per workspace feed |
| `00014_workflow` | Workflow templates, alert instances, append-only step history and response times |
| `00015_layer_publishing` | Shared detection matching, saved alert routing and layer versions, and replay progress |
| `00016_exports` | File exports and their frozen rows, which only the request transaction can add |
| `00017_notifications` | Notification rules, a replay-safe inbox and the email delivery outbox |
| `00018_first_run_setup` | The one-time install claim, wizard progress, encrypted workspace secrets and pending invitations |
| `00019_indexed_forest_matching` | Forest matching through the spatial index, with the same geodesic results |
| `00020_personal_access_keys` | Hashed personal access keys for the GIS link, with expiry, last use and revocation |
| `00021_incidents` | Incidents and their members, grouping of new alerts in the alert transaction, workflows and step history shared by alerts and incidents, and one new-alert notification per incident and recipient |
| `00022_forms` | Forms, frozen published versions, assignments to workflow steps, write-once attachments, append-only submissions and approvals, the `form_views` schema for flat views, and the forms an alert needs at each step |
| `00023_form_conversions` | XLSForm import and export jobs, with the draft form, workbook and review report each one produces |
| `00024_manual_fire_reports` | The workspace of a detection recorded by hand with the manual fire report, so re-matching keeps it to that workspace |
| `00025_form_templates` | Form levels (national, state and division), the unit that owns a division form, each version's template rules and locks, and the checks on which versions may extend which |
| `00026_submission_exports` | Exports of field reports, whose frozen rows each name a submission of their alert |
| `00027_situation_reports` | Situation report jobs, holding the report the API worked out and the PDF the geo worker draws from it, and response times to every workflow milestone |
| `00028_field_devices` | Field phones with their push address, push as a notification channel with one message per phone, and the wipe flag the API checks on every call |
| `00029_situation_report_snapshots` | Saves report views as drafts so the PDF uses the same data as the screen |
| `00050_fire_map_admin` | Cached state and district assignments and backfill progress for versioned Fire Map publication |
| `00051_fire_map_tracking_config` | Append-only parameter versions for the Fire Map calibration harness |
| `00070_agency_public_feed` | Agency pull-feed checkpoints, external public events and incident link decisions |
| `00092_units_from_list` | The state's district list, the districts each unit covers, the district of each Fire Map hotspot, the switch that turns the Fire Map off, and matching by district until the state boundary is published |
| `00093_case_leads_and_work` | The person who leads each case, who accepts new cases first, whether maps show outside pictures, and the work lists and large fires the map panel counts |

## Commands

```bash
make db-up        # start only the development database
make db-migrate   # apply all migrations
make db-status    # list applied migrations
make db-rollback  # roll back the most recent migration
make db-test      # apply, roll back, reapply, then run db/tests/*.sql
```

Schema tests live in [`db/tests`](../tests). Each file runs in one transaction that is rolled back, and uses only made-up names and shapes.

## Rules

- Never edit a migration that has been merged. Add a new one.
- Detections need a partition for their month before they are inserted. Ingestion calls `ensure_detection_partition()` for each month in a batch.
- When River is upgraded, add a migration with the SQL for the new River versions only, exported with `river migrate-get`.
