# seekdiff trace v1

A trace is UTF-8 JSON Lines, with one object per line in the order the
requests completed. Integers are exact, nonnegative and at most 2^63−1. The
header identifies the format and server policy. If the end record is
missing, the trace is unusable.

```jsonl
{"seekdiff":1,"policy":"single-range-v1"}
{"request":1,"connection":1,"path":"/a","method":"GET","range":"bytes=1-","status":206,"offset":1,"length":2,"written":2,"complete":true,"start_ns":100,"end_ns":200}
{"end":true,"requests":1,"elapsed_ns":300,"exit":0,"files":{"/a":{"size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}}}
```

- There is one request per parsed header. IDs start at 1 in dispatch order,
  and connection IDs identify TCP sessions within one run. If the parser
  fails before dispatch, no event is written. Paths are relative to the
  root, use canonical percent escapes and omit queries. A rejected path
  becomes an empty string. Methods outside GET and HEAD are grouped as
  OTHER.
- `range` preserves the byte syntax, including open and suffix forms, and is
  empty if the header was absent. Invalid or unsupported values are
  classified and never logged verbatim. The trace holds no other request
  headers, and neither the command line nor the environment.
- Status and [offset, offset + length) describe the planned response. HEAD
  selects the full representation on 200 but sends zero body bytes, and 304
  and errors select zero bytes. A complete response has finished its header
  and every required body write. An interruption can come as early as the
  header.
- `written` counts only body bytes reported by socket writes, including
  partial progress on error, and the client may consume fewer. Coverage uses
  [offset, offset + written) per path, including interrupted prefixes.
  Unique bytes count positions seen at least once, and repeated bytes are
  written minus unique. Read depth counts all visits to a position.
- Times are monotonic nanoseconds from run start. Service spans [start_ns,
  end_ns) run from header dispatch through the final write or failure. Peak
  concurrency counts overlapping spans and ignores idle connections. Elapsed
  time includes workload startup and shutdown but excludes final fixture
  fingerprinting.
- The footer gives the child exit code (128 + signal for signal death) and
  the SHA-256 of each opened regular fixture, so the fixtures must not
  change during a run. Digests are written as 64 lowercase hex digits.
  Readers accept either case, even mixed, but URL percent escapes still use
  uppercase hex.
- When both runs requested a path, `same` requires matching digests and
  sizes. If either fingerprint is missing, the result is `unverified`, even
  if both requests returned 404. The HTML report hides the delta track for
  changed or unverified files until you select **Compare physical offsets**.

## Serving policy

The server answers GET and HEAD over HTTP/1.0 and HTTP/1.1. Its root has to
be a real directory. Requests for sockets, FIFOs, directories and symlinks
return 404, and encoded separators, dot components and control characters
are rejected. Each path component is pinned with directory descriptors and
`openat` with `O_NOFOLLOW`.

Names are case-sensitive in the trace even on a case-insensitive volume.
Coverage is counted by path, so use consistent names and avoid hard links.

Following [RFC
9110](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.2.2),
preconditions run before Range. ETags derive from filesystem identity, size
and modification/change timestamps. Last-Modified supports date conditions,
but its one-second resolution is too coarse for strong If-Range validation,
so only an exact strong tag enables If-Range. HEAD ignores Range.

Unsatisfiable single byte ranges get 416 with `bytes */size`. Malformed,
unknown-unit and multi-range requests fall back to full responses. Other
methods get 405, request bodies are rejected, and expectations get 417. The
server does not implement TLS, multipart responses, directory listing,
redirects, authentication or cloud emulation.

One Asio event loop owns the connections, counters and trace output. Each
Beast session reads a header (16 KiB limit), then writes the response header
separately from 64 KiB body chunks. Up to 128 sessions run concurrently, and
further sockets are closed before dispatch. Header reads and each chunk
write have 30-second timeouts. Local file reads and trace writes are
synchronous, so a slow disk can delay every client. Keep traces on a
filesystem with room for the run.

Record launches a noninteractive workload in its own process group and
forwards SIGINT and SIGTERM. If the child is still running two seconds
later, it sends SIGKILL. When the direct child exits, sockets close and
outstanding write callbacks finish their accounting, so if your command
starts worker processes, have it wait for them. Standalone serve gives
active responses two seconds to drain.

Before it starts the workload, the recorder checks the resolved output
parent and its ancestors against the open fixture root. Don't move these
directories during a run. The workload runs with your permissions and can
modify files itself.

Recording streams events to a private temporary file beside the output, then
publishes it with an atomic rename and owner-only access. Reports work the
same way. At the end seekdiff scans each observed file once, including
sparse holes, and checks its metadata for changes. Up to four files are
hashed at a time. For large fixtures this extra I/O can take most of the
total runtime. Nothing is published if a hash is interrupted or a file turns
out to have changed.

The loader validates the schema, IDs, timing, lengths and selected ranges.
It sorts interval endpoints per path, sums coincident changes in depth and
compares the two sorted streams. Selection counts are computed separately.
This takes O(n log n) time and O(n) memory. If you process the JSON further,
make sure your tools keep its integers exact. A report cannot tell whether
two queries are equivalent, nor can it detect reader settings that produce
identical HTTP traffic.

## Scope and references

[Arrow
pre-buffering](https://arrow.apache.org/docs/python/generated/pyarrow.parquet.read_table.html)
can coalesce reads, and DuckDB's [httpfs
implementation](https://github.com/duckdb/duckdb-httpfs/blob/main/src/http/httpfs.cpp)
handles probes, ranges and fallback reads. GETs and bytes have separate
budgets because of reports like [row-group-dependent request
counts](https://github.com/duckdb/duckdb-httpfs/issues/172) and [range probe
failures](https://github.com/duckdb/duckdb-wasm/issues/2228). The examples
run native readers on loopback and do not reproduce S3 or browser behavior.

Other tools cover neighboring problems.
[ParquetScope](https://pypi.org/project/parquetscope/) links HTTP reads to
Parquet structure, [libCacheSim](https://github.com/cacheMon/libCacheSim)
simulates cache policies, and
[hyperfine](https://github.com/sharkdp/hyperfine) measures repeated command
runtimes. seekdiff runs any reader you give it against local fixtures and
checks its HTTP activity offline. It needs no file format parser and no
timing threshold.

## Optional response pacing

Without these options, the header and serving behavior stay as described
above. If you supply either one, both values are stored in the header, where
zero means disabled. Paced traces have their own policy name so that older
readers reject them.

```json
{"seekdiff":1,"policy":"paced-single-range-v1","delay_ms":2,"rate_kib":1024}
```

- `record --delay-ms N` waits N milliseconds before writing each response
  header, including HEAD and errors. It accepts 1 to 60,000.
- `--rate-kib N` limits body writes per connection to N KiB/s (1 to
  1,048,576). Before each chunk the session waits for its byte count divided
  by the configured rate, rounded up to a nanosecond. Chunks are at most 64
  KiB or one second of budget, whichever is smaller. A connection earns no
  credit while idle, and several connections together can exceed the rate.
  Timers yield to other sessions.
- Both waits are inside service spans. Timer scheduling, file access and
  socket backpressure can slow delivery further, and artificial service
  delay does not measure RTT. Compare warns about different settings. Check
  rejects a mismatch even when fixture changes are allowed.
- If the run is cancelled, any remaining members of the workload process
  group are killed when the direct child exits. Detached sessions are not
  covered.

## Offline report

CMake embeds the browser sources in the executable. While it validates the
trace, the C++ loader streams request fields to a temporary output. The
report is published only after the footers and metadata have been validated
and the same interval sweep that the CLI uses for differences has run,
including equal covered spans. HTML stores 64-bit values as decimal strings,
and JavaScript keeps them as BigInt until it needs final screen coordinates
or formatted labels. HTML tag openers in embedded data are escaped, labels
use text nodes, and the content security policy blocks remote resources.

The map bins coverage conservatively. A pixel shows each run's maximum
depth, on a logarithmic scale relative to the visible peak. The upper,
middle and lower difference stripes show new, shared and removed bytes
independently of each other. Purple means greater candidate depth above the
center and greater baseline depth below it. GET ticks mark planned
boundaries, and red marks interrupted prefixes. Tooltips distinguish an
exact byte from pixel peaks. The repeated filter includes any request
touching multiply written bytes.

By default the waterfall aligns each run at its first matching request.
Clear **Align starts** to see differences in startup time. Zero-length spans
use a one-pixel tick and others are at least two pixels wide, so read exact
nanoseconds in the inspector. Only the visible rows are rendered, but event
data and spans still take memory proportional to the input.

`--parquet INDEX.json` is repeatable. Generate an index for each distinct
fixture with `examples/parquet_index.py` (Python 3.11+). An index is used
only if its SHA-256 and size match a file in at least one input, and only
bounded, nonoverlapping regions are accepted. It labels row groups and
column chunks using dictionary and first-data offsets plus compressed sizes,
and identifies the serialized footer including its trailer.

These are physical extents. The index does not infer page boundaries,
padding, indexes or logical row equivalence, and some gaps may have no
label. A matching digest shows that this is the intended fixture. It does
not make the labels of an untrusted index trustworthy.
