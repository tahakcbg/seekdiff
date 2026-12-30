import json
from pathlib import Path
import subprocess
import sys

from fixtures import generate


def record(size, layout, engine, setting, trial):
    path = f"runs/{size}-{layout}-{engine}-{setting}-{trial}.jsonl"
    args = [setting] if engine == "arrow" else []
    subprocess.run([sys.argv[1], "record", "--root", f"fixtures/{size}/{layout}",
                    "--output", path, "--", sys.executable, f"examples/{engine}_read.py",
                    size, *args], check=True)
    report = subprocess.check_output([sys.argv[1], "inspect", "--json", path])
    metrics = json.loads(report)["totals"]
    print(path, *(metrics[k] for k in ["head", "get", "bytes", "unique", "repeated"]),
          flush=True)


Path("runs").mkdir(exist_ok=True)
cases = [("small", "original"), ("large", "original"), ("large", "grouped")]
for case in cases:
    generate(*case)
print("trace HEAD GET bytes unique repeated")
for trial in range(1, 4):
    for size, layout in cases:
        for setting in ("off", "on"):
            record(size, layout, "arrow", setting, trial)
        record(size, layout, "duck", "default", trial)
