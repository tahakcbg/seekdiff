import json
import random
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


BIN = sys.argv.pop(1)


class Report(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.out = self.base / "result.html"
        self.source = self.base / "test.jsonl"
        self.hash = "a" * 64
        self.start = 2**63 - 10
        self.rows = [
            dict(seekdiff=1, policy="single-range-v1"),
            dict(request=1, connection=2**53+1, path="/a", method="GET",
                 range=f"bytes={self.start}-", status=206, offset=self.start,
                 length=9, written=4, complete=False, start_ns=self.start, end_ns=self.start+1),
            dict(end=True, requests=1, elapsed_ns=self.start+2, exit=7,
                 files={"/a": dict(size=self.start+9, sha256=self.hash)})]
        self.save()

    def save(self):
        self.source.write_text("".join(json.dumps(r)+"\n" for r in self.rows))

    def report(self, *args, expected=0):
        p = subprocess.run([BIN, "report", *args], capture_output=True, text=True)
        self.assertEqual(p.returncode, expected, p.stderr)
        if expected:
            return
        html = self.out.read_text()
        self.assertIn("default-src 'none'", html)
        data = html.split('id="data">')[1].split("</script>")[0]
        self.assertNotIn("<", data)
        return json.loads(data)

    def test_exact(self):
        result = self.report(self.source, "-o", self.out)
        run = result["runs"][0]
        self.assertEqual(run["info"]["exit"], 7)
        self.assertEqual(run["events"][0][6:9], list(map(str, [2**53+1, self.start, self.start+1])))
        self.assertEqual(result["coverage"], [["/a", [str(self.start), str(self.start+4), 1, 0]]])
        self.assertEqual(run["info"]["totals"]["bytes"], "4")
        result = self.report(self.source, self.source, "--output", self.out)
        self.assertEqual(result["coverage"][0][1][2:], [1, 1])

    def test_timing_and_depth(self):
        rng = random.Random(641)
        events = []
        hits = [0] * 512
        active = [0] * 200
        for i in range(500):
            start = i // 4
            end = start + rng.randrange(50)
            off = rng.randrange(512)
            limit = rng.randrange(off+1, 513)
            written = rng.randrange(limit-off+1)
            for t in range(start, end):
                active[t] += 1
            for x in range(off, off+written):
                hits[x] += 1
            events.append(dict(request=i+1, connection=i+1, start_ns=start, end_ns=end,
                               path="/a", method="GET", status=206, offset=off,
                               range=f"bytes={off}-{limit-1}", length=limit-off, written=written,
                               complete=written == limit-off))
        footer = dict(end=True, requests=len(events), elapsed_ns=200, exit=0,
                      files={"/a": dict(size=512, sha256=self.hash)})
        self.rows = [self.rows[0], *sorted(events, key=lambda e: e["end_ns"]), footer]
        self.save()
        report = self.report(self.source, self.source, "-o", self.out)
        m = report["runs"][0]["info"]["totals"]
        self.assertEqual(int(m["peak"]), max(active))
        self.assertEqual(int(m["bytes"]), sum(hits))
        self.assertEqual(int(m["unique"]), sum(bool(n) for n in hits))
        observed = [0] * 512
        for first, last, left, right in report["coverage"][0][1:]:
            self.assertEqual(left, right)
            for pos in range(int(first), int(last)):
                observed[pos] = left
        self.assertEqual(hits, observed)

    def test_metadata(self):
        index = self.base / "map.json"
        name = "</script><script>throw 1</script>"
        obj = dict(parquet=1, size=self.start+9, sha256=self.hash, regions=[[0, 1, name]])
        index.write_text(json.dumps(obj))
        args = [self.source, "--parquet", index, "-o", self.out]
        data = self.report(*args)
        self.assertEqual(data["indexes"][0]["regions"][0][-1], name)
        for digest in ["A"*64, "aA"*32]:
            self.rows[-1]["files"]["/a"]["sha256"] = digest
            self.save()
            index.write_text(json.dumps(obj | dict(sha256=digest.swapcase())))
            data = self.report(*args)
            self.assertEqual(data["indexes"][0]["hash"], self.hash)
            self.assertEqual(data["runs"][0]["info"]["files"][0]["hash"], self.hash)
        for invalid in [dict(sha256="Z"*64), dict(sha256="b"*64), dict(size=3), dict(regions=[[0, 4, name], [1, 5, name]])]:
            index.write_text(json.dumps(obj | invalid))
            self.report(*args, expected=2)

    def test_atomic(self):
        self.out.write_text("previous")
        self.report(self.source, "-o", self.source, expected=2)
        self.report(self.source, expected=2)
        self.rows[1]["written"] = 10
        self.save()
        self.report(self.source, "-o", self.out, expected=2)
        self.assertEqual(self.out.read_text(), "previous")


if __name__ == "__main__":
    unittest.main()
