# seekdiff

seekdiff records how an application reads files over HTTP. It can compare
two runs and fail CI when requests or transferred bytes go over a budget.

We turned on PyArrow pre-buffering for four columns of a 65,536-row Parquet
file. The values came back identical and GETs dropped from 257 to 2, but the
body bytes nearly doubled. This excerpt is from the small demo below:

```text
metric                  before           after          change    percent
get                        257               2            -255     -99.2%
bytes                  1128704         2187719        +1059015      93.8%
unique                 1118318         2169027        +1050709      94.0%
repeated                 10386           18692           +8306      80.0%

FAIL  bytes +1059015  max increase 10%
```

## Build

You need a C++20 compiler, CMake 3.20+, Boost 1.81+ with JSON, and OpenSSL.
The tests need Python 3.9+ and nothing outside its standard library. The
executable itself has no Python, Arrow or database dependency.

- On macOS with Homebrew and the Xcode command line tools, run
  `brew install cmake boost openssl@3`.
- On Ubuntu 24.04, run
  `sudo apt install build-essential cmake libboost-json1.83-dev libssl-dev python3`.

```sh
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j2
ctest --test-dir build --output-on-failure
cmake --install build --prefix "$HOME/.local"
```

If you have no Python, build with `-DBUILD_TESTING=OFF`.

## Quickstart

Run this from the repository root. It uses curl and a ten-byte file. Both
recordings return `abcdef`, but the second one reads those six bytes in two
requests, so the final check should exit 1.

```sh
mkdir -p fixtures/text
printf abcdefghij > fixtures/text/a
build/seekdiff record --root fixtures/text --output before.jsonl -- \
  sh -ec 'curl -fsS -r 0-5 "$SEEKDIFF_URL/a"'
build/seekdiff record --root fixtures/text --output after.jsonl -- \
  sh -ec 'curl -fsS -r 0-2 "$SEEKDIFF_URL/a"; curl -fsS -r 3-5 "$SEEKDIFF_URL/a"'
build/seekdiff inspect after.jsonl
build/seekdiff compare before.jsonl after.jsonl
build/seekdiff check --baseline before.jsonl --max-get-increase 10% after.jsonl
```

`record` starts an IPv4 loopback server on an available port and runs the
command after `--` directly, with `SEEKDIFF_URL` set to the base URL (no
trailing slash). You have to point the reader at that URL yourself, because
seekdiff can't see any other traffic. The child's output passes through and
recorder diagnostics go to stderr. Keep the output outside the fixture tree.
A completed recording replaces it atomically, even when the workload failed.

For manual testing, `build/seekdiff serve fixtures/text` prints the URL and
serves until SIGINT or SIGTERM. Anyone who can reach the local port can read
the fixtures, so use a dedicated directory of files that are not sensitive
and will not change.

## CI and reports

```sh
build/seekdiff check --baseline before.jsonl after.jsonl --json \
  --max-get-increase 1 --max-bytes-increase 0 --max-errors-increase 0
```

- Limits apply to run totals. An integer allows that many additional units,
  and an integer percentage allows an increase relative to the baseline.
  Landing exactly on a limit passes. If the baseline is zero, any increase
  fails a percentage limit. Every limit you set has to pass.
  `build/seekdiff --help` lists the metrics.
- A path that only one run requested counts as zero in the other. "New" and
  "removed" refer to observed requests, so a removed file may simply have
  gone unread.
- A changed SHA-256 at a shared path blocks checks unless you specify
  `--allow-fixture-changes`. Compare flags the change and still shows
  offsets. Check the values your workload returns separately, above all when
  the layouts differ.
- The exit code is 0 for success, 1 for a failed limit and 2 for an error.
  Errors include incompatible traces, a failed workload in either comparison
  input and a check with an empty run. You can still look at a failed run
  with `inspect`. `record` passes on the child's own exit status, which may
  also be 1 or 2, or 128 + signal, so look at the recording status before
  you run `check`.
- HTTP errors and interruptions are counted, and a child that succeeded can
  still have issued failed requests. Set limits for them if they matter to
  you.
- `inspect`, `compare` and `check` support `--json`. The human-readable
  output shows eight intervals per section unless you pass `--all`, and
  never contains ANSI escapes.

## Reading the measurements

The GET and HEAD counts include errors. Full and partial count GETs selected
for 200 and 206, including ones that were interrupted. Body bytes measure
socket write progress, and a client can disconnect before it consumes them.
Unique bytes count each written position once per path. Repeated bytes
include retries, overlaps and deliberate prefetching, so a high number is
not necessarily a problem.

Intervals are half-open. In the JSON, `files[path].selections` counts exact
GET response intervals and `ranges` counts the written prefixes covering
each position. Compare only prints what differs in each list. Splitting a
request can change the selections and leave the depth as it was. Neither
list tells you the order of reads. The [trace contract](TRACE.md) covers
event timing and connection IDs.

## Reproduce the Parquet experiments

The examples are pinned to Python 3.12 and use
[uv](https://docs.astral.sh/uv/). You can run the small demo without
downloading a DuckDB extension.

```sh
uv venv --python 3.12 .venv
uv pip install -r examples/requirements.txt
.venv/bin/python examples/fixtures.py --small
build/seekdiff record --root fixtures/small/original --output off.jsonl -- \
  .venv/bin/python examples/arrow_read.py small off
build/seekdiff record --root fixtures/small/original --output on.jsonl -- \
  .venv/bin/python examples/arrow_read.py small on
build/seekdiff check --baseline off.jsonl --max-bytes-increase 10% on.jsonl
```

The check is expected to fail, with the excerpt shown above. For the DuckDB
examples, install its matching httpfs extension once while you have network
access. After that you can run the standalone query, or regenerate all
fixtures and repeat each case three times.

```sh
.venv/bin/python -c 'import duckdb; duckdb.sql("INSTALL httpfs")'
build/seekdiff record --root fixtures/small/original --output duck.jsonl -- \
  .venv/bin/python examples/duck_read.py small
.venv/bin/python examples/reproduce.py build/seekdiff
build/seekdiff compare runs/large-original-arrow-on-1.jsonl runs/large-grouped-arrow-on-1.jsonl
```

All three trials gave these counts on Apple Silicon, and each run added one
HEAD. PyArrow 25.0.1 read through a seekable HTTP adapter without a read
cache. DuckDB 1.4.4 used httpfs and one thread. We compared every projected
value from both readers with a fresh in-memory table generated by NumPy
2.3.5, seed 4711.

| File | Arrow GETs off / on | Arrow bytes off / on | DuckDB GETs | DuckDB bytes |
| --- | ---: | ---: | ---: | ---: |
| Small | 257 / 2 | 1,128,704 / 2,187,719 | 66 | 1,919,619 |
| Large, original | 129 / 129 | 16,858,368 / 16,858,368 | 129 | 16,858,368 |
| Large, grouped | 129 / 33 | 16,858,368 / 16,858,368 | 33 | 16,858,368 |

The files have eight int32 columns without compression or dictionaries.
Small has 64 groups of 1,024 rows (2,169,031 bytes). Large has 32 groups of
32,768 rows (33,608,669 bytes in either layout). Grouping c0, c2, c4 and c6
ahead of the odd columns puts the projected ones next to each other, so with
pre-buffering the four reads per group became one, plus a footer read. In
the small file, one read spanned the gaps between columns and overlapped the
footer read.

## Benchmarks

`python3 bench/measure.py build/seekdiff` has a Python HTTP client send
10,000 sequential 4 KiB GETs on one connection to a temporary 1 MiB file. On
an M4 Pro (macOS arm64, Apple Clang 21 Release), five alternating trials
gave medians of 14,718 GET/s serving and 14,602 recording (+0.8% elapsed).
That difference is within run-to-run variation. The time includes client
work but not startup or final hashing.

We also fed a 100,000-event recording (20.8 MB) to five fresh processes per
mode. Median JSON inspection took 103 ms, and comparing the trace with
itself (200,000 events) took 199 ms. Both were measured with a warm cache
and include CLI startup. Loopback timings cannot predict object-store
latency.
