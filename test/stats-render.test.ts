import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sharp from "sharp"
import { describe, expect, it } from "vitest"
import { type Chart, clip, renderChart, svgOf } from "../src/stats/render"

const DAY = 86_400
const axis = { from: 1_790_000_000, to: 1_790_000_000 + 30 * DAY }
const head = { title: "HKT", ca: "0xcf01…8258", what: "Price, 30d", big: "$0.0087" }
const line = (points: [number, number][]): Chart => ({
  type: "line",
  head,
  axis,
  points,
  gap: 2.5 * DAY,
  color: "warm",
  fmt: (v) => `$${v}`,
})
const paths = (svg: string) => svg.match(/<path class="run"/g)?.length ?? 0
const dots = (svg: string) => svg.match(/<circle class="dot"/g)?.length ?? 0

describe("line charts", () => {
  it("says so when there is no data (synthetic)", () => {
    expect(svgOf(line([]))).toContain("No data for this period")
  })
  it("draws one point as a dot (synthetic)", () => {
    const svg = svgOf(line([[axis.from + DAY, 2]]))
    expect(dots(svg)).toBe(1)
    expect(svg).not.toContain("NaN")
  })
  it("breaks the line at a gap (synthetic)", () => {
    const t = (d: number): [number, number] => [axis.from + d * DAY, 1 + d]
    expect(paths(svgOf(line([t(0), t(1), t(2)])))).toBe(1)
    expect(paths(svgOf(line([t(0), t(1), t(10), t(11)])))).toBe(2)
  })
  it("starts where the history starts when it is shorter than the range (synthetic)", () => {
    const svg = svgOf(
      line([
        [axis.from + 15 * DAY, 1],
        [axis.from + 16 * DAY, 2],
      ]),
    )
    // Half way along the 34..664 plot.
    expect(svg).toContain("M349.0 ")
  })
})

describe("names", () => {
  const evil = `<b a="1">&'\u0000\ud800`
  it("escapes a name in the image (synthetic)", async () => {
    const chart: Chart = {
      type: "rank",
      head: { title: evil, what: "Volume, 30d" },
      rows: [{ label: evil, value: 1, text: "$1", ca: "0xcf01…8258" }],
    }
    const svg = svgOf(chart)
    expect(svg).not.toContain("<b a=")
    expect(svg).toContain("&lt;b a=&quot;1&quot;&gt;&amp;")
    // librsvg rejects malformed XML, so a render proves the document holds.
    expect((await renderChart(chart)).subarray(1, 4).toString()).toBe("PNG")
  })
  it("cuts a long name and keeps the CA (synthetic)", () => {
    const long = "W".repeat(80)
    const svg = svgOf({ ...line([]), head: { ...head, title: long } })
    expect(svg).not.toContain(long)
    expect(svg).toContain("…")
    expect(svg).toContain("0xcf01…8258")
    expect(clip("HKT", 34, 300)).toBe("HKT")
  })
})

describe("fonts", () => {
  const sample: Chart = {
    type: "rank",
    head: { title: "MΛKO … ₮", what: "Volume, 30d" },
    rows: [{ label: "漢字", value: 1, text: "$1" }],
  }

  it("draws text with the bundled font only, also where the system offers none (synthetic)", async () => {
    // A separate process whose own fontconfig setup lists no font at all: the renderer replaces it.
    const dir = mkdtempSync(join(tmpdir(), "no-fonts-"))
    const none = join(dir, "none.conf")
    writeFileSync(none, "<fontconfig></fontconfig>")
    const script = join(dir, "render.mts")
    const render = new URL("../src/stats/render.ts", import.meta.url).href
    writeFileSync(
      script,
      `import { renderChart } from ${JSON.stringify(render)}
process.stdout.write((await renderChart(${JSON.stringify(sample)})).toString("base64"))`,
    )
    const out = execFileSync(process.execPath, ["--import", "tsx", script], {
      env: { PATH: process.env.PATH, FONTCONFIG_FILE: none },
      cwd: new URL("..", import.meta.url),
      maxBuffer: 10_000_000,
    })
    const there = await sharp(Buffer.from(out.toString(), "base64")).raw().toBuffer()
    const here = await sharp(await renderChart(sample))
      .raw()
      .toBuffer()
    expect(there.equals(here)).toBe(true)
    // Text is really drawn: an image without its texts differs.
    const blank = await sharp(Buffer.from(svgOf(sample).replace(/<text[\s\S]*?<\/text>/g, "")))
      .raw()
      .toBuffer()
    expect(here.equals(blank)).toBe(false)
  })

  it("has Λ, … and ₮ (synthetic)", async () => {
    // A missing glyph is drawn as a box with its code, the same size for any two missing characters.
    const draw = async (c: string) =>
      sharp(await renderChart({ ...sample, head: { title: c, what: "" }, rows: [] }))
        .raw()
        .toBuffer()
    for (const c of ["Λ", "…", "₮"]) {
      expect((await draw(c)).equals(await draw("\ue000"))).toBe(false)
    }
  })
})

describe("sale dots", () => {
  const scatter = (dots: [number, number][]): Chart => ({
    type: "scatter",
    head,
    axis,
    dots,
    floor: [],
    gap: 2.5 * DAY,
    fmt: (v) => `${v} ETH`,
  })
  const sales = (svg: string) => svg.match(/<circle class="sale"/g)?.length ?? 0

  it("draws sales that share a spot once (synthetic)", () => {
    const same = Array.from({ length: 5000 }, (_, i): [number, number] => [axis.from + DAY + i, 1])
    expect(sales(svgOf(scatter(same)))).toBeLessThan(5)
  })
  it("draws every sale that has its own spot (synthetic)", () => {
    const apart = Array.from({ length: 20 }, (_, i): [number, number] => [
      axis.from + i * DAY,
      i + 1,
    ])
    expect(sales(svgOf(scatter(apart)))).toBe(20)
  })
})

describe("headings", () => {
  it("shows the whole chart label beside a ticker and its CA (synthetic)", () => {
    for (const what of ["Unique wallets per day, 30d", "Money in minus money out, 90d"])
      expect(svgOf({ ...line([]), head: { ...head, verified: true, what } })).toContain(what)
  })
})

describe("addresses", () => {
  it("shows a holder's short address whole (synthetic)", () => {
    const svg = svgOf({
      type: "rank",
      head,
      rows: [{ label: "0x0000…00f1", value: 1, text: "1" }],
    })
    expect(svg).toContain(">0x0000…00f1<")
  })
  it("prints an unnamed token's address once (synthetic)", () => {
    const svg = svgOf({ ...line([]), head: { ...head, title: "0xcf01…8258" } })
    expect(svg.match(/0xcf01…8258/g)).toHaveLength(1)
  })
})

describe("the space after a name", () => {
  /** The name's drawn width in pixels, as the renderer's font sets it. */
  async function drawn(name: string) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="80"><text x="10" y="54" font-family="Inter" font-size="34" font-weight="700">${name}</text></svg>`
    const { info } = await sharp(Buffer.from(svg))
      .png()
      .trim()
      .toBuffer({ resolveWithObject: true })
    return info.width
  }
  it("is small for narrow and wide names, and never overlaps (synthetic)", async () => {
    for (const title of ["Thinkers", "THINK", "HKT", "WWWWW", "illil", "Ink Bunnies"]) {
      const svg = svgOf({ ...line([]), head: { ...head, title, verified: true } })
      const badgeAt = Number(svg.match(/<g transform="translate\(([\d.]+) 28\)/)![1])
      const gap = badgeAt - (34 + (await drawn(title)))
      expect(gap, title).toBeGreaterThan(2)
      expect(gap, title).toBeLessThan(14)
    }
  })
})

describe("axis labels", () => {
  it("drop a long currency name, which would cover the chart (synthetic)", () => {
    const svg = svgOf({
      type: "bars",
      head,
      axis,
      series: [{ color: "warm", values: [1, 4] }],
      fmt: (v) => `${v.toFixed(2)} wNVDAx`,
    })
    expect(svg).toContain(">2.00<")
    expect(svg).not.toContain("wNVDAx<")
  })
})
