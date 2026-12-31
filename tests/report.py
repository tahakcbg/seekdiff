import json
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

    def test_metadata(self):
        index = self.base / "map.json"
        name = "</script><script>throw 1</script>"
        obj = dict(parquet=1, size=self.start+9, sha256=self.hash, regions=[[0, 1, name]])
        index.write_text(json.dumps(obj))
        args = [self.source, "--parquet", index, "-o", self.out]
        data = self.report(*args)
        self.assertEqual(data["indexes"][0]["regions"][0][-1], name)
        for invalid in [dict(sha256="b"*64), dict(size=3), dict(regions=[[0, 4, name], [1, 5, name]])]:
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
