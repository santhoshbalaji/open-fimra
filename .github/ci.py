#!/usr/bin/env python3
"""Decide which CI jobs still need to run, and hold each job to the files it lists.

A job runs only when the files it depends on have not already passed it. Those
files are listed below. `plan` hashes them and looks for the marker a passing
job leaves behind, an artifact named passed-<job>-<hash>. Code tested on a pull
request is therefore not tested again after the merge.

`keep` deletes every tracked file a job does not list, so a missing entry makes
the job fail instead of letting an untested change through.

The scheduled run ignores the markers and runs everything.
"""

import hashlib
import json
import os
import subprocess
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

# A change to any of these runs every job.
COMMON = [".github/ci.py", ".github/actions", ".github/workflows/ci.yml", "Makefile", ".env.example", "scripts/shared-*"]

STACK = ["db/migrations", "seed", "deploy/compose"]
GEO_WORKER = ["services/geo-worker", "packages/form-schema", "docs/design-system/tokens.json", "apps/web/public/locales"]
API = ["services/api", "packages"]
MOBILE = ["apps/mobile", "docs/design-system", "packages/form-schema/examples", "packages/starter-pack/forms"]
SITE = ["apps/site", "tools/reference-data/tree-cover-area.csv", "packages/map-symbols", "packages/satellite-pictures", "packages/india-map", "docs/design-system", "apps/web/scripts", "apps/web/src/token*"]
# The parts of apps/site/scripts/check-browser.mjs, which run side by side.
SITE_PARTS = ["pages", "map", "numbers", "fires", "slow"]
# The public site's files that the sign-in pages use (see the Keycloak mounts in compose.dev.yml).
SIGN_IN = ["apps/site/src/tokens.css", "apps/site/src/look/tokens.css", "apps/site/src/fonts/ibm-plex-sans-latin.woff2",
           "apps/site/public/media/lockup-*.svg"]

JOBS = {
    "repository": ["*"],
    "database": [*STACK, "db"],
    "fire-map-publication": [*STACK, *GEO_WORKER, "tools"],
    "web": ["apps/web", "apps/site/src/tokens.css", "apps/site/src/look/tokens.css", "apps/site/src/fonts", "apps/site/public/fonts", "apps/mobile/lib",
            "docs/design-system", "packages", "services/api/testdata", "services/geo-worker/situation-report-symbols.json"],
    "form-schema": ["packages", "apps/web/package.json", "apps/web/pnpm-*"],
    "api": [*API, "db/migrations", "seed", "deploy/compose/keycloak"],
    "api-integration": [*API, *STACK, *SIGN_IN, "services/geo-worker/Dockerfile",
                        "services/geo-worker/publication_rows.py"],
    "layer-import": [*API, *STACK, *GEO_WORKER],
    "xlsform": [*STACK, *GEO_WORKER],
    "exports": [*API, *STACK, *GEO_WORKER],
    "wizard": [*API, *STACK, *GEO_WORKER],
    "mobile-checks": MOBILE,
    "mobile-build": MOBILE,
    "mobile-integration": [*MOBILE, *API, *STACK, *SIGN_IN, "scripts/mobile-*"],
    "site": SITE,
    **{f"site-{part}": SITE for part in SITE_PARTS},
}


def tracked(job):
    """Return the job's files as `git ls-files -s` records: mode, object, stage and path."""
    specs = [f":(top,glob){path}" + suffix for path in [*COMMON, *JOBS[job]] for suffix in ("", "/**")]
    # Only the repository checks read the documentation.
    if job != "repository":
        specs.append(":(top,exclude)*.md")
    out = subprocess.run(["git", "ls-files", "-sz", "--", *specs], check=True, capture_output=True, text=True).stdout
    return [record for record in out.split("\0") if record]


def fingerprint(job):
    return hashlib.sha256("\0".join([job, *sorted(tracked(job))]).encode()).hexdigest()[:32]


def passed(name):
    """Report whether a run of this repository, not of a fork, left the marker."""
    url = f"{os.environ['GITHUB_API_URL']}/repos/{os.environ['GITHUB_REPOSITORY']}/actions/artifacts?" + urllib.parse.urlencode({"name": name})
    request = urllib.request.Request(url, headers={"Authorization": "Bearer " + os.environ["GITHUB_TOKEN"], "Accept": "application/vnd.github+json"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            artifacts = json.load(response)["artifacts"]
    except (OSError, ValueError, KeyError) as error:
        print(f"::warning::Could not look up {name}, so the job runs: {error}")
        return False
    return any(not artifact["expired"] and artifact["workflow_run"]["repository_id"] == artifact["workflow_run"]["head_repository_id"]
               for artifact in artifacts)


def plan():
    markers = {job: f"passed-{job}-{fingerprint(job)}" for job in JOBS}
    if os.environ.get("CI_FULL") == "true":
        done = dict.fromkeys(JOBS, False)
    else:
        with ThreadPoolExecutor(8) as pool:
            done = dict(zip(JOBS, pool.map(passed, markers.values())))
    run = {job: marker for job, marker in markers.items() if not done[job]}
    parts = [part for part in SITE_PARTS if f"site-{part}" in run]
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"jobs={json.dumps(run)}\nsite-parts={json.dumps(parts)}\n")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
        summary.write("| Job | This run |\n| --- | --- |\n")
        summary.writelines(f"| {job} | {'Already passed on the same files' if done[job] else 'Runs'} |\n" for job in JOBS)
    print("Runs:", ", ".join(run) or "nothing, all jobs already passed on these files")


def keep(job):
    wanted = {record.split("\t", 1)[1] for record in tracked(job)}
    files = subprocess.run(["git", "ls-files", "-z"], check=True, capture_output=True, text=True).stdout.split("\0")
    removed = [path for path in files if path and path not in wanted]
    for path in removed:
        Path(path).unlink()
    print(f"Kept the {len(wanted)} files that {job} lists and removed {len(removed)}.")


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parent.parent)
    if sys.argv[1:] == ["plan"]:
        plan()
    elif len(sys.argv) == 3 and sys.argv[1] == "keep" and sys.argv[2] in JOBS:
        keep(sys.argv[2])
    else:
        sys.exit("Usage: ci.py plan | ci.py keep <job>")
