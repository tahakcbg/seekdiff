import argparse
import hashlib
import json
from pathlib import Path


def generate(path, count, files):
    size = 2**54 + 123
    with path.open("w") as out:
        def emit(**fields):
            print(json.dumps(fields, separators=(",", ":")), file=out)

        emit(seekdiff=1, policy="single-range-v1")
        names = [f"/part-{i:04d}.bin" for i in range(min(count, files))]
        for i in range(count):
            offset = (i * 7919 % count) * 4096
            if i % 2:
                offset = size - offset - 65536
            start = 2**54 + i * 1000
            length = 4096 * (1 + i % 16)
            emit(request=i+1, connection=i % 8+1, path=names[i % files], method="GET",
                 range=f"bytes={offset}-{offset+length-1}", status=206,
                 offset=offset, length=length, written=length, complete=True,
                 start_ns=start, end_ns=start+7500)
        emit(end=True, requests=count, elapsed_ns=2**54+count*1000+7500, exit=0,
             files={n: dict(size=size, sha256=hashlib.sha256(n.encode()).hexdigest()) for n in names})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Generate synthetic stress traces with dummy identities")
    parser.add_argument("path", type=Path)
    parser.add_argument("count", type=int)
    parser.add_argument("--files", type=int, default=1)
    args = parser.parse_args()
    generate(args.path, args.count, args.files)
