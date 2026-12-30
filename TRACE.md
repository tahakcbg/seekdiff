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
  change during a run. Before you interpret offsets across runs, check that
  the content at the same path is the same.
