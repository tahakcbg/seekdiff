# Four GETs can describe very different reads

The January 2024 [NYC TLC green taxi
file](https://www.nyc.gov/site/tlc/about/tlc-trip-record-data.page) has
56,551 rows, one row group and 20 columns. We projected VendorID,
PULocationID, DOLocationID and payment_type with three readers, and each of
them took four GETs and one HEAD. The body bytes, however, differed by a
factor of 26 between the extremes.

| Reader | Narrow bytes | Wide GETs | Wide bytes |
| --- | ---: | ---: | ---: |
| DuckDB 1.4.4 | 112,939 | 4 | 463,641 |
| PyArrow 25.0.1 | 162,091 | 3 | 512,863 |
| ClickHouse 26.12.1.1 via chDB | 2,973,195 | 4 | 2,973,195 |

The wide projection adds nine numeric columns, listed in [the
script](examples/investigate.py). Every trial ran in a fresh process without
warming a reader cache, though we did not control the local OS caches. Arrow
used a seekable Python adapter, one I/O thread, no threaded decoding and
explicit pre-buffering. DuckDB used httpfs with one thread, with its
external file and HTTP metadata caches off. ClickHouse used the [URL table
function](https://clickhouse.com/docs/sql-reference/table-functions/url)
with `max_threads=1`, although its background I/O can still overlap.

All byte counts measure server writes, and we ran three trials per
configuration unless stated otherwise. The numbers apply to these access
paths and should not be read as a general ranking of the readers.

## What changed in ClickHouse?

The first trace shows a 1,362,284-byte full response, two 131,072-byte tail
reads and a range from byte 4 to 1,348,771 exclusive. To find out which of
these can be avoided, we changed two things independently: supplying the
four projected columns as a nullable schema, and lowering
`remote_read_min_bytes_for_seek` from 4,194,304 (queried from
system.settings) to 8,192.

| Schema | Seek setting | GETs | Written | Unique | Repeated |
| --- | ---: | ---: | ---: | ---: | ---: |
| Inferred | 4,194,304 | 4 | 2,973,195 | 1,362,284 | 1,610,911 |
| Explicit | 4,194,304 | 2 | 1,479,839 | 1,362,280 | 117,559 |
| Inferred | 8,192 | 8 | 1,720,983 | 1,362,284 | 358,699 |
| Explicit | 8,192 | 6 | 227,627 | 217,971 | 9,656 |

With an explicit schema, the full response and one tail read disappeared.
That fits the [URL
reader](https://github.com/chdb-io/chdb/blob/93a332f3b08a5c247e17ba9bcd12dd2a45ed3593/src/Storages/StorageURL.cpp#L2087-L2089),
which opens a separate input for schema inference. The trace alone cannot
tell us how much of the full response ClickHouse consumed.

At 8 KiB the broad scan split into five smaller reads. Most of the saving
comes from the two timestamp chunks that the query never asked for: they
explain 1,801,528 bytes of the 2,745,568-byte reduction (65.6%). Together
they occupy 900,764 bytes, and the baseline wrote them twice, once in the
full response and once in the scan. The candidate skipped both. Its 9,656
repeated bytes cover payment_type inside the tail probe. These counts sum
intersections with written prefixes, so they include dictionary pages and
exclude gaps between chunks.

### Why three adjacent GETs?

The candidate requested the following half-open ranges on three connections.
The split was the same in every trial. The overlap was not, because it
depends on scheduling, as does request order: all three were in flight
together in two of the original three trials. In the pictured one their
service spans overlapped for 31,584 ns.

| Offsets | Bytes | Contents |
| --- | ---: | --- |
| [910510, 910918) | 408 | PULocationID dictionary |
| [910918, 945545) | 34,627 | Pickup data, 67-byte gap, dropoff dictionary |
| [945545, 991717) | 46,172 | DOLocationID data |

The tested chDB build reports Git commit `93a332f3`. Its Parquet V3 reader
[registers dictionary pages
separately](https://github.com/chdb-io/chdb/blob/93a332f3b08a5c247e17ba9bcd12dd2a45ed3593/src/Processors/Formats/Impl/Parquet/Reader.cpp#L2029-L2058).
The seek setting also sets a [task extension
limit](https://github.com/chdb-io/chdb/blob/93a332f3b08a5c247e17ba9bcd12dd2a45ed3593/src/Processors/Formats/Impl/ParquetV3BlockInputFormat.cpp#L177-L181)
of four times its value. When it extends to the right, the
[prefetcher](https://github.com/chdb-io/chdb/blob/93a332f3b08a5c247e17ba9bcd12dd2a45ed3593/src/Processors/Formats/Impl/Parquet/Prefetcher.cpp#L594-L610)
compares that limit with the distance from the initial range's end to the
next range's end, and stops if the two are equal. An individual range can
still be longer than the limit.

If that reading of the code is right, there should be three boundaries.
Extending the 408-byte dictionary through the pickup data requires more than
34,123 bytes, through the next dictionary more than 34,627, and through both
chunks more than 80,799. We varied only the seek setting and saw each
transition where we expected it, in three trials.

| Seek setting in bytes | GET lengths in offset order within [910510, 991717) |
| ---: | --- |
| 8,192 or 8,530 | 408 + 34,627 + 46,172 |
| 8,531 or 8,656 | 34,531 + 437 + 46,172 |
| 8,657 or 20,199 | 35,035 + 46,172 |
| 20,200 | 81,207 |

Separate [random
reads](https://github.com/chdb-io/chdb/blob/93a332f3b08a5c247e17ba9bcd12dd2a45ed3593/src/Processors/Formats/Impl/Parquet/Prefetcher.cpp#L142-L155)
can overlap even with one query thread. The server sees connection IDs and
service spans, but has no way to identify the client's worker threads.

## Does the result hold on a larger file?

The January 2024 yellow taxi file has 2,964,624 rows in three row groups and
takes up 49,961,641 bytes. We ran two sets of three trials per configuration
on each yellow layout, so the ranges below are minima and maxima over all
six. Every run issued one HEAD in addition to the GETs.

| Schema | Seek bytes | GETs | Total body bytes | Body bytes in 206 responses |
| --- | ---: | ---: | ---: | ---: |
| Inferred | 4,194,304 | 9 | 8,913,144 to 10,566,732 | 6,817,292 |
| Explicit | 4,194,304 | 7 | 6,317,676 | 6,317,676 |
| Inferred | 8,192 | 21 | 8,913,144 to 10,837,276 | 6,817,292 |
| Explicit | 8,192 | 19 | 6,317,676 | 6,317,676 |

**Lowering the threshold saved no range bytes.** In each group the gap
between VendorID and PULocationID was already more than 9 million bytes, so
both settings skipped it. The smaller setting only split the same coverage
across 12 more GETs. With an explicit schema, peak overlap also rose from
three to four or five requests. For both DuckDB and Arrow, the server wrote
5,883,596 bytes across seven GETs.

Every inferred-schema run had one interrupted 200 response, of which the
server wrote between 2,095,852 and 4,019,984 bytes. That is where the
variability on the original file comes from. Inference also added one
499,616-byte tail read, consistent with the [adaptive footer
probe](https://github.com/chdb-io/chdb/blob/93a332f3b08a5c247e17ba9bcd12dd2a45ed3593/src/Processors/Formats/Impl/Parquet/Reader.cpp#L404-L415)
of 1% of file size, bounded between 128 KiB and 2 MiB.

### Selective read

The source has no min/max statistics for the pickup zone, so a reader cannot
skip groups by it. We sorted all columns by PULocationID and wrote a
separate 69,692,802-byte Snappy file in 12 groups of up to 262,144 rows. In
that file only group 1 (zero-based) could contain zone 74, and the predicate
returned 6,144 rows. Both columns of the comparison below use this file.

| ClickHouse schema | Seek bytes | All rows, GETs / bytes | Zone 74, GETs / bytes |
| --- | ---: | ---: | ---: |
| Inferred | 4,194,304 | 24 to 25 / 10,646,134 to 13,808,962 | 5 / 3,793,594 to 5,741,366 |
| Explicit | 4,194,304 | 22 to 23 / 7,853,354 to 9,237,249 | 3 / 1,065,518 |
| Inferred | 8,192 | 61 / 7,693,192 to 10,236,796 | 8 / 3,858,298 to 5,956,750 |
| Explicit | 8,192 | 59 / 4,900,412 | 6 / 1,065,518 |

With the schema supplied and the default threshold, the filtered trace has
one 696,928-byte tail and two ranges within group 1.

One unfiltered run took 22 GETs instead of 23 with the same explicit schema,
threshold and file. It combined two requests across [54160148, 55544043),
which added 1,383,895 written bytes (+17.6%). All responses completed. We
can see the gap in the trace, but not why the reader merged those ranges in
just one trial. Repeat the baseline a few times before you set a tight CI
budget.

## Green taxi row-group reads

We rewrote all 20 columns to Snappy Parquet in groups of 4,096 rows, first
in source order and then sorted by pickup zone. The narrow projection with
PULocationID = 74 returned 12,141 rows. Going by min/max statistics, all 14
groups qualify in source order, and only groups 3 to 6 after sorting.

| Reader | Original GETs → sorted | Original bytes → sorted |
| --- | ---: | ---: |
| DuckDB | 58 → 18 | 205,561 → 76,235 |
| Arrow dataset reader | 30 → 10 | 241,069 → 95,251 |
| ClickHouse, inferred schema | 4 → 4 | 3,495,469 → 2,308,124 |

If you only count GETs, ClickHouse seems to gain nothing from pruning. In
fact its scan shrank from 1,599,671 to 434,311 bytes, but the sorted run
still wrote a full file and two 131,072-byte tails. Supplying the schema
removed the full response and one tail on each layout, and the sorted total
fell to 565,383 bytes.

On the sorted file, DuckDB fetched adjacent pickup and dropoff chunks
separately for every qualifying group. For group 3 the ranges were [419381,
419506) and [419506, 424352). When we removed the filter, they merged into
[419381, 424352). This agrees with DuckDB 1.4.4's [filter-dependent lazy
fetching](https://github.com/duckdb/duckdb/blob/6ddac802ffa9bcfbcc3f5f0d71de5dff9b0bc250/extension/parquet/parquet_reader.cpp#L1340-L1372):
a reader that fetches the other columns on demand can skip them when the
filter rejects every row.

Sorting also changed the file size, from 1,633,654 to 1,611,669 bytes, so
the same offset may refer to different logical data in the two layouts.

To check the results, we compared the full multiset of projected rows from
both taxi files with a local read of the original and applied the predicate
independently in Python. The green check compares tuples including nulls.
For yellow we first verified that all four columns contain non-null
integers, then compared lexicographically sorted NumPy arrays. Either way
the values and their multiplicity have to match, while the order of the
results may differ.

## One extra byte between chunks

A separate uncompressed fixture holds 32 groups of 128 rows, in which two
int32 columns surround a binary column that we never select. It has no
dictionaries or statistics. We changed only the binary payload, so the
selected values stayed the same, and verified every physical gap from the
Parquet metadata.

| Gap per group | GETs with pre-buffering | Body bytes |
| --- | ---: | ---: |
| 4,096 | 2 | 231,232 |
| 8,191 | 2 | 362,272 |
| 8,192 | 2 | 362,304 |
| 8,193 | 34 | 100,160 |
| 16,384 | 34 | 100,160 |

Without pre-buffering each case took 65 GETs and 100,160 bytes. The [25.0.1
cache
constants](https://github.com/apache/arrow/blob/beccec0d0c451b7aa3e4530416ac431b3c035c69/cpp/src/arrow/io/caching.h#L112-L113)
allow an 8,192-byte hole and a 32 MiB combined read, and the
[combiner](https://github.com/apache/arrow/blob/beccec0d0c451b7aa3e4530416ac431b3c035c69/cpp/src/arrow/io/interfaces.cc#L507-L518)
splits only when the gap **exceeds** the limit. At 8,192 the second GET
therefore bridges all 32 gaps and adds exactly 262,144 bytes. At 8,193,
adjacent columns across group boundaries still combine, which gives 33 data
GETs plus the footer GET.

The first GET fetched [237095, 302631). The coalesced data GET fetched [4,
296772), so 59,677 bytes of the probe were read twice. Arrow [reads the
footer](https://github.com/apache/arrow/blob/beccec0d0c451b7aa3e4530416ac431b3c035c69/cpp/src/parquet/file_reader.cc#L440-L454)
separately and [creates a new cache for
pre-buffering](https://github.com/apache/arrow/blob/beccec0d0c451b7aa3e4530416ac431b3c035c69/cpp/src/parquet/file_reader.cc#L378-L404).
The overlap is with the probe, which extends beyond the serialized footer.

### PyArrow versions

With the pre_buffer argument omitted, ParquetFile in PyArrow 23.0.1 made 65
GETs (100,160 bytes) on the 8,192-byte fixture, and in 25.0.1 it made 2
(362,304 bytes). On the taxi projection the defaults went from 5 GETs and
162,024 bytes to 4 GETs and 162,091 bytes. Both differences vanished once we
set the option explicitly in both versions, which agrees with [Arrow issue
49923](https://github.com/apache/arrow/issues/49923) and [the default
change](https://github.com/apache/arrow/pull/49924). With the same setting
we found no regression in these cases.

### Controlled service time

On the 8,192-byte fixture the two strategies trade 63 requests for 256 KiB.
We added an artificial delay of 2 ms per response and ran five trials. The
table shows the median window from first header dispatch to final server
write, including gaps between requests.

| Per-connection ceiling | Pre-buffer off | Pre-buffer on |
| --- | ---: | ---: |
| 1 MiB/s | 269.0 ms | 360.9 ms |
| 16 MiB/s | 167.7 ms | 32.7 ms |

At 1 MiB/s the extra payload alone needs 250 ms of pacing, against 15.6 ms
at 16 MiB/s. The nominal delay saved is 126 ms in both cases. This is a
single-connection model, and it leaves out real RTT, contention and service
variability. See [pacing semantics](TRACE.md#optional-response-pacing).

## Reproduction

We used an Apple M4 Pro with macOS arm64, a Release build, Python 3.12.13
and NumPy 2.3.5. The script verifies the SHA-256 of each download and
rechecks cached files. The repository contains no TLC data.

- [Green](https://d37ci6vzurychx.cloudfront.net/trip-data/green_tripdata_2024-01.parquet)
  `1512a953bed564ac68dcb622827424dfb4f68ad93c2a4572e50ef6ab0b09c1ad`
- [Yellow](https://d37ci6vzurychx.cloudfront.net/trip-data/yellow_tripdata_2024-01.parquet)
  `c4d59da7bbc8abaeeeb1727947ee93d9891a71acb42854bd80db1571b2030510`

After the [build](README.md#build), run this from the repository root.

```sh
uv venv --python 3.12 .venv
uv pip install -r examples/requirements.txt
.venv/bin/python -c 'import duckdb; duckdb.sql("INSTALL httpfs")'
uv venv --python 3.12 build/ch
uv pip install --python build/ch/bin/python chdb==4.6.0 chdb-core==26.12.0 pyarrow==25.0.1 numpy==2.3.5 pandas==3.1.2
.venv/bin/python examples/investigate.py build/seekdiff readers --clickhouse-python build/ch/bin/python
build/seekdiff report runs/study/source-narrow-clickhouse-default-1.jsonl runs/study/source-narrow-clickhouse-both-1.jsonl --parquet runs/study/source.index.json -o runs/taxi.html
```

Open `runs/taxi.html` to see the comparison from the README. The next
commands run the additional controls, the larger fixture and the version
tests.

```sh
uv venv --python 3.12 build/v23
uv pip install --python build/v23/bin/python pyarrow==23.0.1 numpy==2.3.5
.venv/bin/python examples/investigate.py build/seekdiff boundaries --clickhouse-python build/ch/bin/python
.venv/bin/python examples/investigate.py build/seekdiff yellow --clickhouse-python build/ch/bin/python
.venv/bin/python examples/investigate.py build/seekdiff threshold
.venv/bin/python examples/investigate.py build/seekdiff versions --older-python build/v23/bin/python
.venv/bin/python examples/investigate.py build/seekdiff pacing --repeat 5
```

Each run under `runs/study` has a manifest with its reader, settings, trial,
source, fixture identity, trace hash, serving policy, row count and totals.
The boundaries and yellow cases need the ClickHouse environment. To collect
six yellow trials in one directory, add `--repeat 6`. If you reuse a case
and trial number, the new recording replaces the old one.

```sh
cd runs/study
../../build/seekdiff report yellow-narrow-clickhouse-schema-1.jsonl yellow-narrow-clickhouse-both-1.jsonl --parquet yellow.index.json -o yellow.html
../../build/seekdiff report original-zone74-duck-default-1.jsonl sorted-zone74-duck-default-1.jsonl --parquet original.index.json --parquet sorted.index.json -o layout.html
../../build/seekdiff report gap-8192-gap-arrow-default_old-1.jsonl gap-8192-gap-arrow-default_new-1.jsonl --parquet gap-8192.index.json -o upgrade.html
```
