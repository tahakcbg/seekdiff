function switchFile(p) {
  $("scope").value = "file"
  mapFile(p)
  filter()
}
for (const id of ["run", "kind", "search", "scope", "overlap", "align"])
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
      "Map intervals exclude the right endpoint. Coverage Δ shows new bytes above shared bytes and removed bytes below. Purple above or below center shows greater depth in B or A respectively. Tiny regions occupy at least one pixel. Zoom for exact boundaries. Request filters affect only the list.",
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
