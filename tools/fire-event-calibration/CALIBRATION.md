# Fire event calibration, slice 2.0b

`calibration-v1` keeps the VIIRS grouping settings from `reference-v1` and reduces the coarse footprint match margin from 400 m to 200 m. Migration 00055 registers it for offline validation. The settings preserve the UTC VIIRS groups, tiers and eligibility. The sealed replay and correction ledger evaluate the separate question of event identity.

## Search and holdout

| Setting | Values screened |
|---|---|
| Within-pass footprint gap | 0, 75, 150, 250 m |
| Within-pass acquisition tolerance | 1, 2, 4 min |
| Spread allowance | 0.1, 0.3, 0.6 km/h |
| Link distance cap | 1.5, 3, 5 km |
| Link time gap | 12, 24, 48 h |
| Coarse footprint match margin | 200, 400, 800 m |

The first screen replayed the baseline and 17 candidates across three March day-and-tile cores, with 3,170 observations. It used one-setting changes and three joint rules. The full factorial generator yields 972 rules. The first screen was followed by a disjoint three-tile March holdout with a two-day acquisition halo in each tile, with 19,153 observations. Shard results include the halos and may omit links across shard edges. The existing complete March export provides the peak-month reference.

| March holdout rule | Groups | Near-repeat groups | Dense / weak bridges | Coarse attached / ambiguous / unmatched | Raw renamed VIIRS |
|---|---:|---:|---:|---:|---:|
| Reference | 6,437 | 679 | 101 / 126 | 438 / 173 / 789 | 21.72% |
| **200 m coarse margin** | **6,437** | **679** | **101 / 126** | **422 / 144 / 834** | **21.72%** |
| 1.5 km cap | 5,976 | 547 | 101 / 126 | 441 / 170 / 789 | 27.62% |
| 1.5 km cap and 200 m margin | 5,976 | 547 | 101 / 126 | 425 / 141 / 834 | 27.62% |

Both the reference and selected rules yielded 5,533 sightings, 804 tracked fires, 100 large fires and zero persistent heat sites on the holdout. The tighter cap lowered the group count by 7.2% and raised raw arrival-order churn by 5.90 percentage points. The near-repeat probe radius also changes with the cap, so the fall in the probe count alone gives limited evidence about fragmentation. The selected coarse margin yielded 29 fewer ambiguous coarse footprints and 16 fewer attachments. In the first screen the two rules produced identical VIIRS assignment hashes in UTC, raw delivery and sealed order. Coarse evidence cannot change VIIRS grouping.

### Count sensitivity for the methods page

The small screen yielded **1,273–1,589 groups** against **1,294** with the reference rule, a range of **−1.6% to +22.8%** on the same observations. The zero-gap rule produced the high count. The selected rule had zero observed change in the March holdout group count. Publish the settings version, evaluation period, grouping population and sensitivity range together. The screening range applies to the screened shards.

### Delivery and corrections

The holdout included a deterministic 12-hour delay on roughly one in 20 rows and 24-hour replacements on roughly one in 50. In raw order, 3,421 of 15,750 assigned VIIRS observations took a different ID from UTC order. There were 396 UTC groups split and 317 delivery groups combining multiple UTC groups. With the pass grace and sealed batches, the same holdout had **0 ID changes, 0 splits and 0 combinations**. Both parameter versions share these VIIRS results. The archived delivery-ready times span 37.1 hours, so the 63 pass keys fit inside one 72-hour batch.

A second holdout replay set the initial delivery clock one hour after acquisition and kept the same injected delays and replacements. It exercised five sealed batches. Raw order renamed 1,290 of 15,750 assigned VIIRS observations (8.19%), split 144 UTC groups and combined UTC groups in 102 delivery groups. Sealed order renamed 59 (0.37%), split 5 UTC groups and combined UTC groups in 1 delivery group. Both experiments count departures from UTC grouping. Human labels are needed to classify incorrect splits and merges.

The pass waits for the final usable input and at least four hours after the last observed pass evidence or the matched inventory window end. The replay buffers ready passes for up to 72 hours and orders them by acquisition inside each batch. Data spilling into later batches can still alter matches. This is a retrospective calibration experiment with a publication delay. A live release needs observed source latency and a trusted signal for pass completeness. The correction ledger retains the oldest surviving ID on a merge and retains a predecessor ID on a split only if the largest strong-VIIRS continuation is unique and carries its original anchor. The ledger works across snapshots of the same replay scope. Case adjudication is needed to estimate actual false merges.

| March holdout state LGD code | Assigned VIIRS | Raw ID changes | Sealed ID changes |
|---|---:|---:|---:|
| 13 | 73 | 0.0% | 0.0% |
| 14 | 876 | 31.4% | 0.0% |
| 15 | 372 | 24.5% | 0.0% |
| 16 | 13 | 0.0% | 0.0% |
| 17 | 46 | 26.1% | 0.0% |
| 18 | 334 | 34.4% | 0.0% |
| 23 | 1,103 | 27.8% | 0.0% |
| Unknown | 12,933 | 20.3% | 0.0% |

### Complete March replay

Both rules used the same 666,807 observations. The candidate's sealed and UTC orders had identical VIIRS assignment hashes. Both rules produced 243,295 UTC-order groups and 254,200 raw-delivery groups.

| Order | Sightings | Tracked | Large | Persistent heat | Reference coarse attached / ambiguous / unmatched | Candidate coarse attached / ambiguous / unmatched |
|---|---:|---:|---:|---:|---:|---:|
| UTC | 198,997 | 39,937 | 4,295 | 66 | 13,085 / 4,324 / 27,322 | 12,966 / 3,457 / 28,308 |
| Raw delivery | 211,983 | 39,106 | 3,108 | 3 | 12,616 / 4,793 / 27,322 | 12,525 / 3,898 / 28,308 |

In UTC order, the candidate reduced coarse ambiguity by 867 (20.1%) with 119 fewer attachments (0.9%). Both rules logged 2,019 dense-graph bridges, 2,355 low-confidence bridges and 83,223 unassigned low- or unknown-confidence observations. All 449 pass keys were inferred from 15-minute slots. The pinned inventory path is available for future exports with matching orbit windows.

Raw order renamed 119,010 of 538,853 assigned VIIRS observations (22.09%), split 12,751 UTC groups and combined UTC groups in 7,782 delivery groups. The candidate's sealed order had zero of each. The three-order candidate replay took 29 minutes and produced 400 review cases across 13 strata.

### Adjudication and seasonal validation

The offline review kit samples accepted links, dense bridges, weak connectors, near repeats, competing events, single-pass and tracked events, wide footprints, tree-cover eligibility, coarse ambiguity and persistent heat where present. Each case shows the highlighted evidence and the per-pass footprints available in the feature export. Reviewers can return independent JSON files with same fire, different fires or unsure decisions. Stratification affects case frequencies. Report sample sizes and uncertainty separately, and retain unsure labels. Readiness still requires the adjudicated holdout targets of at least 95% accepted-link precision and at most 2% false merges on close pairs. The March results cannot establish seasonal performance.

The complete archive export had no final manifest during this work. Use the existing export once its manifest appears. Run from the repository root and allow enough scratch disk for two serial candidates.

```sh
archive="$HOME/fimra-event-calibration"
test -s "$archive/features-full/manifest.json" &&
  "$archive/venv/bin/python" tools/fire-event-calibration/cli.py replay \
    --features "$archive/features-full" --output "$archive/sweep-2.0b/full" \
    --config-dir tools/fire-event-calibration/configs --arrival --sealed \
    --delay-every 20 --replace-every 50 --sample-size 400 &&
  "$archive/venv/bin/python" tools/fire-event-calibration/sweep.py compare \
    --reports "$archive/sweep-2.0b/full" --output "$archive/sweep-2.0b/full-comparison.json"
```
