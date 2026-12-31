const canvas = $("map"),
  ctx = canvas.getContext("2d")
const left = 105
let width = 1,
  tracks = [],
  drag = null
let mapCache, lanes, showDelta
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
  hideTip()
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
  $("optIn").hidden = !["Changed", "Unverified"].includes(state)
  $("showDelta").checked = false
  updateDelta()
  $("reason").textContent =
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
function updateDelta() {
  showDelta = pair && ($("optIn").hidden || $("showDelta").checked)
  for (const legend of document.querySelectorAll(".delta")) legend.hidden = !showDelta
  mapCache = null
}
$("showDelta").onchange = () => {
  updateDelta()
  hideTip()
  redraw()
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
  const boundaries = lanes.map(() => new Uint8Array(width))
  for (const e of fileEvents) {
    if (e.method !== "GET" || !e.len || e.off >= hi) continue
    const end = e.off + e.len
    if (end <= lo) continue
    if (e.off >= lo) boundaries[e.i][pixel(e.off)] = 1
    if (end <= hi) boundaries[e.i][min(width - 1, pixel(end))] = 1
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
  const delta = showDelta ? track(fileState(path) === "Same" ? "Coverage Δ" : "Offset Δ", 16) : null
  const depth = track("Read depth", pair ? 24 : 14)
  const sharedIndex = fileState(path) === "Same"
  const meta = runs.map((r, i) =>
    r.files.get(path)?.regions.length && (!i || !sharedIndex)
      ? track(!pair || sharedIndex ? "Parquet" : (i ? "B" : "A") + " · Parquet", 16)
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
    if (row === depth && pair) {
      ctx.fillStyle = colors[0]
      ctx.fillText("A", left - 17, row.y + 6)
      ctx.fillStyle = colors[1]
      ctx.fillText("B", left - 17, row.y + 19)
    }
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
      if (length > 10 && length > ctx.measureText(name).width + 10)
        ctx.fillText(name, x + 5, row.y + 7)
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
  hideTip()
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
  const col = min(Math.floor(x), width - 1)
  const low = offset(col)
  const high = lo + ((hi - lo) * BigInt(col + 1) + BigInt(width - 1)) / BigInt(width)
  const text = ["Byte " + fmt(pos)]
  if (high - low > 1n && raster) {
    const peak = raster.depth.map((row) => row[col] + "×").join(" / ")
    text.push("Pixel peak " + peak)
    if (showDelta) {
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
  const shared = fileState(path) === "Same"
  for (const [i, r] of runs.entries()) {
    const f = r.files.get(path)
    const n = s && s[0] <= pos ? s[i + 2] : 0
    const label = !f
      ? "absent"
      : f.size < 0n
        ? "unknown size"
        : pos >= f.size
          ? "outside file"
          : n + "× written"
    text.push(tags[i] + "  " + label)
    if (f?.regions.length && (!shared || i === 1)) {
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
