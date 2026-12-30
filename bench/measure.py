import http.client
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from urllib.parse import urlsplit


def read(url, count):
    client = http.client.HTTPConnection(urlsplit(url).netloc, timeout=10)
    client.connect()
    start = perf_counter()
    for i in range(count):
        first = (i % 256) * 4096
        client.request("GET", "/data", headers={"Range": f"bytes={first}-{first + 4095}"})
        response = client.getresponse()
        if response.status != 206 or len(response.read()) != 4096:
            raise ValueError("bad response")
    elapsed = perf_counter() - start
    client.close()
    return elapsed


def serve(binary, folder, count):
    with subprocess.Popen([binary, "serve", folder], text=True, stdout=subprocess.PIPE) as p:
        try:
            return read(p.stdout.readline().strip(), count)
        finally:
            p.terminate()
            p.wait(timeout=5)


def record(binary, folder, count):
    output = subprocess.check_output([
        binary, "record", "--root", folder, "--output", folder.parent / "trace.jsonl",
        "--", sys.executable, __file__, "client", str(count)
    ], timeout=90)
    return float(output)


def benchmark(binary, base):
    root = base / "fixtures"
    root.mkdir()
    (root / "data").write_bytes(bytes(1024 * 1024))
    samples = {serve: [], record: []}
    for i in range(5):
        for fn in ([serve, record] if i % 2 == 0 else [record, serve]):
            samples[fn].append(fn(binary, root, 10000))
    for fn, times in samples.items():
        print(fn.__name__, [round(t, 4) for t in times], round(10000 / median(times)), "GET/s")
    print(f"time overhead {median(samples[record])/median(samples[serve])-1:+.1%}")
    record(binary, root, 100000)
    path = base / "trace.jsonl"
    print(path.stat().st_size, "trace bytes")
    for mode, args in [("inspect", [path]), ("compare", [path, path])]:
        times = []
        for i in range(5):
            start = perf_counter()
            raw = subprocess.check_output([binary, mode, *args, "--json"], timeout=30)
            times.append(perf_counter() - start)
            n = json.loads(raw)["totals"]["get"]
            if (n if mode == "inspect" else n["after"]) != 100000:
                raise ValueError("incomplete run")
        print(mode, [round(t, 4) for t in times], round(100000 * len(args) / median(times)),
              "events/s")


if __name__ == "__main__":
    if sys.argv[1] == "client":
        print(read(os.environ["SEEKDIFF_URL"], int(sys.argv[2])))
    else:
        with TemporaryDirectory() as temp:
            benchmark(sys.argv[1], Path(temp))
