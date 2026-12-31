import argparse
from pathlib import Path
from statistics import median
import subprocess
from tempfile import TemporaryDirectory
from time import perf_counter

from playwright.sync_api import sync_playwright

from trace import generate


def measure(browser, html):
    page = browser.new_page(viewport=dict(width=1440, height=900), offline=True)
    cdp = page.context.new_cdp_session(page)
    page.goto(html.as_uri())
    result = page.evaluate("""async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now()))))
      const ready = await frame()
      const measure = async fn => {
        const start = performance.now()
        fn()
        return (await frame()) - start
      }
      const zoom = await measure(() => document.getElementById("in").click())
      const reset = await measure(() => document.getElementById("reset").click())
      const sort = await measure(() => document.querySelector("#columns button:nth-child(6)").click())
      const filter = await measure(() => {
        const search = document.querySelector("#search")
        search.value = "c:3"
        search.dispatchEvent(new Event("input"))
      })
      const select = await measure(() => document.querySelector(".row:nth-child(3)").click())
      return {ready,zoom,reset,sort,filter,select}
    }""")
    cdp.send("HeapProfiler.collectGarbage")
    result["heap_MiB"] = cdp.send("Runtime.getHeapUsage")["usedSize"] / 2**20
    page.close()
    return result


def bench(binary, browser, base, count):
    trace, html = base / "input.jsonl", base / "report.html"
    generate(trace, count, 1)
    times = []
    for _ in range(3):
        start = perf_counter()
        subprocess.run([binary, "report", trace, "-o", html], check=True)
        times.append((perf_counter()-start)*1000)
    samples = [measure(browser, html) for _ in times]
    print(count, html.stat().st_size, "bytes", round(median(times)), "ms",
          {k: round(median(s[k] for s in samples), 1) for k in samples[0]}, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary")
    args = parser.parse_args()
    with sync_playwright() as p, TemporaryDirectory() as tmp:
        browser = p.chromium.launch(channel="chrome")
        print(browser.version)
        for count in [100000, 250000]:
            bench(args.binary, browser, Path(tmp), count)
        browser.close()
