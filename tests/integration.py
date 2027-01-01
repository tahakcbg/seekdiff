import concurrent.futures
import hashlib
import http.client
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.parse import urlsplit


BIN = sys.argv.pop(1)
DATA = b"abcdefghij"
BIG = 2**32 + 100


def command(*args, expected=0):
    p = subprocess.run([BIN, *args], capture_output=True, text=True, timeout=20)
    if p.returncode != expected:
        raise AssertionError((p.args, p.returncode, p.stdout, p.stderr))
    return p.stdout


def connection(url):
    return http.client.HTTPConnection(urlsplit(url).netloc, timeout=5)


def request(c, method="GET", path="/a", **headers):
    c.request(method, path, headers=headers)
    r = c.getresponse()
    return r.status, r.headers, r.read()


def workload(mode):
    url = os.environ["SEEKDIFF_URL"]

    def read(i):
        c = connection(url)
        start = i % 6
        code, headers, data = request(c, Range=f"bytes={start}-{start + 4}")
        c.close()
        if code != 206 or data != DATA[start:start + 5]:
            raise ValueError("bad concurrent read")

    c = connection(url)
    if mode == "parallel":
        with concurrent.futures.ThreadPoolExecutor(12) as pool:
            list(pool.map(read, range(120)))
    elif mode == "reset":
        c.request("GET", "/medium")
        response = c.getresponse()
        response.read(512)
        second = connection(url)
        request(second, "HEAD")
        second.close()
        response.close()
        c.close()
    elif mode == "twice":
        request(c)
        request(c)
    elif mode == "head":
        request(c, "HEAD")
    elif mode == "special":
        for path in ["/socket", "/pipe", "/directory", "/a"]:
            request(c, path=path)
    elif mode == "missing":
        request(c, path="/gone")
    elif mode == "other":
        request(c, path="/b")
    elif mode == "fail":
        sys.exit(7)
    elif mode == "wait":
        print("ready", flush=True)
        signal.pause()
    elif mode != "empty":
        request(c, "HEAD", "/a?key=secret", Authorization="secret")
        if mode == "split":
            request(c, Range="bytes=0-2")
            request(c, Range="bytes=3-5")
        else:
            request(c, Range="bytes=0-5")
        if mode == "after":
            request(c, Range="bytes=3-")
            request(c, path="/b")
    c.close()


class Integration(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "root"
        self.root.mkdir()
        (self.root / "a").write_bytes(DATA)
        (self.root / "b").write_bytes(b"hi")
        (self.root / "empty").touch()

    def record_args(self, mode):
        return [BIN, "record", "--root", self.root, "--output", self.base / mode,
                "--", sys.executable, __file__, "child", mode]

    def record(self, mode, expected=0):
        command(*self.record_args(mode)[1:], expected=expected)
        return self.base / mode

    def serve(self):
        p = subprocess.Popen([BIN, "serve", self.root], stdout=subprocess.PIPE, text=True)

        def shutdown():
            p.terminate()
            self.assertEqual(p.wait(timeout=4), 0)
            p.stdout.close()

        self.server = p
        self.addCleanup(shutdown)
        url = p.stdout.readline().strip()
        self.assertTrue(url.startswith("http://127.0.0.1:"))
        c = connection(url)
        self.addCleanup(c.close)
        return c

    def test_http(self):
        c = self.serve()
        status, h, data = request(c, "HEAD", Range="bytes=1-3")
        self.assertEqual((status, h["Content-Length"], data), (200, "10", b""))
        sock = c.sock
        self.assertEqual(h["Accept-Ranges"], "bytes")
        for value, expected, body, content in [
            ("bytes=0-0", 206, b"a", "bytes 0-0/10"),
            ("bytes=7-", 206, b"hij", "bytes 7-9/10"),
            ("bytes=-2", 206, b"ij", "bytes 8-9/10"),
            ("bytes=7-999999999999999999999", 206, b"hij", "bytes 7-9/10"),
            ("bytes=10-", 416, b"", "bytes */10"),
            ("bytes=-0", 416, b"", "bytes */10"),
            ("bytes=1-2,5-6", 200, DATA, None),
            ("bytes=5-3", 200, DATA, None),
            ("broken", 200, DATA, None),
        ]:
            code, fields, got = request(c, Range=value)
            self.assertEqual((code, got, fields["Content-Range"]), (expected, body, content))
            self.assertEqual(int(fields["Content-Length"]), len(body))
            self.assertIs(c.sock, sock)
        self.assertEqual(request(c, path="/empty")[2], b"")
        self.assertEqual(request(c, path="/empty", Range="bytes=-1")[0], 416)
        self.assertEqual(request(c, "POST")[0], 405)
        self.assertEqual(request(c, path="/absent")[0], 404)
        self.assertEqual(request(c, "GET", **{"Content-Length": "1"})[0], 400)

    def test_validators(self):
        c = self.serve()
        _, fields, _ = request(c)
        tag, modified = fields["ETag"], fields["Last-Modified"]
        for headers, code in [
            ({"If-Match": '"other"'}, 412),
            ({"If-Match": "W/" + tag}, 412),
            ({"If-None-Match": '"other", W/' + tag}, 304),
            ({"If-None-Match": "*"}, 304),
            ({"If-Range": tag}, 206),
            ({"If-Range": "W/" + tag}, 200),
            ({"If-Range": '"other"'}, 200),
            ({"If-Modified-Since": modified}, 304),
            ({"If-Unmodified-Since": "Sun, 06 Nov 1994 08:49:37 GMT"}, 412),
            ({"If-None-Match": '"other"', "If-Modified-Since": modified}, 206),
        ]:
            self.assertEqual(request(c, Range="bytes=0-1", **headers)[0], code, headers)

    def test_paths_and_parser(self):
        (self.base / "private").write_bytes(b"secret")
        (self.root / "outside").symlink_to(self.base)
        (self.root / "link").symlink_to(self.base / "private")
        (self.root / "a b").write_bytes(b"space")
        c = self.serve()
        for path in ("/../private", "/%2e%2E/private", "/link", "/outside/private",
                     "/%2fprivate", "/a%00", "/a%5Cb", "//a", "/%"):
            self.assertIn(request(c, path=path)[0], (400, 404))
        self.assertEqual(request(c, path="/a%20b?q=x")[2], b"space")
        with socket.create_connection((c.host, c.port), timeout=3) as s:
            s.sendall(b"GET / HTTP/1.1\r\nbad header\r\n\r\n")
            self.assertIn(b"400", s.recv(4096))

    def test_drain(self):
        size = 8 * 1024**2
        with (self.root / "medium").open("wb") as f:
            f.truncate(size)
        c = self.serve()
        c.request("GET", "/medium")
        response = c.getresponse()
        self.server.terminate()
        self.assertEqual(len(response.read()), size)
        self.assertEqual(self.server.wait(timeout=4), 0)

    def test_mutation(self):
        trace = self.base / "output"
        trace.write_text("previous")
        command("record", "--root", self.root, "--output", trace, "--", sys.executable,
                "-c", "import http.client,sys,os; "
                "c=http.client.HTTPConnection(os.environ['SEEKDIFF_URL'].split('//')[1]); "
                "c.request('GET','/a'); c.getresponse().read(); "
                "open(sys.argv[1], 'wb').write(b'changed')", self.root / "a", expected=2)
        self.assertEqual(trace.read_text(), "previous")
        self.assertFalse(list(self.base.glob("output.*")))

    def test_sparse(self):
        with (self.root / "large").open("wb") as f:
            f.seek(BIG)
            f.write(b"end")
        c = self.serve()
        status, fields, data = request(c, path="/large", Range=f"bytes={BIG}-")
        self.assertEqual((status, data), (206, b"end"))
        self.assertEqual(fields["Content-Range"], f"bytes {BIG}-{BIG+2}/{BIG+3}")

    def test_parallel(self):
        trace = self.record("parallel")
        totals = json.loads(command("inspect", trace, "--json"))["totals"]
        self.assertEqual((totals["get"], totals["bytes"], totals["unique"]), (120, 600, 10))
        self.assertEqual(totals["connections"], 120)

    def test_reset(self):
        with (self.root / "medium").open("wb") as f:
            f.truncate(32 * 1024**2)
        trace = self.record("reset")
        event = next(r for r in map(json.loads, trace.read_text().splitlines())
                     if r.get("path") == "/medium")
        self.assertFalse(event["complete"])
        self.assertLess(event["written"], event["length"])
        totals = json.loads(command("inspect", trace, "--json"))["totals"]
        self.assertEqual(totals["peak"], 2)
        self.assertEqual(totals["interrupted"], 1)
        self.assertEqual(totals["unique"], event["written"])

    def test_compare_and_check(self):
        a, b = self.record("before"), self.record("after")
        self.assertNotIn("secret", a.read_text())
        result = json.loads(command("compare", a, b, "--json"))
        self.assertEqual(result["totals"]["bytes"], {"before": 6, "after": 15, "delta": 9})
        self.assertEqual(result["totals"]["connections"]["after"], 1)
        self.assertEqual(result["files"]["/b"]["state"], "new")
        self.assertEqual(result["files"]["/a"]["ranges"], [
            {"start": 3, "end": 6, "before": 1, "after": 2},
            {"start": 6, "end": 10, "before": 0, "after": 1}])
        command("check", "--baseline", a, "--max-get-increase", "200%", b)
        obj = json.loads(command("check", "--baseline", a, "--max-bytes-increase", "9",
                                 "--max-get-increase", "199%", b, "--json", expected=1))
        self.assertTrue(obj["checks"]["bytes"]["passed"])
        self.assertFalse(obj["checks"]["get"]["passed"])
        command("check", "--baseline", self.record("head"), "--max-get-increase",
                "100%", a, expected=1)
        command("check", "--baseline", b, "--max-get-increase", "0", self.record("other"))
        command("check", "--baseline", b, "--max-get-increase", "0", self.record("empty"),
                expected=2)
        (self.root / "a").write_bytes(b"0123456789")
        changed = self.record("changed")
        command("check", "--baseline", a, "--max-get-increase", "0", changed, expected=2)
        command("check", "--baseline", a, "--max-get-increase", "0", changed,
                "--allow-fixture-changes")

    def test_fingerprints(self):
        expected = {}
        for i in range(12):
            data = bytes([i]) * (i * 100003)
            (self.root / f"f{i}").write_bytes(data)
            expected[f"/f{i}"] = dict(size=len(data), sha256=hashlib.sha256(data).hexdigest())
        reads = ("import os,sys,urllib.request as u; "
                 "[u.urlopen(os.environ['SEEKDIFF_URL']+p).read() for p in sys.argv[1:]]")
        output = self.base / "many"
        command("record", "--root", self.root, "--output", output, "--",
                sys.executable, "-c", reads, *expected)
        self.assertEqual(json.loads(output.read_text().splitlines()[-1])["files"], expected)

    def test_cancel_fingerprints(self):
        heads = ("import http.client,os,sys; from urllib.parse import urlsplit; "
                 "c=http.client.HTTPConnection(urlsplit(os.environ['SEEKDIFF_URL']).netloc); "
                 "[(c.request('HEAD',p),c.getresponse().read()) for p in sys.argv[1:]]; "
                 "print('done',flush=True)")
        names = [f"/huge{i}" for i in range(6)]
        for name in names:
            with (self.root / name[1:]).open("wb") as f:
                f.truncate(2**38)
        output = self.base / "cancelled"
        args = [BIN, "record", "--root", self.root, "--output", output, "--",
                sys.executable, "-c", heads, *names]
        with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as p:
            self.assertEqual(p.stdout.readline(), "done\n")
            time.sleep(.5)
            p.terminate()
            self.assertEqual(p.wait(timeout=3), 2)
            self.assertIn("interrupted while fingerprinting", p.stderr.read())
        self.assertFalse(output.exists())

    def test_special_entries(self):
        sock = socket.socket(socket.AF_UNIX)
        self.addCleanup(sock.close)
        sock.bind(str(self.root / "socket"))
        os.mkfifo(self.root / "pipe")
        (self.root / "directory").mkdir()
        c = self.serve()
        for path in ["/socket", "/pipe", "/directory"]:
            self.assertEqual(request(c, path=path)[0], 404)
        self.assertEqual(request(c)[2], DATA)
        rows = list(map(json.loads, self.record("special").read_text().splitlines()))
        self.assertEqual([e["status"] for e in rows[1:-1]], [404, 404, 404, 200])

    def test_output_aliases(self):
        alias = self.base / "alias"
        alias.symlink_to(self.root)
        external = self.base / "external"
        external.symlink_to(self.root / "a")
        hard = self.base / "hard"
        os.link(self.root / "a", hard)
        nested = self.root / "nested"
        nested.mkdir()
        marker = self.base / "started"
        for output in [self.root / "a", nested / "trace", alias / "a", alias / "new",
                       nested / ".." / "a", hard, external]:
            command("record", "--root", self.root, "--output", output, "--",
                    "touch", marker, expected=2)
            self.assertFalse(marker.exists())
            self.assertEqual((self.root / "a").read_bytes(), DATA)
        self.assertTrue(external.is_symlink())
        for name in [str(alias), str(alias) + "/"]:
            result = subprocess.run([BIN, "serve", name], capture_output=True, text=True, timeout=3)
            self.assertEqual(result.returncode, 2)
            self.assertIn("symlink", result.stderr)
        out = self.base / "before"
        out.write_text("old")
        out.chmod(0o644)
        trace = self.record("before")
        report = self.base / "test.html"
        command("report", trace, "-o", report)
        for output in [trace, report]:
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def test_identity(self):
        trace = self.record("before")
        footer = json.loads(trace.read_text().splitlines()[-1])
        self.assertEqual(footer["files"]["/a"]["sha256"], hashlib.sha256(DATA).hexdigest())
        missing = self.record("missing")
        self.assertIn("/gone  unverified", command("compare", missing, missing))
        (self.root / "gone").write_bytes(DATA)
        present = self.base / "present"
        command("record", "--root", self.root, "--output", present, "--",
                sys.executable, __file__, "child", "missing")
        for other in [missing, present]:
            diff = json.loads(command("compare", missing, other, "--json"))
            self.assertEqual(diff["files"]["/gone"]["state"], "unverified")
        command("check", "--baseline", missing, present, "--max-get-increase", "0", expected=2)

    def test_preserve_boundaries(self):
        diff = json.loads(command("compare", self.record("before"), self.record("split"), "--json"))
        file = diff["files"]["/a"]
        self.assertEqual(file["ranges"], [])
        self.assertEqual(file["selections"], [
            {"start": 0, "end": 3, "before": 0, "after": 1},
            {"start": 0, "end": 6, "before": 1, "after": 0},
            {"start": 3, "end": 6, "before": 0, "after": 1}])

    def test_pacing(self):
        baseline = self.record("before")
        command("record", "--delay-ms", "20", "--rate-kib", "1", *self.record_args("paced")[2:])
        paced = self.base / "paced"
        header, head, get, footer = map(json.loads, paced.read_text().splitlines())
        self.assertEqual(header["delay_ms"], 20)
        self.assertEqual(header["rate_kib"], 1)
        self.assertGreaterEqual(head["end_ns"] - head["start_ns"], 19_000_000)
        self.assertGreaterEqual(get["end_ns"] - get["start_ns"], 25_000_000)
        self.assertTrue(json.loads(command("compare", baseline, paced, "--json"))["serving_mismatch"])
        command("check", "--baseline", baseline, paced, "--max-get-increase", "0", expected=2)
        command("check", "--baseline", paced, paced, "--max-get-increase", "0")
        command("record", "--delay-ms", "60001", *self.record_args("paced")[2:], expected=2)
        command("record", "--delay-ms", "5", *self.record_args("parallel")[2:])
        totals = json.loads(command("inspect", self.base / "parallel", "--json"))["totals"]
        self.assertGreater(totals["peak"], 1)

    def test_help(self):
        self.assertIn("--version", command("--help"))
        for name in ["serve", "record", "report", "compare", "inspect", "check"]:
            for flag in ["--help", "-h"]:
                self.assertIn("seekdiff " + name, command(name, flag))
        self.assertIn("--max-full-increase", command("check", "-h"))
        command("unknown", "--help", expected=2)

    def test_full_limits(self):
        zero, one, two = map(self.record, ["before", "other", "twice"])
        for before, after, limit, code in [
            (zero, zero, "0%", 0), (zero, one, "100%", 1), (zero, one, "1", 0),
            (one, two, "0", 1), (one, two, "1", 0), (one, two, "99%", 1),
            (one, two, "100%", 0), (two, one, "0", 0)]:
            result = command("check", "--baseline", before, after, "--max-full-increase",
                             limit, "--json", expected=code)
            self.assertEqual(json.loads(result)["checks"]["full"]["passed"], code == 0)

    def test_invalid(self):
        a = self.record("before")
        for args in [[], ["serve", self.root / "missing"], ["record", "--root", self.root],
                     ["record", "--root", self.root, "--output", a, "--", "/nonexistent/xyz"],
                     ["inspect", a, a], ["compare", a], ["check", "--baseline", a, a],
                     ["check", "--baseline", a, a, "--max-get-increase", "-2"]]:
            command(*args, expected=2)
        original = a.read_text()
        rows=list(map(json.loads,original.splitlines()))
        rows[1]["request"],rows[2]["request"]=2,1
        a.write_text("".join(json.dumps(row)+"\n" for row in rows))
        command("inspect",a,expected=2)
        for contents in ["", "{", original.replace('"seekdiff":1', '"seekdiff":2'),
                         original.replace('"written":6', '"written":7'),
                         original.replace('"offset":0', '"offset":-1'),
                         original.replace('"length":6', '"length":9223372036854775807'),
                         original + original]:
            a.write_text(contents)
            command("inspect", a, expected=2)

    def test_cancel_group(self):
        marker = self.base / "worker"
        worker = ("import signal,time,sys; signal.signal(signal.SIGTERM,signal.SIG_IGN); "
                  "print('ready',flush=True); time.sleep(.7); open(sys.argv[1],'w').close()")
        leader = ("import subprocess,sys,time; "
                  "subprocess.Popen([sys.executable,'-c',sys.argv[1],sys.argv[2]]); time.sleep(5)")
        args = [BIN, "record", "--root", self.root, "--output", self.base / "out",
                "--", sys.executable, "-c", leader, worker, marker]
        with subprocess.Popen(args, stdout=subprocess.PIPE, text=True) as p:
            self.assertEqual(p.stdout.readline(), "ready\n")
            p.terminate()
            self.assertEqual(p.wait(timeout=4), 143)
        time.sleep(.85)
        self.assertFalse(marker.exists())

    def test_failure_and_signal(self):
        bad = self.record("fail", 7)
        self.assertEqual(json.loads(command("inspect", bad, "--json"))["exit"], 7)
        command("compare", bad, bad, expected=2)
        command("check", "--baseline", bad, bad, "--max-get-increase", "0", expected=2)
        with subprocess.Popen(self.record_args("wait"), stdout=subprocess.PIPE, text=True) as p:
            self.assertEqual(p.stdout.readline(), "ready\n")
            p.terminate()
            self.assertEqual(p.wait(timeout=5), 143)
        self.assertEqual(json.loads(command("inspect", self.base / "wait", "--json"))["exit"], 143)


if __name__ == "__main__":
    if BIN == "child":
        workload(sys.argv[1])
    else:
        unittest.main(verbosity=2)
