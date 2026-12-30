import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import sharp from "sharp"
import { count, escapeHtml, utcDate, utcTime } from "../format"

// The server has no fonts. This fontconfig file lists only the bundled one, so text is drawn the same on every
// machine. It has to be in the environment before libvips draws its first text. The font (SIL Open Font License,
// fonts/OFL.txt) is stored as gzipped hex: scripts/check-names.sh reads every file, and binary font data matches
// its patterns by chance.
const tmp = mkdtempSync(join(tmpdir(), "mako-fonts-"))
const conf = join(tmp, "fonts.conf")
const packed = readFileSync(new URL("./fonts/Inter.ttf.gz.hex", import.meta.url), "utf8")
writeFileSync(join(tmp, "Inter.ttf"), gunzipSync(Buffer.from(packed.replace(/\s/g, ""), "hex")))
writeFileSync(
  conf,
  `<fontconfig><dir>${escapeHtml(tmp)}</dir>` +
    `<cachedir>${escapeHtml(tmp)}</cachedir></fontconfig>`,
)
process.env.FONTCONFIG_FILE = conf
// macOS builds would read system fonts through CoreText otherwise.
process.env.PANGOCAIRO_BACKEND = "fontconfig"

const W = 800
const H = 622
const L = 34
const R = 766
/** The right edge of a plot with a value scale beside it. */
const PR = 664
const INK = "#F3E8CD"
const DIM = "#A9A694"
const GRID = "#26304a"
export const COLORS = {
  warm: "#F2894A",
  cool: "#45B5AE",
  up: "#B5CC3A",
  down: "#F0654F",
  cream: "#F3E8CD",
  lime: "#B5CC3A",
  other: "#56617F",
} as const
export type Color = keyof typeof COLORS

/** A total above mirrored bars: the first on the left, the second on the right in the lower bars' color. */
type Side = { total: string; label: string; color?: Color }

export type Head = {
  title: string
  ca?: string
  verified?: boolean
  /** What the chart shows and its period. */
  what: string
  big?: string
  /** A signed change, such as "+175%". */
  change?: string
}
/** The time a plot spans: whole days, or hours. */
export type Axis = { from: number; to: number; hourly?: boolean }
export type Point = [number, number]
export type Stack = { label?: string; color: Color; values: number[] }
export type RankRow = {
  label: string
  value: number
  text: string
  ca?: string
  verified?: boolean
  color?: Color
}

export type Chart =
  | {
      type: "overview"
      head: Head
      axis: Axis
      panels: { label: string; total: string; values: number[]; color: Color }[]
    }
  | {
      type: "line"
      head: Head
      axis: Axis
      points: Point[]
      /** Seconds without a point after which the line breaks. */
      gap: number
      color: Color
      fmt: (v: number) => string
      mark?: { value: number; label: string }
      bars?: number[]
      barsNote?: string
    }
  | { type: "bars"; head: Head; axis: Axis; series: Stack[]; fmt: (v: number) => string }
  | {
      type: "mirror"
      head: Head
      axis: Axis
      up: number[]
      down: number[]
      /** The one or two totals above the bars, and their labels. */
      sides: [Side] | [Side, Side]
    }
  | { type: "rank"; head: Head; rows: RankRow[] }
  | {
      type: "scatter"
      head: Head
      axis: Axis
      dots: Point[]
      floor: Point[]
      gap: number
      fmt: (v: number) => string
    }

/** Characters XML cannot hold. */
const NOT_XML = /[^\t\n\r\u{20}-\u{d7ff}\u{e000}-\u{fffd}\u{10000}-\u{10ffff}]/gu
const esc = (s: string) => escapeHtml(s.replace(NOT_XML, "")).replaceAll("'", "&apos;")

/** Inter Bold's advance widths in ems, as [width, characters]. Regular text is a little narrower. */
const ADVANCES: [number, string][] = [
  [0.22, " "],
  [0.25, "!,.:;ijl"],
  [0.26, "I"],
  [0.27, "₁"],
  [0.28, "'"],
  [0.3, "\\`"],
  [0.33, "f"],
  [0.34, "()[]t"],
  [0.35, "|"],
  [0.37, "/₇"],
  [0.38, "r"],
  [0.39, "1"],
  [0.4, "₂₄₅"],
  [0.41, "₃₆₈₉"],
  [0.43, "₀"],
  [0.44, "{}"],
  [0.45, "-"],
  [0.47, "^"],
  [0.48, '"_'],
  [0.52, "s"],
  [0.53, "z"],
  [0.54, "x"],
  [0.55, "k"],
  [0.56, "Lacvy"],
  [0.57, "7?Je"],
  [0.59, "Fhnou"],
  [0.6, "25bdgpq"],
  [0.61, "E"],
  [0.62, "3689"],
  [0.63, "#"],
  [0.64, "PTZ₮"],
  [0.65, "0&*BR"],
  [0.66, "4$+<=>S~"],
  [0.69, "KY"],
  [0.7, "X"],
  [0.71, "DU"],
  [0.72, "H"],
  [0.73, "ACNVΛ"],
  [0.74, "G…"],
  [0.75, "OQ"],
  [0.82, "w"],
  [0.89, "m"],
  [0.9, "M"],
  [0.94, "%"],
  [1.01, "@"],
  [1.02, "W"],
]
const ADVANCE = new Map(ADVANCES.flatMap(([w, chars]) => [...chars].map((c) => [c, w] as const)))

/** A string's width in Inter. A character outside the table counts as a full em. */
function width(s: string, size: number): number {
  let n = 0
  for (const c of s) n += ADVANCE.get(c) ?? 1
  return n * size
}

const SUB = "₀₁₂₃₄₅₆₇₈₉"

/** A price's zeros after the point as a small count: "$0.000061" is "$0.0₄61". */
const countZeros = (s: string) =>
  s.replace(/(?<![\d,.])0\.(0{3,})(?=\d)/g, (_, zeros: string) => {
    const n = [...String(zeros.length)].map((d) => SUB[Number(d)]).join("")
    return `0.0${n}`
  })

/** The string cut with "…" to fit `max` pixels. */
export function clip(s: string, size: number, max: number): string {
  if (width(s, size) <= max) return s
  const chars = [...s]
  while (chars.length > 1 && width(`${chars.join("")}…`, size) > max) chars.pop()
  return `${chars.join("")}…`
}

type TextOpts = { f?: string; s?: number; w?: number; a?: "start" | "middle" | "end" }
const tx = (x: number, y: number, s: string, o: TextOpts = {}) =>
  `<text x="${x}" y="${y}" fill="${o.f ?? DIM}" font-family="Inter" font-size="${o.s ?? 25}" font-weight="${o.w ?? 400}" text-anchor="${o.a ?? "start"}">${esc(s)}</text>`

const badge = (x: number, y: number, size: number) =>
  `<g transform="translate(${x} ${y}) scale(${size / 24})"><circle cx="12" cy="12" r="11" fill="#3B8EDB"/><path d="M7 12.5l3.5 3.5L17 9" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></g>`

const hline = (y: number, x1 = L, x2 = PR) =>
  `<line x1="${x1}" x2="${x2}" y1="${y}" y2="${y}" stroke="${GRID}" stroke-width="2"/>`

const fill = (c: Color) => (c === "warm" || c === "cool" ? `url(#${c})` : COLORS[c])

function head(h: Head): string {
  const what = clip(h.what, 25, 420)
  const mark = h.verified ? 34 : 0
  // A token no source names is titled by its address already.
  const address = h.ca === h.title ? undefined : h.ca
  const ca = address ? width(address, 22) + 8 : 0
  // The name gives way to the badge, the CA and the chart's label.
  const title = clip(h.title, 34, R - L - width(what, 25) - mark - ca - 30)
  const after = L + width(title, 34) + 6
  let out = tx(L, 54, title, { f: INK, s: 34, w: 700 }) + tx(R, 52, what, { a: "end" })
  if (h.verified) out += badge(after, 28, 28)
  if (address) out += tx(after + mark + 4, 52, address, { s: 22 })
  if (h.big) out += tx(L, 112, countZeros(h.big), { f: INK, s: 48, w: 700 })
  if (h.change) {
    const color = h.change.startsWith("-") ? COLORS.down : COLORS.up
    out += tx(R, 110, h.change, { f: color, s: 30, w: 600, a: "end" })
  }
  return out
}

const x = (a: Axis, t: number, right = PR) => L + ((right - L) * (t - a.from)) / (a.to - a.from)

/** Four labels: times over a day of hours, else days, each under the middle of its bar. */
function dates(a: Axis, y = 520, right = PR): string {
  const span = a.to - a.from
  const days = a.hourly ? 0 : Math.round(span / 86_400)
  // Up to a week, every day is named under its bar; otherwise four dates or times are.
  const every = !a.hourly && days <= 7
  const picks = a.hourly
    ? [0, 1, 2, 3].map((i) => (span * i) / 3)
    : every
      ? Array.from({ length: days }, (_, d) => d * 86_400)
      : [0, 1, 2, 3].map((i) => Math.round(((days - 1) * i) / 3) * 86_400)
  const labels = picks.map((t) =>
    a.hourly ? utcTime(a.from + t).replace(" UTC", "") : utcDate(a.from + t),
  )
  // Seven wide dates need a smaller size to stay apart.
  const slot = (right - L) / days - 6
  const size = every
    ? Math.min(25, Math.floor(slot / Math.max(...labels.map((l) => width(l, 1)))))
    : 25
  return picks
    .map((t, i) => {
      // The first and last of four stay inside the chart.
      const edge = every ? null : i === 0 ? L : i === picks.length - 1 ? right : null
      const at = edge ?? x(a, a.from + t + (a.hourly ? 0 : 43_200), right)
      return tx(at, y, labels[i]!, {
        s: size,
        a: edge === L ? "start" : edge === right ? "end" : "middle",
      })
    })
    .join("")
}

/** Up to three round values below `max`; only whole ones for things that are counted. */
function ticks(max: number, whole: boolean): number[] {
  if (!(max > 0)) return []
  const rough = max / 3
  const unit = 10 ** Math.floor(Math.log10(rough))
  const steps = [1, 2, 2.5, 5, 10].map((m) => m * unit)
  const step = steps.find((s) => s >= rough && (!whole || Number.isInteger(s))) ?? 1
  const out: number[] = []
  for (let v = step; v <= max; v += step) out.push(Number(v.toPrecision(12)))
  return out
}

/** Value lines and their labels. A label wider than `room` is set smaller. */
const scale = (max: number, y0: number, y1: number, fmt: (v: number) => string, room = R - PR) =>
  // Count charts are the ones labelled with `count`.
  ticks(max, fmt === count)
    .map((v) => {
      const y = y1 - (v / max) * (y1 - y0)
      // A label wider than its margin covers the chart, so it loses its unit, which the header names.
      const full = countZeros(fmt(v))
      const label = width(full, 23) > R - PR ? full.split(" ")[0]! : full
      // The labels are regular weight, a little narrower than the widths measured in bold.
      const size = Math.min(23, Math.floor((room / (width(label, 1) * 0.93)) * 10) / 10)
      return hline(y) + tx(R, y + 8, label, { s: size, a: "end" })
    })
    .join("")

/** Bars from the baseline `y0` upwards, each series on top of the one before. */
function bars(
  series: Stack[],
  x0: number,
  x1: number,
  y0: number,
  h: number,
  max?: number,
): string {
  const n = series[0]?.values.length ?? 0
  if (n === 0) return ""
  const top = max ?? Math.max(...series[0]!.values.map((_, i) => sumAt(series, i)))
  if (!(top > 0)) return ""
  const w = (x1 - x0) / n
  const gap = Math.min(1.5, w / 6)
  let out = ""
  for (let i = 0; i < n; i++) {
    let y = y0
    for (const s of series) {
      const v = s.values[i]!
      if (!(v > 0)) continue
      const bh = Math.max((v / top) * h, 2)
      y -= bh
      out += `<rect class="bar" x="${(x0 + i * w + gap).toFixed(1)}" y="${y.toFixed(1)}" width="${(w - 2 * gap).toFixed(1)}" height="${bh.toFixed(1)}" rx="${series.length > 1 ? 0 : 3}" fill="${fill(s.color)}"/>`
    }
  }
  return out
}
const sumAt = (series: Stack[], i: number) => series.reduce((a, s) => a + s.values[i]!, 0)

/** Runs of points no more than `gap` seconds apart. */
function runs(points: Point[], gap: number): Point[][] {
  const out: Point[][] = []
  let last: number | undefined
  for (const p of points) {
    if (last === undefined || p[0] - last >= gap) out.push([])
    out.at(-1)!.push(p)
    last = p[0]
  }
  return out
}

function path(
  a: Axis,
  points: Point[],
  gap: number,
  y: (v: number) => number,
  c: Color,
  shade = false,
): string {
  const color = COLORS[c]
  const dot = (p: Point, r: number) =>
    `<circle class="dot" cx="${x(a, p[0]).toFixed(1)}" cy="${y(p[1]).toFixed(1)}" r="${r}" fill="${color}"/>`
  return runs(points, gap)
    .map((run) => {
      // A point with no neighbour has no line to be part of.
      if (run.length === 1) return dot(run[0]!, 5)
      const d = `M${run.map((p) => `${x(a, p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`).join("L")}`
      const stroke = `fill="none" stroke="${color}" stroke-linejoin="round" stroke-linecap="round"`
      // The area under the line and a soft glow behind it, for the price-like charts.
      const under = shade
        ? `<path d="${d}L${x(a, run.at(-1)![0]).toFixed(1)} ${y(0)}L${x(a, run[0]![0]).toFixed(1)} ${y(0)}Z" fill="url(#${c}-fade)"/>` +
          `<path d="${d}" ${stroke} stroke-width="8" opacity=".55" filter="url(#glow)"/>`
        : ""
      return `${under}<path class="run" d="${d}" ${stroke} stroke-width="4"/>`
    })
    .join("")
}

const empty = () => tx(W / 2, 320, "No data for this period", { a: "middle", s: 28 })

function body(c: Chart): string {
  switch (c.type) {
    case "overview":
      return (
        c.panels
          .map((p, i) => {
            const y = 78 + i * 214
            return (
              tx(L, y + 30, p.label, { s: 27 }) +
              tx(R, y + 34, p.total, { f: INK, s: 42, w: 700, a: "end" }) +
              hline(y + 196, L, R) +
              bars([{ color: p.color, values: p.values }], L, R, y + 195, 135)
            )
          })
          .join("") + dates(c.axis, 520, R)
      )
    case "line": {
      if (c.points.length === 0) return empty() + dates(c.axis)
      const max = Math.max(...c.points.map((p) => p[1]), c.mark?.value ?? 0) * 1.08 || 1
      const bottom = c.bars ? 390 : 470
      const y = (v: number) => bottom - (v / max) * (bottom - 140)
      const end = c.points.at(-1)!
      // The end dot and its halo reach 16 px past the plot, so these labels have less room.
      let out = scale(max, 140, bottom, c.fmt, R - PR - 19)
      if (c.mark) {
        const my = y(c.mark.value)
        out +=
          `<line x1="${L}" x2="${PR}" y1="${my}" y2="${my}" stroke="${COLORS.up}" stroke-width="2" stroke-dasharray="6 6"/>` +
          tx(L, my - 8, c.mark.label, { f: COLORS.up, s: 20 })
      }
      out += path(c.axis, c.points, c.gap, y, c.color, true)
      out += `<circle cx="${x(c.axis, end[0]).toFixed(1)}" cy="${y(end[1]).toFixed(1)}" r="16" fill="${COLORS[c.color]}" opacity=".3"/>`
      out += `<circle cx="${x(c.axis, end[0]).toFixed(1)}" cy="${y(end[1]).toFixed(1)}" r="8" fill="${INK}"/>`
      if (c.bars) out += bars([{ color: c.color, values: c.bars }], L, PR, 482, 72)
      if (c.barsNote) out += tx(L, 548, c.barsNote, { s: 20 })
      return out + dates(c.axis)
    }
    case "bars": {
      const n = c.series[0]?.values.length ?? 0
      const max = Math.max(0, ...Array.from({ length: n }, (_, i) => sumAt(c.series, i)))
      // The legend reads from the top layer down.
      const legend = c.series.filter((s) => s.label !== undefined).reverse()
      const top = legend.length > 0 ? 190 : 150
      let lx = L
      const keys = legend
        .map((s) => {
          const label = clip(s.label!, 23, 100)
          const key =
            `<rect x="${lx}" y="137" width="20" height="20" rx="5" fill="${COLORS[s.color]}"/>` +
            tx(lx + 28, 156, label, { f: INK, s: 23 })
          lx += 28 + width(label, 23) + 24
          return key
        })
        .join("")
      if (!(max > 0)) return empty() + dates(c.axis)
      return (
        keys +
        scale(max * 1.05, top, 482, c.fmt) +
        bars(c.series, L, PR, 482, 482 - top, max * 1.05) +
        dates(c.axis)
      )
    }
    case "mirror": {
      const max = Math.max(0, ...c.up, ...c.down)
      const [a, b] = c.sides
      let out =
        tx(L, 112, countZeros(a.total), { f: COLORS[a.color ?? "cool"], s: 44, w: 700 }) +
        tx(L, 144, a.label, { s: 23 })
      if (b)
        out +=
          tx(R, 112, b.total, { f: COLORS.down, s: 44, w: 700, a: "end" }) +
          tx(R, 144, b.label, { s: 23, a: "end" })
      if (!(max > 0)) return out + empty() + dates(c.axis, 520, R)
      const w = (R - L) / c.up.length
      const gap = Math.min(1.5, w / 6)
      for (let i = 0; i < c.up.length; i++) {
        const u = Math.max((c.up[i]! / max) * 150, 2)
        const d = Math.max((c.down[i]! / max) * 150, 2)
        const at = (L + i * w + gap).toFixed(1)
        const bw = (w - 2 * gap).toFixed(1)
        out +=
          `<rect x="${at}" y="${(321 - u).toFixed(1)}" width="${bw}" height="${u.toFixed(1)}" rx="3" fill="${COLORS.cool}"/>` +
          `<rect x="${at}" y="325" width="${bw}" height="${d.toFixed(1)}" rx="3" fill="${COLORS.down}"/>`
      }
      return out + dates(c.axis, 520, R)
    }
    case "rank": {
      if (c.rows.length === 0) return empty()
      const top = c.head.big ? 130 : 84
      const step = Math.min(56, Math.floor((556 - top) / c.rows.length))
      const max = Math.max(...c.rows.map((r) => r.value))
      // The longest bar gives way until every value ends 12 px before its address.
      const longest = Math.min(
        250,
        ...c.rows
          .filter((r) => r.ca && r.value > 0)
          .map((r) => ((R - width(r.ca!, 20) - 12 - width(r.text, 25) - 262) * max) / r.value),
      )
      return c.rows
        .map((r, i) => {
          const y = top + i * step
          const bw = max > 0 ? Math.max((r.value / max) * longest, 6) : 6
          // A short address is never cut; it fits at a smaller size.
          const isAddress = r.label.startsWith("0x")
          const size = isAddress ? 23 : 27
          const label = isAddress ? r.label : clip(r.label, size, r.verified ? 140 : 170)
          return (
            tx(L, y + 33, String(i + 1)) +
            tx(L + 34, y + 33, label, { f: INK, s: size, w: 600 }) +
            (r.verified ? badge(L + 38 + width(label, size), y + 11, 26) : "") +
            `<rect x="250" y="${y + 8}" width="${bw.toFixed(1)}" height="${Math.min(34, step - 12)}" rx="4" fill="${r.color ? COLORS[r.color] : "url(#warmx)"}"/>` +
            tx(262 + bw, y + 34, r.text, { f: INK, s: 25 }) +
            (r.ca ? tx(R, y + 33, r.ca, { s: 20, a: "end" }) : "")
          )
        })
        .join("")
    }
    case "scatter": {
      if (c.dots.length === 0) return empty() + dates(c.axis)
      const sorted = c.dots.map((d) => d[1]).sort((p, q) => p - q)
      // A few sales far above the rest would flatten every other dot; they are counted below the chart.
      const cap = sorted[Math.floor((sorted.length - 1) * 0.98)]! * 1.25 || 1
      const y = (v: number) => 470 - (Math.min(v, cap) / cap) * 330
      const under = c.dots.filter((d) => d[1] <= cap)
      const hidden = c.dots.length - under.length
      // One dot per 8 px cell: more would cover each other, and tens of thousands take many seconds to draw.
      const shown = [
        ...new Map(
          under.map((d) => [`${Math.round(x(c.axis, d[0]) / 8)},${Math.round(y(d[1]) / 8)}`, d]),
        ).values(),
      ]
      return (
        scale(cap, 140, 470, c.fmt) +
        path(
          c.axis,
          c.floor.filter((p) => p[1] <= cap),
          c.gap,
          y,
          "cream",
        ) +
        shown
          .map(
            (d) =>
              `<circle class="sale" cx="${x(c.axis, d[0]).toFixed(1)}" cy="${y(d[1]).toFixed(1)}" r="5" fill="${COLORS.cool}" opacity=".6"/>`,
          )
          .join("") +
        dates(c.axis) +
        (hidden > 0 ? tx(L, 548, `${hidden} sales above ${c.fmt(cap)} not shown`, { s: 20 }) : "")
      )
    }
  }
}

/** The MAKO avatar, drawn on its own 640 px square and clipped to a disc. */
const AVATAR = [
  `<rect width="640" height="640" fill="${COLORS.lime}"/>`,
  // The fin, then its darker back edge.
  `<path d="M103 448C165 300 280 165 409 90C382 225 405 370 499 448Z" fill="#C23A2E"/>`,
  `<path d="M409 90C382 225 405 370 499 448H434C350 355 355 230 409 90Z" fill="#7F1F19"/>`,
  // The waterline and the two lines under it.
  `<path d="M0 448H640V486H0ZM333 519H640V537H333ZM423 563H640V582H423Z" fill="#0E1322"/>`,
].join("")
const footer =
  `<rect y="562" width="${W}" height="60" fill="#0B0F1B"/><clipPath id="disc"><circle cx="54" cy="592" r="20"/></clipPath>` +
  `<g clip-path="url(#disc)"><g transform="translate(34 572) scale(${40 / 640})">${AVATAR}</g></g>` +
  tx(86, 601, "MΛKO | Ink alerts", { f: INK, s: 25, w: 700 }) +
  tx(R, 601, "@makoinkbot", { f: COLORS.up, s: 25, w: 600, a: "end" })

const gradient = (id: string, from: string, to: string, dir = 'x1="0" y1="0" x2="0" y2="1"') =>
  `<linearGradient id="${id}" ${dir}><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient>`
const fade = (id: string, from: string, to: string) =>
  `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${from}" stop-opacity=".5"/><stop offset="1" stop-color="${to}" stop-opacity="0"/></linearGradient>`
const GLOW = `<filter id="glow" x="-10%" y="-30%" width="120%" height="160%"><feGaussianBlur stdDeviation="9"/></filter>`
const DEFS = `<defs>${GLOW}${fade("warm-fade", "#F2894A", "#C23A2E")}${fade("cool-fade", "#45B5AE", "#1F5F63")}${
  gradient("bg", "#1A2236", "#0E1322", 'x1="0" y1="0" x2="1" y2="1"') +
  gradient("warm", "#F7A05C", "#C23A2E") +
  gradient("cool", "#5CCFC7", "#1F5F63") +
  gradient("warmx", "#C23A2E", "#F7A05C", "")
}</defs>`

/** The chart as an SVG document, twice the layout's size. */
export const svgOf = (c: Chart): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W * 2}" height="${H * 2}" viewBox="0 0 ${W} ${H}">${DEFS}<rect width="${W}" height="${H}" fill="url(#bg)"/>${head(c.head)}${body(c)}${footer}</svg>`

export const renderChart = (c: Chart): Promise<Buffer> =>
  sharp(Buffer.from(svgOf(c)))
    .png()
    .toBuffer()
