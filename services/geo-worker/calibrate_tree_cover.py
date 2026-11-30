"""Report threshold counts and footprint-size sensitivity on the FIRMS archive."""

import json
from collections import Counter, defaultdict
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile

import shapely
from shapely.affinity import scale

from footprint_raster import SHARE_METHOD, tree_cover_share
from pixel_footprints import RECTANGLE_METHODS

LABEL = "Tree cover (ESA WorldCover 2021)"
THRESHOLDS = (10, 20, 30, 40, 45, 50, 55, 60, 70, 80, 90)
SCALES = (0.75, 1.25)
ARCHIVE = """
    FROM detections d
    LEFT JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (d.id, d.observed_at)
    WHERE d.workspace_id IS NULL AND d.source = 'firms' AND right(d.product, 3) = '_SP'
      AND d.observed_at >= %(start)s AND d.observed_at < %(until)s
"""
HISTOGRAMS = """
    WITH bins AS (
        SELECT to_char(d.observed_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month,
               CASE upper(d.satellite) WHEN '1' THEN 'N20' WHEN '2' THEN 'N21'
                   ELSE COALESCE(NULLIF(upper(d.satellite), ''), 'UNKNOWN') END AS satellite,
               CASE WHEN (e.reference_version, e.share_method_version) IS DISTINCT FROM
                   (%(reference)s, %(method)s) THEN 'pending'
                   WHEN e.tree_cover_share IS NULL THEN 'no_data'
                   ELSE floor(e.tree_cover_share)::integer::text END AS bin,
               count(*) AS n
""" + ARCHIVE + """
        GROUP BY 1, 2, 3
    )
    SELECT month, satellite, jsonb_object_agg(bin, n) AS histogram FROM bins GROUP BY 1, 2 ORDER BY 1, 2
"""
SAMPLE = """
    WITH sample AS MATERIALIZED (
        SELECT e.detection_id, e.observed_at, e.tree_cover_share, e.footprint_method, e.generated_footprint
""" + ARCHIVE + """
          AND (e.reference_version, e.share_method_version) = (%(reference)s, %(method)s)
          AND e.tree_cover_share IS NOT NULL
        ORDER BY hashint8(e.detection_id), e.detection_id, e.observed_at LIMIT %(sample_size)s
    )
    SELECT s.tree_cover_share, s.footprint_method,
           ST_AsBinary(COALESCE(s.generated_footprint, f.footprint)) AS shape
    FROM sample s LEFT JOIN lsasaf_footprints f ON (f.detection_id, f.slot) = (s.detection_id, s.observed_at)
"""


def summarize_histogram(histogram):
    bins = [histogram.get(str(i), 0) for i in range(101)]
    return {"total": sum(histogram.values()), "covered": sum(bins), "no_data": histogram.get("no_data", 0),
            "histogram_1pp": bins, "at_or_above": {str(t): sum(bins[t:]) for t in THRESHOLDS}}


def sensitivity(raster, rows):
    flips = {factor: Counter() for factor in SCALES}
    difference = Counter()
    compared = sampled = 0
    for row in rows:
        sampled += 1
        footprint = shapely.from_wkb(row["shape"])
        variants = {
            factor: tree_cover_share(raster, scale(footprint, xfact=factor, yfact=factor, origin="centroid"),
                                     rectangle=row["footprint_method"] in RECTANGLE_METHODS)
            for factor in SCALES
        }
        if any(share is None for share in variants.values()):
            continue
        compared += 1
        base = row["tree_cover_share"]
        for factor, share in variants.items():
            difference[factor] += abs(share - base)
            for threshold in THRESHOLDS:
                flips[factor][threshold] += (share >= threshold) != (base >= threshold)
    return {"sampled": sampled, "compared": compared, "scales": {
        str(factor): {"mean_absolute_change_pp": difference[factor] / compared if compared else None,
                      "classification_flips": {str(t): flips[factor][t] for t in THRESHOLDS}}
        for factor in SCALES
    }}


def recommend(result):
    compared = result["compared"]
    if not compared:
        return {"threshold": None, "reason": "The sample has no footprints covered at all three sizes."}
    # Compare thresholds near majority cover to avoid selecting a threshold at
    # the extremes just because it puts nearly every detection in one class.
    rates = {t: max(result["scales"][str(f)]["classification_flips"][str(t)] / compared for f in SCALES)
             for t in THRESHOLDS if 40 <= t <= 60}
    best = min(rates.values())
    threshold = min((t for t in rates if rates[t] <= best + 0.01), key=lambda t: (abs(t - 50), rates[t], -t))
    return {"threshold": threshold, "reason": (
        f"Among thresholds from 40% to 60%, {threshold}% is closest to majority tree cover within one "
        f"percentage point of the smallest worst-case flip rate ({best:.1%}). At {threshold}% the "
        f"worst-case flip rate is {rates[threshold]:.1%} over {compared:,} complete samples. "
        "This measures stability under footprint resizing. Review the counts and local evidence before activation."
    )}


def report_markdown(report):
    overall = report["overall"]
    result = report["size_sensitivity"]
    recommendation = report["recommendation"]
    lines = [
        "# Tree-cover threshold calibration", "", LABEL, "",
        f"FIRMS standard-processing detections from {report['from']} through {report['until']} (exclusive, UTC).",
        f"Reference build `{report['reference_version']}`, sampling method `{report['share_method_version']}`.",
        f"{overall['covered']:,} of {overall['total']:,} detections have full raster coverage.",
        "", "## Recommendation", "", recommendation["reason"], "",
        "## Share distribution", "", "| Tree-cover share (%) | Detections |", "|---|---:|",
    ]
    for i in range(0, 100, 10):
        lines.append(f"| {i} to <{i + 10} | {sum(overall['histogram_1pp'][i:i + 10]):,} |")
    lines.extend([f"| 100 | {overall['histogram_1pp'][100]:,} |", f"| No data | {overall['no_data']:,} |",
                  "", "## Footprint size sensitivity", "",
                  f"{result['compared']:,} of {result['sampled']:,} sampled footprints had coverage for both variants.",
                  "", "| Linear footprint scale | Mean absolute change (percentage points) |", "|---|---:|"])
    for factor, values in result["scales"].items():
        change = values["mean_absolute_change_pp"]
        lines.append(f"| {factor} | {change:.3f} |" if change is not None else f"| {factor} | Unavailable |")
    lines.extend(["", "| Threshold (%) | At or above | 0.75× flips | 1.25× flips |", "|---:|---:|---:|---:|"])
    for threshold, count in overall["at_or_above"].items():
        flips = [values["classification_flips"][threshold] for values in result["scales"].values()]
        lines.append(f"| {threshold} | {count:,} | {flips[0]:,} | {flips[1]:,} |")
    headings = " | ".join(f"≥{t}%" for t in THRESHOLDS)
    labels = {"by_month": "UTC month", "by_satellite": "Satellite", "by_month_and_satellite": "UTC month / satellite"}
    for key, label in labels.items():
        lines.extend(["", f"## Counts by {label.lower()}", "",
                      f"| {label} | Total | No data | {headings} |",
                      "|---|---:|---:|" + "---:|" * len(THRESHOLDS)])
        for name, values in report[key].items():
            counts = " | ".join(f"{n:,}" for n in values["at_or_above"].values())
            label_text = name.replace("|", "\\|").replace("\n", " ")
            lines.append(f"| {label_text} | {values['total']:,} | {values['no_data']:,} | {counts} |")
    return "\n".join(lines) + "\n"


def output_directory(path):
    directory = path.expanduser().resolve()
    if any((ancestor / ".git").exists() for ancestor in (directory, *directory.parents)):
        raise ValueError("Write the calibration report outside the repository")
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def write_report(directory, report):
    for name, content in (
        ("tree-cover-calibration.json", json.dumps(report, indent=2) + "\n"),
        ("tree-cover-calibration.md", report_markdown(report)),
    ):
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as output:
            temporary = Path(output.name)
            try:
                output.write(content)
                output.close()
                temporary.replace(directory / name)
            finally:
                temporary.unlink(missing_ok=True)


def calibrate(conn, raster, version, args):
    directory = output_directory(args.output_dir)
    params = {"start": args.start, "until": args.until, "reference": version, "method": SHARE_METHOD,
              "sample_size": args.sample_size}
    overall, months, satellites, joint = Counter(), defaultdict(Counter), defaultdict(Counter), {}
    for row in conn.execute(HISTOGRAMS, params):
        histogram = row["histogram"]
        overall.update(histogram)
        months[row["month"]].update(histogram)
        satellites[row["satellite"]].update(histogram)
        joint[f"{row['month']} / {row['satellite']}"] = summarize_histogram(histogram)
    if overall["pending"]:
        raise ValueError(f"{overall['pending']:,} archive detections need enrichment. Run footprints and shares first.")
    if not overall:
        raise ValueError("The date range contains no shared FIRMS standard-processing detections")
    with conn.cursor("calibration_footprints") as samples:
        samples.execute(SAMPLE, params)
        result = sensitivity(raster, samples)
    report = {
        "schema_version": 1, "generated_at": datetime.now(UTC).isoformat(), "label": LABEL,
        "from": args.start.isoformat(), "until": args.until.isoformat(), "source": "FIRMS standard processing",
        "reference_version": version, "share_method_version": SHARE_METHOD,
        "candidate_thresholds": THRESHOLDS, "overall": summarize_histogram(overall),
        "by_month": {key: summarize_histogram(hist) for key, hist in sorted(months.items())},
        "by_satellite": {key: summarize_histogram(hist) for key, hist in sorted(satellites.items())},
        "by_month_and_satellite": joint, "size_sensitivity": result, "recommendation": recommend(result),
    }
    write_report(directory, report)
    print(f"Wrote tree-cover calibration reports to {directory}")
    return report
