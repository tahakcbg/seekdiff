import argparse
import hashlib
import json
from pathlib import Path

import pyarrow.parquet as pq


def index(path):
    before = path.stat()
    footer = pq.read_metadata(path)
    regions = [[0, 4, "Magic"]]
    for i in range(footer.num_row_groups):
        group = footer.row_group(i)
        for j in range(group.num_columns):
            chunk = group.column(j)
            if chunk.file_path:
                raise ValueError("external column chunks are unsupported")
            data = chunk.data_page_offset
            start = chunk.dictionary_page_offset if chunk.has_dictionary_page else data
            end = start + chunk.total_compressed_size
            label = f"RG {i} · {chunk.path_in_schema}"
            if start < data:
                regions.append([start, data, label + " · dictionary"])
            if data < end:
                regions.append([data, end, label + " · data"])
    with path.open("rb") as f:
        f.seek(-8, 2)
        length = int.from_bytes(f.read(4), "little")
        if f.read(4) != b"PAR1":
            raise ValueError("expected a plain Parquet footer")
        regions.append([before.st_size - length - 8, before.st_size, "Footer"])
        f.seek(0)
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    after = path.stat()
    if (before.st_ino, before.st_ctime_ns) != (after.st_ino, after.st_ctime_ns):
        raise ValueError("file changed while indexing")
    return dict(parquet=1, size=before.st_size, sha256=digest, regions=sorted(regions))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("path", type=Path)
    args = parser.parse_args()
    print(json.dumps(index(args.path), separators=(",", ":")))
