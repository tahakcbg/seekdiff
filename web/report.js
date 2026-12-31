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
let origins, timeSpan
