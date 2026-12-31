import argparse
import hashlib
import inspect
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.request

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from arrow_read import Remote
from parquet_index import index


SOURCE = "https://d37ci6vzurychx.cloudfront.net/trip-data/green_tripdata_2024-01.parquet"
SHA = "1512a953bed564ac68dcb622827424dfb4f68ad93c2a4572e50ef6ab0b09c1ad"
YELLOW = SOURCE.replace("green_", "yellow_")
YELLOW_SHA = "c4d59da7bbc8abaeeeb1727947ee93d9891a71acb42854bd80db1571b2030510"
ROOT = Path("fixtures/study")
RUNS = Path("runs/study")
NARROW = ["VendorID", "PULocationID", "DOLocationID", "payment_type"]
WIDE = NARROW + ["RatecodeID", "passenger_count", "trip_distance", "fare_amount",
                 "extra", "mta_tax", "tip_amount", "tolls_amount", "total_amount"]
PROJECTIONS = {"narrow": NARROW, "wide": WIDE, "zone74": NARROW, "gap": ["x", "y"]}


def fixture(layout):
    directory = ROOT / layout
    directory.mkdir(parents=True, exist_ok=True)
    return directory / "data.parquet"


def download(layout, url, digest, limit):
    path = fixture(layout)
    if not path.exists():
        with urllib.request.urlopen(url, timeout=90) as response:
            data = response.read(limit)
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"unexpected TLC download from {url}")
        path.write_bytes(data)
    with path.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != digest:
            raise ValueError(f"TLC file changed: {path}")
    return path


def yellow():
    path = download("yellow", YELLOW, YELLOW_SHA, 50_000_000)
    table = pq.read_table(path, use_threads=False)
    pq.write_table(table.sort_by("PULocationID"), fixture("yellow-sorted"),
                   compression="snappy", row_group_size=262144)


def taxi():
    path = download("source", SOURCE, SHA, 2_000_000)
    table = pq.read_table(path)
    for layout, data in [("original", table), ("sorted", table.sort_by("PULocationID"))]:
        pq.write_table(data, fixture(layout), compression="snappy", row_group_size=4096)


def gap_file(target):
    rows = 128
    groups = 32
    path = fixture(f"gap-{target}")
    padding = target - rows * 4
    for _ in range(5):
        table = pa.table({"x": np.arange(rows*groups, dtype=np.int32),
                          "skip": pa.array(([bytes(padding)] + [b""]*(rows-1))*groups),
                          "y": np.arange(rows*groups, dtype=np.int32)*2})
        pq.write_table(table, path, row_group_size=rows, use_dictionary=False,
                       compression=None, write_statistics=False)
        meta = pq.read_metadata(path)
        gaps = []
        for i in range(groups):
            group = meta.row_group(i)
            left, right = group.column(0), group.column(2)
            gaps.append(right.data_page_offset - left.data_page_offset - left.total_compressed_size)
        if set(gaps) == {target}:
            return
        padding += target - gaps[0]
    raise ValueError(f"cannot synthesize gap {target}")


def rows(table):
    return list(zip(*(col.to_pylist() for col in table.columns)))


def canonical(result):
    return sorted(result, key=lambda row: tuple((v is None, v) for v in row))


def sorted_integers(table, selective=False):
    if any(c.null_count or not pa.types.is_integer(c.type) for c in table.columns):
        raise ValueError("expected non-null integer columns in yellow taxi projection")
    values = np.column_stack([c.to_numpy() for c in table.columns])
    if selective:
        values = values[values[:, 1] == 74]
    return values[np.lexsort(values.T[::-1])]


def workload(engine, layout, query, setting):
    pa.set_cpu_count(1)
    pa.set_io_thread_count(1)
    columns = PROJECTIONS[query]
    selective = query == "zone74"
    sql = "SELECT " + ",".join(columns) + " FROM {}"
    if selective:
        sql += " WHERE PULocationID = 74"
    url = os.environ["SEEKDIFF_URL"] + "/data.parquet"
    if engine == "arrow":
        kwargs = {} if setting == "default" else {"pre_buffer": setting == "on"}
        with Remote() as source:
            if selective:
                actual = pq.read_table(source, columns=columns, filters=[("PULocationID", "=", 74)],
                                       use_threads=False, **kwargs)
            else:
                actual = pq.ParquetFile(source, **kwargs).read(columns=columns, use_threads=False)
        version = pa.__version__
        settings = dict(pre_buffer=kwargs.get("pre_buffer", inspect.signature(pq.ParquetFile)
                                              .parameters["pre_buffer"].default),
                        use_threads=False, io_threads=1, argument=setting)
    elif engine == "duck":
        import duckdb
        version = duckdb.__version__
        settings = dict(threads=1, enable_external_file_cache=False, enable_http_metadata_cache=False)
        with duckdb.connect(config=settings) as db:
            db.execute("LOAD httpfs")
            actual = db.execute(sql.format("read_parquet(?)"), [url]).fetch_arrow_table()
    else:
        import chdb
        from importlib import metadata
        version = str(chdb.query("SELECT version()", "CSV")).strip().strip('"')
        threshold = int(str(chdb.query(
            "SELECT value FROM system.settings WHERE name = 'remote_read_min_bytes_for_seek'",
            "TSV")))
        schema = ""
        if setting in ("schema", "both") or setting.isdecimal():
            schema = (", 'VendorID Nullable(Int32), PULocationID Nullable(Int32), "
                      "DOLocationID Nullable(Int32), payment_type Nullable(Int64)'")
        statement = sql.format(f"url('{url}', Parquet{schema})") + " SETTINGS max_threads=1"
        if setting in ("seek", "both") or setting.isdecimal():
            threshold = int(setting) if setting.isdecimal() else 8192
            statement += f", remote_read_min_bytes_for_seek={threshold}"
        settings = dict(max_threads=1, chdb=metadata.version("chdb"),
                        chdb_core=metadata.version("chdb-core"), explicit_schema=bool(schema),
                        remote_read_min_bytes_for_seek=threshold)
        data = chdb.query(statement, "Arrow")
        actual = pa.ipc.open_file(data.bytes()).read_all()
    if layout.startswith("yellow"):
        reference = pq.read_table(fixture("yellow"), columns=columns, use_threads=False)
        match = np.array_equal(sorted_integers(reference, selective), sorted_integers(actual))
    else:
        reference = fixture(layout if query == "gap" else "source")
        expected = rows(pq.read_table(reference, columns=columns, use_threads=False))
        if selective:
            expected = [row for row in expected if row[1] == 74]
        match = canonical(expected) == canonical(rows(actual))
    if not match:
        raise ValueError(f"result differs from reference for {engine}/{query}")
    print(json.dumps(dict(reader=engine, version=version, settings=settings, rows=actual.num_rows)))


def capture(args, python, engine, layout, query, setting, trial, rate=None):
    name = f"{layout}-{query}-{engine}-{setting}-{trial}"
    pacing = []
    if rate:
        name += f"-{rate}k"
        pacing = ["--delay-ms", "2", "--rate-kib", str(rate)]
    trace = RUNS / (name + ".jsonl")
    command = [args.binary, "record", *pacing, "--root", fixture(layout).parent, "--output", trace,
               "--", python, __file__, "child", engine, layout, query, setting.split("_")[0]]
    child = subprocess.check_output(command, timeout=60)
    info = json.loads(child)
    summary = json.loads(subprocess.check_output([args.binary, "inspect", trace, "--json"]))
    totals = summary["totals"]
    if totals["errors"] or not totals["get"]:
        raise ValueError(f"unexpected responses in {trace}")
    with trace.open() as f:
        header = json.loads(next(f))
        events = list(map(json.loads, f))
        footer = events.pop()
    span_ms = (max(e["end_ns"] for e in events) - min(e["start_ns"] for e in events)) / 1e6
    key = layout + ".index.json"
    (RUNS / key).write_text(json.dumps(index(fixture(layout))))
    source = YELLOW if layout.startswith("yellow") else SOURCE
    info.update(workload=query, layout=layout, repetition=trial, columns=PROJECTIONS[query],
                source="generated" if query == "gap" else source,
                fixture=footer["files"], serving=header, request_window_ms=span_ms,
                trace=trace.name, trace_sha256=hashlib.sha256(trace.read_bytes()).hexdigest(),
                totals=totals, writer=pa.__version__)
    trace.with_suffix(".manifest.json").write_text(json.dumps(info, indent=2)+"\n")
    print(name, info["version"], info["rows"], round(span_ms, 2), *(totals[k] for k in
          ["get", "head", "bytes", "unique", "repeated", "interrupted"]), flush=True)


def study():
    parser = argparse.ArgumentParser()
    parser.add_argument("binary")
    parser.add_argument("case", choices=["readers", "threshold", "versions",
                                         "pacing", "yellow", "boundaries"])
    parser.add_argument("--clickhouse-python")
    parser.add_argument("--older-python")
    parser.add_argument("--repeat", type=int, default=3)
    args = parser.parse_args()
    RUNS.mkdir(parents=True, exist_ok=True)
    cases = []
    if args.repeat < 1:
        parser.error("--repeat must be positive")
    if args.case in ("yellow", "boundaries") and not args.clickhouse_python:
        parser.error(f"{args.case} needs --clickhouse-python")
    if args.case == "boundaries":
        taxi()
        for threshold in [8192, 8530, 8531, 8656, 8657, 20199, 20200]:
            cases.append((args.clickhouse_python, "clickhouse", "source", "narrow", str(threshold)))
        for layout in ["original", "sorted"]:
            cases.append((args.clickhouse_python, "clickhouse", layout, "zone74", "schema"))
        cases.append((sys.executable, "duck", "sorted", "narrow", "default"))
    elif args.case == "yellow":
        yellow()
        for layout, query in [("yellow", "narrow"), ("yellow-sorted", "narrow"),
                              ("yellow-sorted", "zone74")]:
            for setting in ["default", "schema", "seek", "both"]:
                cases.append((args.clickhouse_python, "clickhouse", layout, query, setting))
            for reader, setting in [("duck", "default"), ("arrow", "on")]:
                cases.append((sys.executable, reader, layout, query, setting))
    elif args.case == "pacing":
        gap_file(8192)
        for rate in [1024, 16384]:
            for setting in ("on", "off"):
                cases.append((sys.executable, "arrow", "gap-8192", "gap", setting, rate))
    elif args.case == "readers":
        taxi()
        readers = [(sys.executable, "arrow", "on"), (sys.executable, "duck", "default")]
        if args.clickhouse_python:
            readers.append((args.clickhouse_python, "clickhouse", "default"))
        for layout, query in [("source", "narrow"), ("source", "wide"), ("original", "zone74"),
                              ("sorted", "zone74")]:
            for python, engine, setting in readers:
                cases.append((python, engine, layout, query, setting))
        if args.clickhouse_python:
            for setting in ["schema", "seek", "both"]:
                cases.append((args.clickhouse_python, "clickhouse", "source", "narrow", setting))
    elif args.case == "threshold":
        for n in [4096, 8191, 8192, 8193, 16384]:
            gap_file(n)
            for setting in ("off", "on"):
                cases.append((sys.executable, "arrow", f"gap-{n}", "gap", setting))
    else:
        if not args.older_python:
            parser.error("versions needs --older-python")
        taxi()
        gap_file(8192)
        for python, label in [(args.older_python, "old"), (sys.executable, "new")]:
            for layout, query in [("source", "narrow"), ("gap-8192", "gap")]:
                for setting in ("default", "on", "off"):
                    cases.append((python, "arrow", layout, query, setting+"_"+label))
    print("case version rows window_ms GET HEAD bytes unique repeated interrupted")
    for trial in range(1, args.repeat+1):
        for case in cases:
            capture(args, *case[:5], trial, *case[5:])


if __name__ == "__main__":
    if sys.argv[1:2] == ["child"]:
        workload(*sys.argv[2:])
    else:
        study()
