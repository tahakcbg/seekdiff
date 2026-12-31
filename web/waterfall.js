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
      filter(true)
    }
    if (key === "end") {
      b.title = $("align").checked
        ? "Aligned at the first matching request of each run. Sort by original end time."
        : "Server spans from first matching start to last matching end. Sort by end time."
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
function filter(preserve = false) {
  const list = $("list")
  const anchor = preserve && selected ? visible.indexOf(selected) * height - list.scrollTop : 0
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
  const first = runs.map(() => null)
  const last = runs.map(() => 0n)
  for (const e of visible) {
    first[e.i] = min(first[e.i] ?? e.t, e.t)
    last[e.i] = max(last[e.i], e.end)
  }
  const earliest = first.filter((t) => t !== null).reduce(min, last.reduce(max, 0n))
  origins = first.map((t) => ($("align").checked ? (t ?? 0n) : earliest))
  timeSpan = last.reduce((length, end, i) => max(length, end - origins[i]), 0n)
  $("count").textContent = fmt(visible.length) + " of " + fmt(events.length)
  $("rows").style.height = visible.length * height + "px"
  const index = preserve && selected ? visible.indexOf(selected) : -1
  if (index < 0) {
    list.scrollTop = 0
    if (visible.length && visible[0].f.path !== path) mapFile(visible[0].f.path)
    selected = visible[0] || null
  } else if (anchor >= 0 && anchor < list.clientHeight) {
    list.scrollTop = index * height - anchor
  }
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
    if (!e.duration) mark.classList.add("instant")
    const scale = timeSpan || 1n
    const x = ((e.t - origins[e.i]) * 100000n) / scale
    mark.style.left = "min(" + Number(x) / 1000 + "%, calc(100% - 2px))"
    mark.style.width = Number((e.duration * 100000n) / scale) / 1000 + "%"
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
      e.method === "HEAD"
        ? ["Representation", e.status === 200 ? fmt(e.len) + " B" : "—"]
        : ["Selected", e.len ? interval(e.off, e.off + e.len) : "—"],
      ["Written", e.written ? interval(e.off, e.limit) : "—"],
      ["Body", e.method === "HEAD" ? "None (HEAD)" : fmt(e.written) + " B"],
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
