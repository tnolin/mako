import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sharp from "sharp"
import { describe, expect, it } from "vitest"
import { count, utcDate } from "../src/format"
import { type Chart, clip, renderChart, svgOf } from "../src/stats/render"

const DAY = 86_400
const axis = { from: 1_790_000_000, to: 1_790_000_000 + 30 * DAY }
const head = { title: "HKT", ca: "0xcf01…8258", what: "Price, 30d", big: "$0.0087" }
const line = (points: [number, number][]): Extract<Chart, { type: "line" }> => ({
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

  it("has Λ, …, ₮ and subscript digits (synthetic)", async () => {
    // A missing glyph is drawn as a box with its code, the same size for any two missing characters.
    const draw = async (c: string) =>
      sharp(await renderChart({ ...sample, head: { title: c, what: "" }, rows: [] }))
        .raw()
        .toBuffer()
    for (const c of ["Λ", "…", "₮", ..."₀₁₂₃₄₅₆₇₈₉"]) {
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

describe("dates", () => {
  const from = 1_790_000_000 - (1_790_000_000 % DAY)
  const chart = (days: number) =>
    svgOf({
      type: "bars",
      head,
      axis: { from, to: from + days * DAY },
      series: [{ color: "warm", values: Array.from({ length: days }, () => 1) }],
      fmt: String,
    })
  const labels = (svg: string) =>
    [...svg.matchAll(/<text x="([\d.]+)" y="520"[^>]*text-anchor="(\w+)">([^<]+)</g)].map((m) => ({
      x: Number(m[1]),
      anchor: m[2],
      text: m[3],
    }))
  const centres = (svg: string) =>
    [...svg.matchAll(/<rect class="bar" x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/g)].map(
      (m) => Number(m[1]) + Number(m[2]) / 2,
    )

  it.each([
    [30, [0, 10, 19, 29]],
    [90, [0, 30, 59, 89]],
  ])("sit under their days' bars over %i days (synthetic)", (days, picked) => {
    const svg = chart(days)
    const found = labels(svg)
    expect(found.map((l) => l.text)).toEqual(picked.map((d) => utcDate(from + d * DAY)))
    for (const i of [1, 2]) {
      expect(found[i]!.anchor).toBe("middle")
      expect(Math.abs(found[i]!.x - centres(svg)[picked[i]!]!)).toBeLessThan(0.2)
    }
    // The first and last stay inside the chart.
    expect(found[0]).toMatchObject({ x: 34, anchor: "start" })
    expect(found[3]).toMatchObject({ x: 664, anchor: "end" })
  })

  const width = async (text: string, size: number) => {
    const one = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="80"><text x="10" y="54" font-family="Inter" font-size="${size}">${text}</text></svg>`
    const { info } = await sharp(Buffer.from(one))
      .png()
      .trim()
      .toBuffer({ resolveWithObject: true })
    return info.width
  }
  // Nov 28 to Dec 4: two-digit November dates are the widest.
  const late = Date.UTC(2026, 10, 24) / 1000
  const mirror = (days: number) =>
    svgOf({
      type: "mirror",
      head,
      axis: { from: late, to: late + days * DAY },
      up: Array.from({ length: days }, () => 1),
      down: Array.from({ length: days }, () => 1),
      sides: [{ total: "+$1", label: "Net" }],
    })

  it.each([2, 6, 7])("name every one of %i days, centred under its bar (synthetic)", (days) => {
    const svg = chart(days)
    const found = labels(svg)
    expect(found.map((l) => l.text)).toEqual(
      Array.from({ length: days }, (_, d) => utcDate(from + d * DAY)),
    )
    found.forEach((l, d) => {
      expect(l.anchor).toBe("middle")
      expect(Math.abs(l.x - centres(svg)[d]!)).toBeLessThan(0.2)
    })
  })

  it.each(["bars", "mirror"])("never let two of 7 %s labels touch (synthetic)", async (kind) => {
    const svg =
      kind === "mirror"
        ? mirror(7)
        : svgOf({
            type: "bars",
            head,
            axis: { from: late, to: late + 7 * DAY },
            series: [{ color: "warm", values: [1, 1, 1, 1, 1, 1, 1] }],
            fmt: String,
          })
    const found = [
      ...svg.matchAll(/<text x="([\d.]+)" y="520"[^>]*font-size="([\d.]+)"[^>]*>([^<]+)</g),
    ]
    expect(found).toHaveLength(7)
    const spans = await Promise.all(
      found.map(async (m) => ({ x: Number(m[1]), half: (await width(m[3]!, Number(m[2]))) / 2 })),
    )
    for (let i = 1; i < 7; i++)
      expect(spans[i]!.x - spans[i]!.half).toBeGreaterThan(spans[i - 1]!.x + spans[i - 1]!.half + 3)
  })

  it("name each of a few days once (synthetic)", () => {
    expect(labels(chart(1))).toEqual([{ x: 349, anchor: "middle", text: utcDate(from) }])
    expect(labels(chart(2)).map((l) => l.text)).toEqual([utcDate(from), utcDate(from + DAY)])
  })
})

describe("small prices", () => {
  const svg = (big: string) => svgOf({ ...line([]), head: { ...head, big } })

  it.each([
    ["$0.000061", "$0.0₄61"],
    ["$0.00022", "$0.0₃22"],
    ["$0.0089", "$0.0089"],
    ["$0.000000000012", "$0.0₁₀12"],
    ["0.00050 ETH", "0.0₃50 ETH"],
    ["$10.0001", "$10.0001"],
  ])("write %s as %s (synthetic)", (big, shown) => {
    expect(svg(big)).toContain(`>${shown}<`)
  })

  it("count the zeros on the axis, and no label reaches the line's end dot (synthetic)", async () => {
    for (const price of [0.000061, 0.0089, 0.25]) {
      const out = svgOf({
        ...line([
          [axis.from, price / 2],
          [axis.to, price],
        ]),
        fmt: (v) => (v < 0.001 ? `$${v.toFixed(6)}` : `$${v.toFixed(4)}`),
      })
      if (price < 0.001) expect(out).toContain("$0.0₄")
      const found = [...out.matchAll(/font-size="([\d.]+)"[^>]*text-anchor="end">(\$0[^<]*)</g)]
      expect(found.length).toBeGreaterThan(0)
      for (const [, size, text] of found) {
        const one = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="80"><text x="10" y="54" font-family="Inter" font-size="${size}">${text}</text></svg>`
        const { info } = await sharp(Buffer.from(one))
          .png()
          .trim()
          .toBuffer({ resolveWithObject: true })
        // The dot's halo ends 16 px past the plot's right edge at most.
        expect(766 - info.width, text).toBeGreaterThan(664 + 16)
      }
    }
  })

  it.each([
    [1, ["1"]],
    [2, ["1", "2"]],
    [4, ["2", "4"]],
    [6, ["5"]],
  ])("draw only whole lines on a count chart that peaks at %i (synthetic)", (max, lines) => {
    const out = svgOf({
      type: "bars",
      head: { title: "Mints", what: "" },
      axis,
      series: [{ color: "cool", values: [max] }],
      fmt: count,
    })
    const found = [...out.matchAll(/text-anchor="end">([\d.]+)</g)].map((m) => m[1])
    expect(found).toEqual(lines)
  })
})

describe("ranking values", () => {
  const inkWidth = async (text: string, size: number) => {
    const one = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="80"><text x="10" y="54" font-family="Inter" font-size="${size}">${text}</text></svg>`
    const { info } = await sharp(Buffer.from(one))
      .png()
      .trim()
      .toBuffer({ resolveWithObject: true })
    return info.width
  }
  const ranking = (rows: [number, string][]) =>
    svgOf({
      type: "rank",
      head,
      rows: rows.map(([value, text], i) => ({
        label: "WIRED",
        value,
        text,
        ca: "0xc7d2…006c",
        verified: i === 0,
      })),
    })
  const bars = (svg: string) =>
    [...svg.matchAll(/<rect x="250" y="\d+" width="([\d.]+)"/g)].map((m) => Number(m[1]))

  it.each([
    [[249_324, "+249,324%"]],
    [[12_345_678, "+12,345,678%"]],
    [[123_400_000, "$123.4M"]],
    [[12_345, "12,345 wNVDAx"]],
  ] as [[number, string]][])("keep %o clear of its address (synthetic)", async ([top, text]) => {
    const svg = ranking([
      [top, text],
      [top / 2, text],
    ])
    const [first, second] = bars(svg)
    // One scale for every bar.
    expect(second! / first!).toBeCloseTo(0.5, 2)
    const address = 766 - (await inkWidth("0xc7d2…006c", 20))
    const drawn = await inkWidth(text, 25)
    for (const bar of [first!, second!]) expect(262 + bar + drawn).toBeLessThanOrEqual(address - 10)
  })

  it("leave bars that already fit as they were (synthetic)", () => {
    const svg = ranking([
      [4145, "+4,145%"],
      [1100, "+1,100%"],
    ])
    expect(bars(svg)).toEqual([250, 66.3])
  })
})
