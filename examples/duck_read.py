import os
import sys

import duckdb

from fixtures import ROWS, SELECTED, reference


size = sys.argv[1]
url = os.environ["SEEKDIFF_URL"] + "/data.parquet"
with duckdb.connect(config={"threads": 1}) as db:
    db.execute("LOAD httpfs")
    actual = db.execute(
        "SELECT c0, c2, c4, c6 FROM read_parquet(?)", [url]
    ).fetch_arrow_table()
if not actual.equals(reference(ROWS[size]).select(SELECTED)):
    raise ValueError("projected values differ from reference")
