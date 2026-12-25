"""Record how long each publishing step takes, for the operator only."""

import time
from datetime import UTC, datetime

from publication_rows import compact, utc_text

STEP_TIMES = "step-times.ndjson"
# At the default interval, two files of this size hold more than a week.
MAX_BYTES = 1 << 20


class StepTimes:
    def __init__(self):
        self.started = self.last = time.monotonic()
        self.steps = {}

    def __call__(self, name):
        """Give the time since the previous call to this step."""
        now = time.monotonic()
        self.steps[name] = self.steps.get(name, 0) + now - self.last
        self.last = now

    def save(self, work, cutoff, result):
        self("other")
        seconds = {name: round(value, 1) for name, value in self.steps.items()}
        total = round(self.last - self.started, 1)
        slowest = sorted(seconds.items(), key=lambda step: -step[1])
        print(f"Fire Map steps ({total}s, {result}): " + ", ".join(f"{name} {value}s" for name, value in slowest if value),
              flush=True)
        if not work.is_dir():
            return
        path = work / STEP_TIMES
        if path.is_file() and path.stat().st_size > MAX_BYTES:
            path.replace(path.with_name("step-times.old.ndjson"))
        with path.open("a", encoding="utf-8") as file:
            file.write(compact({"cutoff": utc_text(cutoff), "finished_at": utc_text(datetime.now(UTC)),
                                "result": result, "total_seconds": total, "steps": seconds}) + "\n")
