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
with max_threads=1, although its background I/O can still overlap. The
numbers compare these access paths and should not be read as a ranking of
the engines.

## Removing reads in ClickHouse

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

With the explicit schema, the full response and one tail read disappeared.
Lowering the threshold also split the broad range into five smaller reads.
You can see this in the comparison below, where the candidate skips both
timestamp chunks. The remaining 9,656 repeated bytes are the payment_type
chunk inside the tail read.

The trace measures server writes, so it cannot tell us how much of a full
response the reader used. The smaller transfer also costs two more GETs than
the defaults, which may matter on a higher-latency path.

## Does sorting help?

We rewrote all 20 columns to Snappy Parquet in groups of 4,096 rows, first
in source order and then sorted by pickup zone. The narrow projection with
PULocationID = 74 returned 12,141 rows. Going by min/max statistics, all 14
groups qualify in source order, and only groups 3 to 6 after sorting.

| Reader | Original GETs → sorted | Original bytes → sorted |
| --- | ---: | ---: |
| DuckDB | 58 → 18 | 205,561 → 76,235 |
| Arrow dataset reader | 30 → 10 | 241,069 → 95,251 |
| ClickHouse, inferred schema | 4 → 4 | 3,495,469 → 2,308,124 |

Sorting also changed the file size, from 1,633,654 to 1,611,669 bytes, and
offsets in the two layouts do not correspond logically. To check the
results, we read the full columns of the original file locally, filtered
them in Python and compared every result with that as a sorted multiset of
tuples. The values, nulls and multiplicity have to match, while row order
and types may differ.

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

### Version control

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
and NumPy 2.3.5. GET and byte counts were stable over three trials, apart
from the separately timed five-trial pacing experiment, and each run had one
HEAD.

The script downloads [one TLC
file](https://d37ci6vzurychx.cloudfront.net/trip-data/green_tripdata_2024-01.parquet)
and verifies its SHA-256,
`1512a953bed564ac68dcb622827424dfb4f68ad93c2a4572e50ef6ab0b09c1ad`. It
writes the fixtures locally. The repository contains no TLC data.

After the [build](README.md#build), run this from the repository root.

```sh
uv venv --python 3.12 .venv
uv pip install -r examples/requirements.txt
.venv/bin/python -c 'import duckdb; duckdb.sql("INSTALL httpfs")'
uv venv --python 3.12 build/ch
uv pip install --python build/ch/bin/python chdb==4.6.0 chdb-core==26.12.0 pyarrow==25.0.1 numpy==2.3.5 pandas==3.1.2
uv venv --python 3.12 build/v23
uv pip install --python build/v23/bin/python pyarrow==23.0.1 numpy==2.3.5
.venv/bin/python examples/investigate.py build/seekdiff readers --clickhouse-python build/ch/bin/python
.venv/bin/python examples/investigate.py build/seekdiff threshold
.venv/bin/python examples/investigate.py build/seekdiff versions --older-python build/v23/bin/python
.venv/bin/python examples/investigate.py build/seekdiff pacing --repeat 5
```

Each run under `runs/study` has a manifest with its reader, settings, trial,
source, fixture identity, trace hash, serving policy, row count and totals.
To skip ClickHouse, leave out its environment and flag.

```sh
cd runs/study
../../build/seekdiff report source-narrow-clickhouse-default-1.jsonl source-narrow-clickhouse-both-1.jsonl --parquet source.index.json -o taxi.html
../../build/seekdiff report original-zone74-duck-default-1.jsonl sorted-zone74-duck-default-1.jsonl --parquet original.index.json --parquet sorted.index.json -o layout.html
../../build/seekdiff report gap-8192-gap-arrow-default_old-1.jsonl gap-8192-gap-arrow-default_new-1.jsonl --parquet gap-8192.index.json -o upgrade.html
```
