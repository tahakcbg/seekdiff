# seekdiff

seekdiff shows what a file reader really asks for over HTTP. It serves a
local directory on loopback, runs your reader against it and records every
request it parses. You can then compare two traces to see which files and
byte ranges changed, or set limits on GETs and body bytes in CI.

In one case a ClickHouse query returned the same 56,551 NYC green taxi rows
with **two more GETs and 92.3% fewer body bytes**. The Parquet file is
1,362,284 bytes, which is smaller than ClickHouse's 4 MiB seek threshold,
and with schema inference the server ended up writing the entire file before
the scan even started. Supplying the schema and lowering the threshold to 8
KiB cut writes from 2,973,195 to 227,627 bytes.

The same trick doesn't always pay. On a 49,961,641-byte yellow taxi file,
lowering the threshold with the schema supplied raised the GET count from 7
to 19 and saved **zero bytes**. You can [reproduce both
comparisons](STUDY.md#reproduction).

![ClickHouse comparison showing skipped timestamp columns and six smaller GETs](docs/taxi.png)

A reader's own profile can explain operator timing and internal I/O
counters. seekdiff looks from the other side, at the HTTP requests that
reach the same endpoint whichever reader you run. It counts the bytes that
server socket writes accepted, so a client may have consumed fewer,
especially if it cancelled a response. There is no proxy or traffic
interception, and you don't need cloud credentials.

## Build

seekdiff builds on Linux and on macOS with Apple Silicon. You need a C++20
compiler, CMake 3.20+, Boost 1.81+ with JSON, and OpenSSL. The tests need
Python 3.9+ and nothing outside its standard library. The executable itself
has no Python, Arrow or database dependency.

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
mkdir -p fixtures/text runs
printf abcdefghij > fixtures/text/a
build/seekdiff record --root fixtures/text --output before.jsonl -- \
  sh -ec 'curl -fsS -r 0-5 "$SEEKDIFF_URL/a"'
build/seekdiff record --root fixtures/text --output after.jsonl -- \
  sh -ec 'curl -fsS -r 0-2 "$SEEKDIFF_URL/a"; curl -fsS -r 3-5 "$SEEKDIFF_URL/a"'
build/seekdiff inspect after.jsonl
build/seekdiff compare before.jsonl after.jsonl
build/seekdiff report after.jsonl -o runs/run.html
build/seekdiff report before.jsonl after.jsonl -o runs/comparison.html
build/seekdiff check --baseline before.jsonl --max-get-increase 10% after.jsonl
```

Open `runs/comparison.html` directly in a browser
(`open runs/comparison.html` on macOS or `xdg-open runs/comparison.html` on
Linux). Only the candidate has a boundary at byte 3, while coverage and
depth match. The file carries all of its data and code, including trace
basenames and fixture paths, so you can open it without a server, the
fixtures or a network connection.

- Drag on the map to filter requests, and switch between written prefixes
  and selected GET intervals. Click the offset interval to type exact
  values.
- Scroll to zoom and Shift-drag to pan, or focus the map and use +, − and
  the arrow keys. To zoom to the bytes a request wrote, select it and press
  Enter.
- Use `/` to filter. `c:1` isolates connection 1 within each run. By default
  each waterfall starts at its first matching request; clear **Align
  starts** to give both the same time origin. Start and end values always
  use each run's own clock.
- **All files** lists the changes per path, and **Run details** has the file
  hashes.

`record` starts an IPv4 loopback server on an available port and runs the
command after `--` directly, with `SEEKDIFF_URL` set to the base URL (no
trailing slash). You have to point the reader at that URL yourself, because
seekdiff can't see any other traffic. The child's output passes through and
recorder diagnostics go to stderr.

Write the trace somewhere outside the fixture tree. Recording refuses
symlink and hard-link targets. Traces and HTML reports replace their
destinations atomically with private files (mode 0600 or stricter), even if
the previous file was more widely readable. You can still get a trace from a
workload that failed.

For manual testing, `build/seekdiff serve fixtures/text` prints the URL and
serves until SIGINT or SIGTERM. Anyone who can reach the local port can read
the fixtures, so use a dedicated directory of files that are not sensitive
and will not change.

## CI checks

```sh
build/seekdiff check --baseline before.jsonl after.jsonl --json \
  --max-get-increase 1 --max-bytes-increase 0 --max-errors-increase 0
```

- Limits apply to run totals. An integer allows that many additional units,
  and an integer percentage allows an increase relative to the baseline.
  Landing exactly on a limit passes. If the baseline is zero, any increase
  fails a percentage limit. Every limit you set has to pass. To catch
  additional GETs that select a full response, use `--max-full-increase 0`.
  `build/seekdiff check -h` lists the rest.
- A path that only one run requested counts as zero in the other. "New" and
  "removed" refer to observed requests, so a removed file may simply have
  gone unread.
- A changed SHA-256 at a shared path blocks checks unless you specify
  `--allow-fixture-changes`. If one digest is missing, the path is
  unverified, and going from known to unknown or back also blocks the check.
  If both are unknown, give HTTP errors a limit of their own. Check the
  values your workload returns separately, above all when the layouts
  differ.
- The exit code is 0 for success, 1 for a failed limit and 2 for an error.
  Errors include incompatible traces, a failed workload in either comparison
  input, a check with different pacing settings and a check with an empty
  run. You can still look at a failed run with `inspect`. `record` passes on
  the child's own exit status, which may also be 1 or 2, or 128 + signal, so
  look at the recording status before you run `check`.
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

## Parquet demo

The examples are pinned to Python 3.12 and use
[uv](https://docs.astral.sh/uv/). You can run the small demo without
downloading a DuckDB extension.

```sh
uv venv --python 3.12 .venv
uv pip install -r examples/requirements.txt
mkdir -p runs
.venv/bin/python examples/fixtures.py --small
build/seekdiff record --root fixtures/small/original --output off.jsonl -- \
  .venv/bin/python examples/arrow_read.py small off
build/seekdiff record --root fixtures/small/original --output on.jsonl -- \
  .venv/bin/python examples/arrow_read.py small on
.venv/bin/python examples/parquet_index.py fixtures/small/original/data.parquet > fixtures/small.index.json
build/seekdiff report off.jsonl on.jsonl --parquet fixtures/small.index.json -o runs/parquet.html
build/seekdiff check --baseline off.jsonl --max-bytes-increase 10% on.jsonl
```

The check fails because bytes increased 93.8%. For the DuckDB examples,
install its matching httpfs extension once while you have network access.
After that you can run the standalone query, or regenerate all fixtures and
repeat each case three times.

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

The [investigation notes](STUDY.md) cover the taxi experiment, the
8,192-byte coalescing boundary, an Arrow version comparison and optional
`record --delay-ms N --rate-kib N` pacing.

## Benchmarks

`python3 bench/measure.py build/seekdiff` has a Python HTTP client send
10,000 sequential 4 KiB GETs on one connection to a temporary 1 MiB file. On
an M4 Pro (macOS arm64, Apple Clang 21 Release), five alternating trials
gave medians of 15,211 GET/s serving and 15,301 recording (−0.6% elapsed).
That difference is within run-to-run variation. The time includes client
work but not startup or final hashing. These command line figures are from 1
January 2027.

We also fed a 100,000-event recording (20.8 MB) to five fresh processes per
mode. Median JSON inspection took 99 ms, and comparing the trace with itself
(200,000 events) took 189 ms. Both were measured with a warm cache and
include CLI startup. Loopback timings cannot predict object-store latency.

`python3 bench/finalize.py build/seekdiff` records one HEAD and subtracts
trace elapsed time from process wall time. In two sets of five trials, the
median for a warm 128 MiB file was 46 ms above the empty control both times.
That covers final hashing and process overhead. File reads and trace writes
are still synchronous, so keep the fixture and trace on local storage.

### Offline report

The browser tests need Chrome and the example environment.

```sh
uv pip install --python .venv/bin/python playwright==1.66.1
.venv/bin/python tests/browser.py build/seekdiff
.venv/bin/python bench/browser.py build/seekdiff
```

These are medians of three runs on the same machine, in headless Chrome 159
at 1440×900. Each synthetic trace covers a single file larger than 2⁵⁴
bytes, with overlapping reads near both ends. Every sample opens a fresh
offline page.

| Events | HTML | Generate | Open | Zoom | Reset | Sort | Filter | Select | JS heap |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100,000 | 17.6 MB | 258 ms | 687 ms | 33 ms | 36 ms | 31 ms | 34 ms | 32 ms | 35.6 MiB |
| 250,000 | 44.3 MB | 603 ms | 1,563 ms | 32 ms | 51 ms | 65 ms | 36 ms | 33 ms | 87.1 MiB |

Open and interaction times include two animation frames after the navigation
or scripted action. The heap column is live JavaScript memory after an
explicit GC. Total browser memory, and the peak while loading, can be
substantially higher.
