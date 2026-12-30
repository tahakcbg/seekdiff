import argparse
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq


SELECTED = ["c0", "c2", "c4", "c6"]
ROWS = {"small": 65536, "large": 1048576}


def reference(rows):
    rng = np.random.default_rng(4711)
    return pa.table({
        f"c{i}": rng.integers(0, 1_000_000, size=rows, dtype=np.int32)
        for i in range(8)
    })


def generate(size, layout):
    table = reference(ROWS[size])
    if layout == "grouped":
        table = table.select(SELECTED + ["c1", "c3", "c5", "c7"])
    folder = Path("fixtures") / size / layout
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / "data.parquet"
    pq.write_table(table, path, row_group_size=1024 if size == "small" else 32768,
                   compression=None, use_dictionary=False)
    print(path, path.stat().st_size)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--small", action="store_true", help="only generate the 65,536-row file")
    args = parser.parse_args()
    generate("small", "original")
    if not args.small:
        generate("large", "original")
        generate("large", "grouped")
