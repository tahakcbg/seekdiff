import argparse
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bench"))
from trace import generate


def frame(page):
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")


def exercise(browser, binary, base):
    errors = []
    page = browser.new_page(offline=True)
    page.set_default_timeout(4000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("request", lambda request: errors.append(request.url)
            if not request.url.startswith("file:") else None)

    def show(*paths):
        output = base / "report.html"
        subprocess.run([binary, "report", *paths, "-o", output], check=True)
        page.goto(output.as_uri())
        frame(page)
        assert not errors, errors
        assert page.locator("#metrics tr").count() >= 2

    empty, sample, failed = (base / n for n in ["empty", "<img src=x>.jsonl", "failed"])
    generate(empty, 0, 1)
    generate(sample, 2000, 1)
    generate(failed, 1, 1)
    data = list(map(json.loads, failed.read_text().splitlines()))
    data[1].update(written=9, complete=False)
    data[-1]["exit"] = 12
    info = data[-1]["files"]["/part-0000.bin"]
    info["sha256"] = "a"*64
    failed.write_text("".join(json.dumps(row)+"\n" for row in data))
    meta = base / "index.json"
    meta.write_text(json.dumps(dict(parquet=1, **info, regions=[[0, 100, "</script><script>throw 1</script>"]])))
    show(empty)
    assert "no requests" in page.inner_text("#warning")
    show(sample, failed, "--parquet", meta)
    assert "exit 12" in page.inner_text("#warning")
    assert "differ" in page.inner_text("#changed")
    assert not page.locator("img").count()
    assert page.is_checked("#align")
    assert not page.is_checked("#showDelta")
    assert not page.locator(".delta").first.is_visible()
    page.check("#showDelta")
    frame(page)
    assert page.locator(".delta").first.is_visible()
    page.select_option("#kind", label="Interrupted")
    assert "9 B" in page.inner_text("#detail")
    assert "throw 1" in page.inner_text("#detail")
    assert "18,014,398,509,481,984" in page.inner_text("#detail")
    page.click("#fit")
    frame(page)
    assert page.inner_text("#window") == "[0, 9)"
    page.click("#reset")
    page.click("#window")
    page.fill('[aria-label="Inclusive start"]', "0")
    page.fill('[aria-label="Exclusive end"]', "1,00")
    page.get_by_text("Select and zoom").click()
    assert page.is_visible("#dialog")
    page.fill('[aria-label="Exclusive end"]', "1,025")
    page.get_by_text("Select and zoom").click()
    frame(page)
    assert page.inner_text("#window") == "[0, 1,025)"
    assert page.is_visible("#focus")
    page.keyboard.press("Escape")
    page.click("#reset")
    page.check("#align")
    page.click("#files")
    assert "Changed" in page.inner_text("#content")
    page.click("#close")
    show(sample, failed)
    for width, height in [(1280, 800), (1440, 900), (1920, 1080)]:
        page.set_viewport_size(dict(width=width, height=height))
        frame(page)
        assert page.evaluate("""() => {
          const table = document.querySelector("#metrics")
          const labels = [...table.querySelectorAll("small")].filter(x => x.textContent)
          return table.scrollWidth <= table.parentElement.clientWidth + 1 &&
            labels.length >= 3 && labels.every(x => x.offsetWidth && x.getBoundingClientRect().right <= innerWidth)
        }""")
    data[1].update(method="HEAD", status=200, written=0, complete=True, range="",
                   length=info["size"], end_ns=data[1]["start_ns"])
    failed.write_text("".join(json.dumps(row)+"\n" for row in data))
    show(failed)
    assert "None (HEAD)" in page.inner_text("#detail")
    assert "0 ns" in page.inner_text("#columns")
    assert page.is_visible(".instant")
    data[1].update(method="GET", length=100, written=100)
    info["size"] = 100
    meta.write_text(json.dumps(dict(parquet=1, **info, regions=[[0, 100, "Shared chunk"]])))
    failed.write_text("".join(json.dumps(row)+"\n" for row in data))
    show(failed, failed, "--parquet", meta)
    page.locator("#map").hover(position={"x": 240, "y": 40})
    assert page.inner_text("#tip").count("Shared chunk") == 1
    assert page.evaluate("""() => {
      const c = document.querySelector("#map")
      const rgb = c.getContext("2d").getImageData(c.width - 4, 27, 1, 1).data
      return rgb[0] === 23 && rgb[1] === 45 && rgb[2] === 73
    }""")
    show(sample, sample)
    assert "match" in page.inner_text("#insight")
    for w, h in [(1280, 800), (1440, 900), (1920, 1080)]:
        page.set_viewport_size({"width": w, "height": h})
        frame(page)
        assert page.evaluate("document.body.scrollWidth <= innerWidth")
        page.select_option("#run", "1")
        page.fill("#search", "c:1")
        assert page.inner_text("#count") == "250 of 4,000"
        page.click("#columns button:nth-child(6)")
        page.focus("#list")
        page.keyboard.press("End")
        frame(page)
        assert page.locator(".row").count() < 50
        assert page.locator(".row[aria-selected=true]").get_attribute("data-run") == "1"
        page.keyboard.press("ArrowUp")
        before_sort = page.inner_text("#detail")
        page.uncheck("#align")
        frame(page)
        assert before_sort == page.inner_text("#detail")
        page.click("#columns button:nth-child(5)")
        frame(page)
        assert before_sort == page.inner_text("#detail")
        assert page.locator(".row[aria-selected=true]").count() == 1
        page.check("#align")
        page.focus("#list")
        page.keyboard.press("Enter")
        frame(page)
        assert page.is_visible("#focus")
        page.click("#reset")
        page.select_option("#run", "")
        page.fill("#search", "")
        page.focus("#map")
        page.keyboard.press("=")
        frame(page)
        before = page.inner_text("#window")
        x, y = [page.locator("#map").bounding_box()[k] for k in ["x", "y"]]
        page.mouse.move(x+220, y+40)
        assert "Byte" in page.inner_text("#tip")
        page.keyboard.down("Shift")
        page.mouse.down()
        page.mouse.move(x+260, y+40)
        page.mouse.up()
        page.keyboard.up("Shift")
        frame(page)
        assert page.inner_text("#window") != before
        page.mouse.move(x+275, y+40)
        assert page.is_visible("#tip")
        page.keyboard.press("ArrowRight")
        assert not page.is_visible("#tip")
        page.click("#reset")
        frame(page)
        page.mouse.move(x+105, y+40)
        page.mouse.down()
        page.mouse.move(x+200, y+40)
        page.mouse.up()
        frame(page)
        assert page.inner_text("#count") == "2,000 of 4,000"
        page.click("#clear")
    generate(sample, 500, 500)
    show(sample)
    page.select_option("#file", index=40)
    assert page.inner_text("#count") == "1 of 500"
    page.select_option("#scope", "all")
    page.fill("#search", "part-0042")
    frame(page)
    assert page.input_value("#file") == "/part-0042.bin"
    assert page.is_visible("#focus")
    page.fill("#search", "")
    page.focus("#list")
    page.keyboard.press("End")
    assert "0499" in page.inner_text("#detail")
    assert not errors, errors
    page.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary")
    parser.add_argument("--channel", default="chrome",
                        choices=["chrome", "chromium", "firefox", "webkit"])
    args = parser.parse_args()
    with sync_playwright() as p, TemporaryDirectory() as tmp:
        if args.channel == "chrome":
            browser = p.chromium.launch(channel="chrome")
        else:
            browser = getattr(p, args.channel).launch()
        exercise(browser, args.binary, Path(tmp))
        print("passed", browser.version)
        browser.close()
