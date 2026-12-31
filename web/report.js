"use strict"
const $ = (id) => document.getElementById(id)
function node(tag, text, cls) {
  const n = document.createElement(tag)
  if (text !== undefined) n.textContent = text
  if (cls) n.className = cls
  return n
}
const fmt = (n) => n.toLocaleString("en-US")
const min = (a, b) => (a < b ? a : b)
const max = (a, b) => (a > b ? a : b)
const sign = (n) => (n > 0n ? "+" : n < 0n ? "−" : "")
const abs = (n) => (n < 0n ? -n : n)
function decimal(n, unit, digits = 2) {
  const factor = 10n ** BigInt(digits)
  const rounded = (abs(n) * factor + unit / 2n) / unit
  return (
    (n < 0n ? "−" : "") +
    fmt(rounded / factor) +
    "." +
    (rounded % factor).toString().padStart(digits, "0")
  )
}
function bytes(n) {
  if (abs(n) < 1024n) return fmt(n) + " B"
  let unit = 1024n
  for (const label of ["KiB", "MiB", "GiB", "TiB", "PiB", "EiB"]) {
    if (abs(n) < unit * 1024n) return decimal(n, unit) + " " + label
    unit *= 1024n
  }
}
function duration(n) {
  if (n < 1000n) return n + " ns"
  if (n < 1000000n) return decimal(n, 1000n, 1) + " µs"
  if (n < 1000000000n) return decimal(n, 1000000n) + " ms"
  return decimal(n, 1000000000n, 3) + " s"
}
const interval = (a, b) => "[" + fmt(a) + ", " + fmt(b) + ")"
const title = (path) => path || "(rejected path)"
const numbers = (obj) => Object.fromEntries(Object.entries(obj).map(([key, n]) => [key, BigInt(n)]))
const payload = JSON.parse($("data").textContent)
$("data").remove()
const runs = payload.runs
const pair = runs.length === 2
const tags = pair ? ["Baseline", "Candidate"] : ["Recorded"]
const colors = ["#3264cc", "#008474"]
const tag = (i) => node("b", i ? "B" : "A", "tag " + (i ? "b" : "a"))
const indexes = new Map(payload.indexes.map((x) => [x.hash, x.regions]))
for (const regions of indexes.values())
  for (const r of regions) {
    r[0] = BigInt(r[0])
    r[1] = BigInt(r[1])
  }
const coverage = new Map()
for (const entry of payload.coverage) {
  const path = entry.shift()
  for (const s of entry) {
    s[0] = BigInt(s[0])
    s[1] = BigInt(s[1])
  }
  coverage.set(path, entry)
}
const events = []
const byFile = new Map()
function lowerEnd(spans, start) {
  let l = 0,
    r = spans.length
  while (l < r) {
    const mid = Math.floor((l + r) / 2)
    if (spans[mid][1] <= start) l = mid + 1
    else r = mid
  }
  return l
}
for (const [i, run] of runs.entries()) {
  const info = run.info
  run.totals = numbers(info.totals)
  run.files = new Map()
  for (const f of info.files) {
    f.size = BigInt(f.size)
    f.metrics = numbers(f.metrics)
    f.regions = indexes.get(f.hash) || []
    run.files.set(f.path, f)
    if (!byFile.has(f.path)) byFile.set(f.path, [])
  }
  for (let j = 0; j < run.events.length; j++) {
    const r = run.events[j]
    const f = info.files[r[0]]
    const e = {
      i,
      f,
      method: r[1],
      status: r[2],
      ok: r[3],
      range: r[4],
      id: BigInt(r[5]),
      c: BigInt(r[6]),
      t: BigInt(r[7]),
      end: BigInt(r[8]),
      off: BigInt(r[9]),
      len: BigInt(r[10]),
      written: BigInt(r[11]),
    }
    e.duration = e.end - e.t
    e.limit = e.off + e.written
    events.push(e)
    byFile.get(f.path).push(e)
    run.events[j] = null
  }
  run.events = null
  const name = node("span", info.name)
  name.title = info.name
  name.prepend(tag(i))
  $("names").append(name)
}
const paths = [...coverage.keys()]
const metric = (p, i, k) => runs[i]?.files.get(p)?.metrics[k] ?? 0n
const change = (p, k) => metric(p, 1, k) - metric(p, 0, k)
const impact = (a, b) => (a > b ? -1 : a < b ? 1 : 0)
paths.sort(
  (a, b) =>
    impact(abs(change(a, "bytes")), abs(change(b, "bytes"))) ||
    impact(abs(change(a, "get")), abs(change(b, "get"))),
)
for (const p of paths) $("file").add(new Option(title(p), p))
const columns = {
  requests: "Requests",
  get: "GET",
  head: "HEAD",
  bytes: "Body bytes",
  unique: "Unique",
  repeated: "Repeated",
  full: "Full",
  partial: "Partial",
  connections: "Connections",
  peak: "Peak",
  errors: "Errors",
  interrupted: "Interrupted",
}
const volume = (k) => ["bytes", "unique", "repeated"].includes(k)
let exact = false
function metricTable() {
  const table = $("metrics")
  table.replaceChildren()
  const header = table.insertRow()
  for (const k of ["Run", ...Object.values(columns)]) header.append(node("th", k))
  for (const [i, run] of runs.entries()) {
    const row = table.insertRow()
    row.insertCell().append(tag(i), tags[i])
    for (const k of Object.keys(columns)) {
      const cell = row.insertCell(),
        n = run.totals[k]
      cell.textContent = volume(k) && !exact ? bytes(n) : fmt(n)
      cell.title = fmt(n) + (volume(k) ? " bytes" : "")
    }
  }
  if (!pair) return
  const row = table.insertRow()
  row.insertCell().textContent = "Change"
  for (const k of Object.keys(columns)) {
    const old = runs[0].totals[k],
      d = runs[1].totals[k] - old
    const c = row.insertCell()
    const pct = d === 0n ? "" : old ? sign(d) + decimal(abs(d) * 100n, old, 1) + "%" : "new"
    c.textContent = d === 0n ? "—" : sign(d) + (volume(k) && !exact ? bytes(abs(d)) : fmt(abs(d)))
    c.title = sign(d) + fmt(abs(d)) + " " + pct
    if (volume(k) || k === "get") c.append(node("small", pct))
  }
}
function insight() {
  const a = runs[0].totals,
    b = runs[1]?.totals
  if (!b)
    return (
      fmt(a.requests) +
      " requests across " +
      fmt(a.connections) +
      " connections · " +
      bytes(a.bytes) +
      " written"
    )
  const differences = []
  for (const [key, label] of [
    ["get", "GETs"],
    ["bytes", "Body bytes"],
    ["unique", "Unique coverage"],
    ["repeated", "Repeated bytes"],
    ["head", "HEADs"],
    ["errors", "Errors"],
    ["interrupted", "Interruptions"],
    ["connections", "Connections"],
    ["peak", "Peak concurrency"],
    ["full", "Full responses"],
    ["partial", "Partial responses"],
    ["requests", "Requests"],
  ]) {
    if (a[key] === b[key]) continue
    const show = volume(key) && abs(a[key] - b[key]) >= 1024n ? bytes : fmt
    const pretty = show(a[key]) === show(b[key]) ? fmt : show
    differences.push(
      label +
        (a[key] > b[key] ? " fell from " : " rose from ") +
        pretty(a[key]) +
        " to " +
        pretty(b[key]) +
        ".",
    )
  }
  if (a.get !== b.get && a.bytes === b.bytes)
    differences.splice(1, 0, "Body bytes stayed at " + fmt(a.bytes) + ".")
  return (
    differences.slice(0, 2).join(" ") ||
    "Run totals match. Check file offsets and request boundaries below."
  )
}
if (!pair) document.body.classList.add("single")
$("insight").textContent = insight()
$("insight").title = $("insight").textContent
metricTable()
$("units").onclick = () => {
  exact = !exact
  $("units").textContent = exact ? "Scaled units" : "Exact bytes"
  metricTable()
}
const warnings = []
runs.forEach(({ info, totals }, i) => {
  if (info.delay || info.rate)
    warnings.push(
      tags[i] +
        " · Artificial delay " +
        info.delay +
        " ms · " +
        (info.rate ? fmt(info.rate) + " KiB/s per connection" : "unlimited rate") +
        ".",
    )
  if (info.exit) warnings.push(tags[i] + " workload failed with exit " + info.exit + ".")
  if (!totals.requests) warnings.push(tags[i] + " run recorded no requests.")
})
if (warnings.length) {
  $("warning").hidden = false
  $("warning").textContent = warnings.join(" ")
}
let path,
  spans,
  fileEvents,
  size,
  lo,
  hi,
  selection,
  selected,
  visible = [],
  sortKey = "t",
  asc = true
let start, timeSpan
const canvas = $("map"),
  ctx = canvas.getContext("2d")
const left = 105
let width = 1,
  tracks = [],
  drag = null
let mapCache, lanes
const px = (value, from = lo, to = hi) =>
  Number(((value - from) * BigInt(width * 1024)) / (to - from)) / 1024
const offset = (x) =>
  lo + ((hi - lo) * BigInt(Math.floor(max(0, min(width, x)) * 1024))) / BigInt(width * 1024)
function fileState(p) {
  const [a, b] = runs.map((r) => r.files.get(p))
  if (!pair) return "Observed"
  if (!a) return "New"
  if (!b) return "Removed"
  if (!a.hash || !b.hash) return "Unverified"
  return a.hash === b.hash && a.size === b.size ? "Same" : "Changed"
}
function mapFile(p) {
  path = p
  $("file").value = p
  spans = coverage.get(p) || []
  fileEvents = byFile.get(p) || []
  const sizes = runs.map((r) => r.files.get(p)?.size ?? -1n)
  size = sizes.reduce(max, 0n)
  $("size").textContent =
    sizes
      .filter((n, i) => n >= 0n && sizes.indexOf(n) === i)
      .map(bytes)
      .join(" → ") || "Size unknown"
  $("size").title = sizes.map((n) => (n < 0n ? "unknown" : fmt(n) + " bytes")).join(" → ")
  const state = fileState(p)
  $("spatial").hidden = path === undefined
  $("changed").hidden = !pair || state === "Same"
  $("changed").textContent =
    state === "Changed"
      ? "Fixture contents differ. Matching offsets may represent different logical data."
      : state === "Unverified"
        ? "Fixture identity unavailable for at least one run."
        : state === "New"
          ? "Only the candidate requested this path."
          : "Only the baseline requested this path."
  lo = 0n
  hi = max(size, 1n)
  selection = selected = null
}
function rectangle(a, b, y, h, color) {
  if (a >= b || b <= lo || a >= hi) return
  const x = Math.floor(px(max(lo, a))),
    end = Math.ceil(px(min(hi, b)))
  ctx.fillStyle = color
  ctx.fillRect(left + x, y, max(1, end - x), h)
}
const both = 1,
  added = 2,
  lost = 4,
  deeper = 8,
  shallower = 16
let raster
function project() {
  const depth = lanes.map(() => new Float64Array(width))
  const changes = new Uint8Array(width)
  let peak = 1
  const scale = BigInt(width),
    span = hi - lo
  const pixel = (p) => Number(((p - lo) * scale) / span)
  const ceil = (p) => Number(((p - lo) * scale + span - 1n) / span)
  for (let j = lowerEnd(spans, lo); j < spans.length && spans[j][0] < hi; j++) {
    const [begin, end, a, b] = spans[j]
    const first = begin <= lo ? 0 : pixel(begin)
    const limit = end >= hi ? width : ceil(end)
    peak = max(peak, max(a, b))
    const mask = !a ? added : !b ? lost : both | (a < b ? deeper : a > b ? shallower : 0)
    for (let x = first; x < limit; x++) {
      changes[x] |= mask
      depth[0][x] = max(depth[0][x], a)
      if (pair) depth[1][x] = max(depth[1][x], b)
    }
  }
  const boundaries = lanes.map(() => new Uint8Array(width + 1))
  for (const e of fileEvents) {
    if (e.method !== "GET" || !e.len || e.off >= hi) continue
    const end = e.off + e.len
    if (end <= lo) continue
    if (e.off >= lo) boundaries[e.i][pixel(e.off)] = 1
    if (end <= hi) boundaries[e.i][pixel(end)] = 1
  }
  return { depth, changes, peak, boundaries }
}
function paint(depth, delta) {
  raster = project()
  function stripe(x, y, h, color) {
    ctx.fillStyle = color
    ctx.fillRect(left + x, y, 1, h)
  }
  for (let x = 0; x < width; x++) {
    for (let i = 0; i < runs.length; i++) {
      const n = raster.depth[i][x],
        row = lanes[i]
      if (n) {
        stripe(x, row.y, row.h, colors[i])
        const h = max(2, Math.ceil((11 * Math.log2(n + 1)) / Math.log2(raster.peak + 1)))
        stripe(x, depth.y + 11 + i * 13 - h, h, n > 1 ? "#7957bd" : colors[i])
      }
      if (raster.boundaries[i][x]) stripe(x, row.y, 7, "#172d49")
    }
    if (!delta) continue
    const mask = raster.changes[x]
    if (mask & both) stripe(x, delta.y + 5, 6, "#8296af")
    if (mask & added) stripe(x, delta.y, 5, "#029887")
    if (mask & lost) stripe(x, delta.y + 11, 5, "#d5732b")
    if (mask & deeper) stripe(x, delta.y + 5, 3, "#7957bd")
    if (mask & shallower) stripe(x, delta.y + 8, 3, "#7957bd")
  }
  for (const e of fileEvents) {
    if (!e.ok && e.written) rectangle(e.off, e.limit, lanes[e.i].y + lanes[e.i].h - 5, 5, "#c53655")
  }
}

function draw() {
  const dpr = window.devicePixelRatio || 1
  const w = Math.floor(canvas.getBoundingClientRect().width)
  width = max(1, w - left - 3)
  if (
    mapCache &&
    mapCache.path === path &&
    mapCache.lo === lo &&
    mapCache.hi === hi &&
    mapCache.w === w &&
    mapCache.dpr === dpr
  ) {
    overlay()
    return
  }
  mapCache = { path, lo, hi, w, dpr }
  tracks = []
  let y = 26
  function track(name, height) {
    tracks.push({ name, y, h: height })
    y += height + 9
    return tracks.at(-1)
  }
  lanes = tags.map((name) => track(name, 25))
  const delta = pair ? track("Coverage Δ", 16) : null
  const depth = track("Read depth", pair ? 24 : 14)
  const sharedIndex = pair && runs[0].files.get(path)?.hash === runs[1].files.get(path)?.hash
  const meta = runs.map((r, i) =>
    r.files.get(path)?.regions.length && (!i || !sharedIndex)
      ? track(sharedIndex ? "Parquet" : (i ? "B" : "A") + " · Parquet", 16)
      : null,
  )
  canvas.style.height = y + "px"
  canvas.width = Math.round(w * dpr)
  canvas.height = Math.round(y * dpr)
  ctx.scale(dpr, dpr)
  ctx.font = "12px -apple-system, BlinkMacSystemFont, Arial"
  ctx.textBaseline = "middle"
  for (const row of tracks) {
    ctx.fillStyle = "#35455c"
    ctx.fillText(row.name, 0, row.y + row.h / 2)
    ctx.fillStyle = "#edf1f6"
    ctx.fillRect(left, row.y, width, row.h)
  }
  ctx.fillStyle = "#51617a"
  ctx.font = "11px Menlo, monospace"
  ctx.fillText(lo > 100n * (hi - lo) ? "From start" : "Offset", 0, 11)
  const relative = lo > 100n * (hi - lo)
  const ticks = Number(min(hi - lo, BigInt(max(1, Math.floor(width / 125)))))
  for (let i = 0; i <= ticks; i++) {
    const pos = lo + ((hi - lo) * BigInt(i)) / BigInt(ticks)
    const x = left + px(pos)
    ctx.fillStyle = "#d9e1eb"
    ctx.fillRect(x, 21, 1, y - 25)
    ctx.fillStyle = "#51617a"
    ctx.textAlign = i === ticks ? "right" : i === 0 ? "left" : "center"
    const tick = relative ? pos - lo : pos
    ctx.fillText((relative ? "+" : "") + (hi - lo < 1048576n ? fmt(tick) : bytes(tick)), x, 11)
  }
  ctx.textAlign = "left"
  paint(depth, delta)
  for (const [i, row] of meta.entries()) {
    if (!row) continue
    const regions = runs[i].files.get(path).regions
    for (let j = lowerEnd(regions, lo); j < regions.length && regions[j][0] < hi; j++) {
      const [a, b, name] = regions[j]
      rectangle(a, b, row.y, row.h, j % 2 ? "#ccd8e9" : "#b7c9df")
      const x = left + px(max(lo, a)),
        length = left + px(min(b, hi)) - x
      ctx.fillStyle = "#fff"
      ctx.fillRect(x, row.y, 1, row.h)
      ctx.fillStyle = "#243d59"
      if (length > ctx.measureText(name).width + 10) ctx.fillText(name, x + 5, row.y + 7)
    }
  }
  overlay()
}
function overlay() {
  const focus = $("focus")
  focus.hidden = true
  if (selected?.written && selected.f.path === path && selected.limit > lo && selected.off < hi) {
    const row = lanes[selected.i]
    const x = px(max(selected.off, lo)),
      end = px(min(selected.limit, hi))
    focus.hidden = false
    Object.assign(focus.style, {
      left: left + x + "px",
      top: row.y + "px",
      width: max(2, end - x) + "px",
      height: row.h + "px",
    })
  }
  const region = drag?.range || selection
  $("box").hidden = !region || region[0] >= hi || region[1] <= lo
  if (!$("box").hidden) {
    const x = px(max(lo, region[0]))
    $("box").style.left = left + x + "px"
    $("box").style.width = max(1, px(min(hi, region[1])) - x) + "px"
  }
  $("window").disabled = !size
  $("window").textContent = size ? interval(lo, hi) : "No file bytes"
  $("hint").textContent = selection
    ? interval(...selection) + " · " + fmt(selection[1] - selection[0]) + " B"
    : "Drag to select · Shift-drag to pan · Scroll to zoom"
  $("clear").hidden = !selection
  $("overlap").hidden = !selection
  $("fit").disabled = !selection && !selected?.written
  $("out").disabled = hi - lo >= size
  $("in").disabled = hi - lo <= 1n
}
let pending = false
function redraw() {
  if (!pending)
    requestAnimationFrame(() => {
      pending = false
      draw()
    })
  pending = true
}
function view(a, b) {
  const n = max(1n, min(size, b - a))
  lo = max(0n, min(a, size - n))
  hi = lo + n
  redraw()
}
function zoom(closer, x = width / 2) {
  const span = hi - lo
  const n = closer ? max(1n, span / 2n) : span * 2n
  const at = offset(x)
  const a = at - ((at - lo) * n) / span
  view(a, a + n)
}
function reset() {
  view(0n, size)
  if (selection) {
    selection = null
    filter()
  }
}
function focusRange(a, b) {
  if (b > a) view(a, b)
}
$("in").onclick = () => zoom(true)
$("out").onclick = () => zoom(false)
$("reset").onclick = reset
$("fit").onclick = () =>
  selection ? focusRange(...selection) : focusRange(selected.off, selected.limit)
$("clear").onclick = () => {
  selection = null
  filter()
}
function local(e) {
  return max(0, min(width, e.clientX - canvas.getBoundingClientRect().left - left))
}
function hideTip() {
  $("tip").hidden = true
  $("cursor").hidden = true
}
function tooltip(e) {
  const x = local(e)
  if (!size || e.clientX < canvas.getBoundingClientRect().left + left) {
    hideTip()
    return
  }
  const pos = min(hi - 1n, offset(x))
  const s = spans[lowerEnd(spans, pos)]
  const low = offset(Math.floor(x)),
    high = offset(Math.floor(x) + 1)
  const text = ["Byte " + fmt(pos)]
  if (high - low > 1n && raster) {
    const col = min(Math.floor(x), width - 1)
    const peak = raster.depth.map((row) => row[col] + "×").join(" / ")
    text.push("Pixel peak " + peak)
    if (pair) {
      const changes = [
        [added, "new"],
        [lost, "removed"],
        [deeper, "deeper"],
        [shallower, "shallower"],
      ]
        .filter(([bit]) => raster.changes[col] & bit)
        .map(([, name]) => name)
      if (changes.length) text.push("In pixel · " + changes.join(", "))
    }
  }
  for (const [i, r] of runs.entries()) {
    const f = r.files.get(path)
    const n = s && s[0] <= pos ? s[i + 2] : 0
    const label = !f ? "absent" : pos >= f.size ? "outside file" : n + "× written"
    text.push(tags[i] + "  " + label)
    if (f?.regions.length) {
      const region = f.regions[lowerEnd(f.regions, pos)]
      if (region && region[0] <= pos) text.push(region[2] + " " + interval(region[0], region[1]))
    }
  }
  if (s && s[0] <= pos) text.push("Depth span " + interval(s[0], s[1]))
  const tip = $("tip")
  tip.textContent = text.join("\n")
  tip.hidden = false
  tip.style.left = max(6, min(e.clientX + 15, innerWidth - tip.offsetWidth - 10)) + "px"
  tip.style.top =
    (e.clientY + tip.offsetHeight + 22 > innerHeight
      ? e.clientY - tip.offsetHeight - 12
      : e.clientY + 14) + "px"
  $("cursor").hidden = false
  $("cursor").style.left = x + left + "px"
}
canvas.onpointerdown = (e) => {
  if (!size || e.button !== 0) return
  hideTip()
  canvas.setPointerCapture(e.pointerId)
  const x = local(e)
  drag = { x, at: min(hi - 1n, offset(x)), lo, hi, pan: e.shiftKey }
}
canvas.onpointermove = (e) => {
  if (!drag) {
    tooltip(e)
    return
  }
  const x = local(e)
  if (drag.pan) {
    const d = offset(drag.x) - offset(x)
    view(drag.lo + d, drag.hi + d)
  } else {
    const at = min(hi - 1n, offset(x))
    drag.range = [min(drag.at, at), max(drag.at, at) + 1n]
    redraw()
  }
}
canvas.onpointerup = (e) => {
  if (!drag) return
  if (!drag.pan) {
    const at = min(hi - 1n, offset(local(e)))
    selection = [min(at, drag.at), max(at, drag.at) + 1n]
    $("scope").value = "file"
    filter()
  }
  drag = null
  redraw()
}
canvas.onpointercancel = () => {
  drag = null
  redraw()
}
canvas.onpointerleave = hideTip
canvas.onwheel = (e) => {
  e.preventDefault()
  hideTip()
  zoom(e.deltaY < 0, local(e))
}
canvas.onkeydown = (e) => {
  const d = max(1n, (hi - lo) / 4n)
  if (e.key === "+" || e.key === "=") zoom(true)
  else if (e.key === "-") zoom(false)
  else if (e.key === "ArrowRight") view(lo + d, hi + d)
  else if (e.key === "ArrowLeft") view(lo - d, hi - d)
  else if (e.key === "Home") reset()
  else return
  e.preventDefault()
}
const height = 28
const fields = [
  ["id", "ID"],
  ["method", "Method"],
  ["status", "Code"],
  ["c", "Conn."],
  ["file", "File"],
  ["written", "Written"],
  ["t", "Start"],
  ["duration", "Duration"],
  ["end", "Service span"],
]
function headings() {
  $("columns").replaceChildren()
  for (const [key, name] of fields) {
    const b = node("button", name + (key === sortKey ? (asc ? " ↑" : " ↓") : ""))
    if (key === sortKey) b.setAttribute("aria-sort", asc ? "ascending" : "descending")
    b.onclick = () => {
      asc = key === sortKey ? !asc : key !== "written" && key !== "duration"
      sortKey = key
      filter()
    }
    if (key === "end") {
      b.title =
        "Server-observed spans. Shared time axis from first visible start to last visible end."
      b.append(node("small", duration(timeSpan)))
    }
    $("columns").append(b)
  }
}
function include(e, kind) {
  if (kind === "Errors") return e.status >= 400
  if (kind === "Interrupted") return !e.ok
  if (kind === "Full") return e.method === "GET" && e.status === 200
  if (kind === "Partial") return e.status === 206
  if (kind === "Repeated") {
    const spans = coverage.get(e.f.path)
    for (
      let j = lowerEnd(spans, e.off);
      e.written && j < spans.length && spans[j][0] < e.limit;
      j++
    )
      if (spans[j][2 + e.i] > 1) return true
    return false
  }
  return !kind || e.method === kind
}
function filter() {
  const search = $("search").value.trim().toLowerCase(),
    kind = $("kind").value,
    run = $("run").value
  const planned = $("overlap").value === "selected"
  const source = $("scope").value === "all" ? events : fileEvents
  visible = source.filter((e) => {
    if ((run !== "" && +run !== e.i) || !include(e, kind)) return false
    if (selection) {
      const end = planned ? e.off + e.len : e.limit
      if (
        e.method !== "GET" ||
        end === e.off ||
        e.f.path !== path ||
        end <= selection[0] ||
        e.off >= selection[1]
      )
        return false
    }
    if (!search) return true
    if (search.startsWith("c:")) return e.c.toString() === search.slice(2)
    return (e.f.path + " " + e.range + " " + e.status + " " + e.method)
      .toLowerCase()
      .includes(search)
  })
  visible.sort((a, b) => {
    const l = sortKey === "file" ? a.f.path : a[sortKey],
      r = sortKey === "file" ? b.f.path : b[sortKey]
    return (asc ? 1 : -1) * (l < r ? -1 : l > r ? 1 : 0)
  })
  start = visible[0]?.t ?? 0n
  let last = start
  for (const e of visible) {
    start = min(start, e.t)
    last = max(last, e.end)
  }
  timeSpan = max(1n, last - start)
  $("count").textContent = fmt(visible.length) + " of " + fmt(events.length)
  $("rows").style.height = visible.length * height + "px"
  $("list").scrollTop = 0
  selected = visible[0] || null
  headings()
  renderRows()
  detail()
  redraw()
}
function renderRows() {
  const list = $("list"),
    rows = $("rows")
  const first = max(0, Math.floor(list.scrollTop / height) - 4)
  const last = min(visible.length, first + Math.ceil(list.clientHeight / height) + 9)
  const frag = document.createDocumentFragment()
  if (!visible.length)
    frag.append(
      node(
        "p",
        events.length
          ? "No matching requests. Adjust the filters or clear the region."
          : "No HTTP requests were recorded.",
      ),
    )
  for (let j = first; j < last; j++) {
    const e = visible[j]
    const row = node("div", undefined, "row")
    row.dataset.run = e.i
    row.dataset.index = j
    row.style.top = j * height + "px"
    row.setAttribute("role", "option")
    row.setAttribute("aria-selected", e === selected)
    row.setAttribute("aria-posinset", j + 1)
    row.setAttribute("aria-setsize", visible.length)
    const id = node("span", e.id)
    id.prepend(tag(e.i))
    row.append(
      id,
      node("span", e.method),
      node("span", e.status + (e.ok ? "" : " !"), e.status >= 400 || !e.ok ? "bad" : ""),
      node("span", e.c),
    )
    row.title =
      title(e.f.path) +
      " · " +
      e.method +
      " " +
      e.range +
      " · " +
      fmt(e.written) +
      " B · " +
      fmt(e.t) +
      " ns"
    const file = node("span", title(e.f.path))
    file.title = title(e.f.path)
    row.append(
      file,
      node("span", bytes(e.written)),
      node("span", duration(e.t)),
      node("span", duration(e.duration)),
    )
    const bar = node("span", undefined, "bar")
    for (const percent of [25, 50, 75]) {
      const line = node("s")
      line.style.left = percent + "%"
      bar.append(line)
    }
    const mark = node("i", undefined, e.i ? "b" : "a")
    const x = ((e.t - start) * 100000n) / timeSpan
    mark.style.left = "min(" + Number(x) / 1000 + "%, calc(100% - 2px))"
    mark.style.width = Number((e.duration * 100000n) / timeSpan) / 1000 + "%"
    if (!e.ok) mark.style.background = "#c53655"
    bar.title = interval(e.t, e.end) + " ns · " + fmt(e.duration) + " ns"
    bar.append(mark)
    row.append(bar)
    frag.append(row)
  }
  rows.replaceChildren(frag)
}
function definitions(entries) {
  const dl = node("dl")
  for (const [k, v] of entries) dl.append(node("dt", k), node("dd", v))
  return dl
}
function detail() {
  const d = $("detail"),
    e = selected
  d.replaceChildren()
  if (!e) {
    d.append(
      node("h2", "Request details"),
      node("p", "Select a matching request to inspect its service span and byte offsets."),
    )
    return
  }
  const line = node("div", undefined, "line")
  const head = node("h2", "Request " + e.id)
  head.prepend(tag(e.i))
  line.append(head, node("strong", e.ok ? "Complete" : "Interrupted", e.ok ? "" : "bad"))
  d.append(line, node("p", e.method + " " + title(e.f.path) + " · HTTP " + e.status))
  const ns = (n) => fmt(n) + " ns"
  d.append(
    definitions([
      ["Connection", e.c],
      ["Start", ns(e.t)],
      ["End", ns(e.end)],
      ["Service", ns(e.duration)],
    ]),
  )
  d.append(
    node("h3", "File offsets"),
    definitions([
      ["Requested", e.range || "No Range"],
      ["Selected", e.len ? interval(e.off, e.off + e.len) : "—"],
      ["Written", e.written ? interval(e.off, e.limit) : "—"],
      ["Body", fmt(e.written) + " B"],
    ]),
  )
  if (e.written) {
    const button = node("button", "Zoom to written bytes")
    button.onclick = () => focusRange(e.off, e.limit)
    d.append(button)
    const regions = e.f.regions
    if (regions.length) {
      d.append(node("h3", "Parquet regions"))
      const labels = []
      for (let j = lowerEnd(regions, e.off); j < regions.length && regions[j][0] < e.limit; j++)
        labels.push(regions[j][2])
      const names = node("p", labels.slice(0, 8).join(" · ") || "No indexed region")
      d.append(names)
      if (labels.length > 8) {
        const more = node("button", "Show all " + fmt(labels.length) + " regions", "link")
        more.onclick = () => {
          names.textContent = labels.join(" · ")
          more.remove()
        }
        d.append(more)
      }
    }
  }
  d.append(
    node("p", "Times are relative to run start. Written bytes reflect server socket progress."),
  )
  d.scrollTop = 0
}
function choose(j) {
  const e = visible[j]
  if (!e) return
  if (e.f.path !== path) mapFile(e.f.path)
  selected = e
  if (e.written && (e.limit <= lo || e.off >= hi)) view(0n, size)
  const list = $("list")
  if (j * height < list.scrollTop) list.scrollTop = j * height
  else if ((j + 1) * height > list.scrollTop + list.clientHeight)
    list.scrollTop = (j + 1) * height - list.clientHeight
  detail()
  renderRows()
  redraw()
}
$("rows").onclick = (e) => {
  const row = e.target.closest(".row")
  if (row) {
    $("list").focus({ preventScroll: true })
    choose(+row.dataset.index)
  }
}
$("list").onkeydown = (e) => {
  const j = visible.indexOf(selected)
  const keys = {
    ArrowDown: j + 1,
    ArrowUp: j - 1,
    Home: 0,
    End: visible.length - 1,
    PageDown: min(visible.length - 1, j + 10),
    PageUp: max(0, j - 10),
  }
  if (Object.hasOwn(keys, e.key)) {
    e.preventDefault()
    choose(keys[e.key])
  } else if (e.key === "Enter" && selected?.written) focusRange(selected.off, selected.limit)
}
$("list").onscroll = renderRows
$("file").onchange = () => switchFile($("file").value)
function switchFile(p) {
  $("scope").value = "file"
  mapFile(p)
  filter()
}
for (const id of ["run", "kind", "search", "scope", "overlap"])
  $(id).oninput = () => {
    if (id === "scope") selection = null
    filter()
  }
$("window").onclick = () => {
  const content = dialog("Select byte interval")
  const a = node("input"),
    b = node("input"),
    apply = node("button", "Select and zoom")
  a.value = lo
  b.value = hi
  a.setAttribute("aria-label", "Inclusive start")
  b.setAttribute("aria-label", "Exclusive end")
  const message = node("p", "Start inclusive, end exclusive. File size " + fmt(size) + " bytes.")
  content.append(message, a, b, apply)
  apply.onclick = () => {
    if (
      ![a, b].every((input) => /^\d{1,19}$/.test(input.value)) ||
      BigInt(a.value) >= BigInt(b.value) ||
      BigInt(b.value) > size
    ) {
      message.textContent = "Enter integer offsets with 0 ≤ start < end ≤ " + fmt(size)
      return
    }
    selection = [BigInt(a.value), BigInt(b.value)]
    $("scope").value = "file"
    view(...selection)
    filter()
    $("dialog").close()
  }
}
function dialog(title) {
  $("title").textContent = title
  $("content").replaceChildren()
  $("dialog").showModal()
  return $("content")
}
$("files").onclick = () => {
  const content = dialog("Files · run totals by path")
  const table = node("table"),
    head = table.insertRow()
  for (const text of [
    "File",
    "Identity",
    "GETs",
    "Written bytes",
    "Unique bytes",
    "Repeated bytes",
  ])
    head.append(node("th", text))
  for (const p of paths) {
    const row = table.insertRow(),
      b = node("button", title(p), "link")
    b.onclick = () => {
      $("dialog").close()
      switchFile(p)
    }
    row.insertCell().append(b)
    row.insertCell().textContent = fileState(p)
    for (const k of ["get", "bytes", "unique", "repeated"]) {
      const values = runs.map((_, i) => fmt(metric(p, i, k)))
      const d = change(p, k)
      row.insertCell().textContent =
        values.join(" → ") + (pair && d ? " (" + sign(d) + fmt(abs(d)) + ")" : "")
    }
  }
  content.append(table)
}
$("help").onclick = () => {
  dialog("Navigation").append(
    definitions([
      ["Select written bytes", "Drag on map or click a byte"],
      ["Zoom", "Wheel or + / − on map"],
      ["Pan", "Shift-drag or ← / → on map"],
      ["Reset map", "Home on map"],
      ["Filter", "/"],
      ["Select request", "↑ / ↓ or Home / End in list"],
      ["Zoom to request", "Enter in list"],
      ["Clear region", "Escape"],
    ]),
    node(
      "p",
      "Map intervals exclude the right endpoint. Top and bottom halves of the difference track mark gains and losses. Purple indicates repeat depth. Tiny regions occupy at least one pixel. Zoom for exact boundaries. Request filters affect only the list.",
    ),
  )
}
$("about").onclick = () => {
  const content = dialog("Run details")
  for (const [i, r] of runs.entries()) {
    const f = r.files.get(path)
    content.append(
      node("h3", tags[i] + " · " + r.info.name),
      definitions([
        ["Exit", r.info.exit],
        ["Elapsed", fmt(r.totals.elapsed_ns) + " ns"],
        ["File", path === undefined ? "—" : title(path)],
        ["Size", f?.size >= 0n ? fmt(f.size) + " B" : "Unknown"],
        ["SHA-256", f?.hash || "Unavailable"],
        ["Parquet index", f?.regions.length ? fmt(f.regions.length) + " regions" : "Unavailable"],
      ]),
    )
  }
  content.append(
    node(
      "p",
      "HTTP service spans start at header dispatch and end at the last server write or failure. Time before dispatch and client consumption are outside these spans.",
    ),
  )
}
$("close").onclick = () => $("dialog").close()
document.onkeydown = (e) => {
  if ($("dialog").open) return
  if (e.key === "/" && e.target !== $("search")) {
    e.preventDefault()
    $("search").focus()
  }
  if (e.key === "Escape" && selection) {
    selection = null
    filter()
  }
}
new ResizeObserver(() => {
  redraw()
  renderRows()
}).observe($("grid"))
mapFile(paths[0])
filter()
