import http.client
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter_ns
from urllib.parse import urlsplit


def request():
    conn = http.client.HTTPConnection(urlsplit(os.environ["SEEKDIFF_URL"]).netloc, timeout=10)
    conn.request("HEAD", "/" + sys.argv[2])
    response = conn.getresponse()
    response.read()
    if response.status != 200:
        raise ValueError(response.status)
    conn.close()


def measure(binary, base):
    root = base / "files"
    root.mkdir()
    trace = base / "trace.jsonl"
    (root / "empty").touch()
    with (root / "large").open("wb") as f:
        block = bytes(1024 * 1024)
        for _ in range(128):
            f.write(block)
    samples = {"empty": [], "large": []}
    for i in range(5):
        for name in samples:
            begin = perf_counter_ns()
            subprocess.run([binary, "record", "--root", root, "--output", trace, "--",
                            sys.executable, __file__, "head", name], check=True)
            elapsed = perf_counter_ns() - begin
            footer = json.loads(trace.read_text().splitlines()[-1])
            samples[name].append((elapsed-footer["elapsed_ns"])/1e6)
    for name, values in samples.items():
        print(name, round(median(values), 2), "ms outside trace window")


if __name__ == "__main__":
    if sys.argv[1] == "head":
        request()
    else:
        with TemporaryDirectory() as tmp:
            measure(sys.argv[1], Path(tmp))
