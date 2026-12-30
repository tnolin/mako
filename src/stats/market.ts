import { BATCH_SIZE } from "../dexscreener"
import { count, escapeHtml } from "../format"
import { LAUNCHPADS, type LaunchpadKey } from "../launchpads"
import { badge } from "../platforms/telegram/render"
import { shortAddress } from "../quotes"
import { verifiedAddresses } from "../verified"
import {
  barRange,
  best,
  bestLabel,
  type Ctx,
  ethIn,
  flagged,
  fmtMoney,
  LEFT_OUT,
  midOf,
  moneyFor,
  row,
  SourceError,
  sum,
  tokenLabels,
  zeros,
} from "./context"
import { ether, signedPct } from "./format"
import { type Money, unpriced } from "./money"
import { collectionLabel } from "./nft"
import { METRICS, type Metric, metricName, type StatWindow } from "./parse"
import type { Range } from "./queries"
import * as q from "./queries"
import type { Color, RankRow, Stack } from "./render"
import { type Built, poolAsFlows } from "./token"

/** A token needs this much volume in a period to be a gainer or a loser. */
export const MOVER_MIN = { USD: 10_000, ETH: 4 } as const
/** A gainer or loser also traded in this many different hours of the period. */
const MOVER_HOURS = { day: 6, longer: 24 }
/** Ranked tokens checked for danger before the first eight are shown. */
const CHECKED = 24
const RANKED = 8
const SPLIT: Color[] = ["warm", "cool", "cream", "lime"]

const ETH_WEI = 1e18

type Totals = { volume: number[]; total: number; trades: number }

/** Each entry's volume per bucket, biggest total first. */
function group(r: Range, rows: { key: string; b: number; value: number; n: number }[]) {
  const by = new Map<string, Totals>()
  for (const x of rows) {
    const t = by.get(x.key) ?? { volume: zeros(r.count), total: 0, trades: 0 }
    by.set(x.key, t)
    t.volume[x.b]! += x.value
    t.total += x.value
    t.trades += x.n
  }
  return [...by].sort((a, b) => b[1].total - a[1].total)
}

type Ranked = ReturnType<typeof group>

const daily = (r: Range, entries: Ranked) => {
  const values = zeros(r.count)
  for (const [, t] of entries) for (let i = 0; i < r.count; i++) values[i]! += t.volume[i]!
  return values
}

/** The named keys as their own layers, biggest on top, over everything else as Other. */
function stacked(r: Range, entries: Ranked, named: [key: string, label: string][]): Stack[] {
  const layers = named.map(([key, label], i) => ({
    color: SPLIT[i]!,
    label,
    values: entries.find(([k]) => k === key)![1].volume,
  }))
  const other = daily(r, entries).map((v, i) =>
    Math.max(0, v - layers.reduce((a, l) => a + l.values[i]!, 0)),
  )
  return [{ color: "other", values: other, label: "Other" }, ...layers.reverse()]
}

/** Every token's volume and trades: pool swaps, and curve trades. */
async function tokenTrade(ctx: Ctx, r: Range) {
  const [pools, curve] = await Promise.all([
    q.poolFlows(ctx.run, r),
    q.flows(ctx.run, r, { curveOnly: true }),
  ])
  const rows = [...poolAsFlows(pools), ...curve]
  const money = await moneyFor(
    ctx,
    r,
    rows.map((f) => f.quote),
  )
  const ranked = group(
    r,
    rows.map((f) => ({
      key: f.token,
      b: f.b,
      n: f.n,
      value: money.value(f.amount, f.quote, midOf(r, f.b)) ?? 0,
    })),
  )
  const partial = rows.some((f) => unpriced(money, f.amount, f.quote, midOf(r, f.b)))
  return { money, ranked, partial, total: sum(ranked.map(([, t]) => t.total)) }
}

/** The first `n` tokens HyperBloom does not flag, among those it was asked about: no others are shown. */
async function safe(ctx: Ctx, tokens: string[], n: number): Promise<string[]> {
  const asked = tokens.slice(0, CHECKED)
  const dangerous = await flagged(ctx, asked)
  return asked.filter((t) => !dangerous.has(t)).slice(0, n)
}

/** Tokens with a priced amount, biggest first. */
const byVolume = (ranked: Ranked) => ranked.filter(([, t]) => t.total > 0).map(([k]) => k)

const leftOut = (yes: boolean) => (yes ? [LEFT_OUT] : [])

async function named(ctx: Ctx, tokens: string[]) {
  const labels = await tokenLabels(ctx, tokens)
  return tokens.map((t) => ({ token: t, ...labels.get(t)! }))
}

/** "HKT✓ $6.27M". */
const entry = (l: { ticker: string; verified: boolean }, value: string) =>
  `${escapeHtml(l.ticker)}${badge(l.verified)} ${value}`

async function nftTrade(ctx: Ctx, r: Range) {
  const state = ctx.deps.nft?.()
  if (!state) throw new SourceError("collection data")
  const [rows, money, verified] = await Promise.all([
    q.saleTotals(ctx.run, r),
    moneyFor(ctx, r, []),
    verifiedAddresses(ctx.deps.sql, "nft"),
  ])
  // A collection the gate marked filtered, mostly copies and wash trading, is in no total or ranking.
  const known = rows.filter((x) => {
    const col = state.get(x.contract)?.col
    return col != null && col.verdict !== "filtered"
  })
  const ranked = group(
    r,
    known.map((x) => ({
      key: x.contract,
      b: x.b,
      n: x.n,
      value: (Number(x.wei) / ETH_WEI) * ethIn(money, midOf(r, x.b)),
    })),
  )
  const label = (c: string) => ({
    ticker: collectionLabel(state.get(c), c),
    verified: verified.includes(c),
  })
  return { state, money, ranked, total: sum(ranked.map(([, t]) => t.total)), label }
}

const rankRows = (
  items: { ticker: string; verified: boolean; address: string; value: number; text: string }[],
  color?: Color,
): RankRow[] =>
  items.map((i) => ({
    label: i.ticker,
    verified: i.verified,
    value: i.value,
    text: i.text,
    ca: shortAddress(i.address),
    color,
  }))

export async function overviewChart(ctx: Ctx, window: StatWindow): Promise<Built> {
  const r = barRange(window, ctx.now)
  const [tokens, nfts, wallets] = await Promise.all([
    tokenTrade(ctx, r),
    nftTrade(ctx, r),
    q.traderTotals(ctx.run, r, {}),
  ])
  const fmt = fmtMoney(tokens.money)
  const topTokens = await named(ctx, await safe(ctx, byVolume(tokens.ranked), 2))
  const volumeOf = new Map(tokens.ranked.map(([k, t]) => [k, t.total]))
  const topNfts = nfts.ranked.slice(0, 2)
  const lines = [
    "<b>Tokens</b>",
    row("Volume", fmt(tokens.total)),
    row("Trades", sum(tokens.ranked.map(([, t]) => t.trades))),
    row("Traders", wallets.all),
    ...(topTokens.length > 0
      ? [`Top: ${topTokens.map((t) => entry(t, fmt(volumeOf.get(t.token)!))).join(", ")}`]
      : []),
    ...leftOut(tokens.partial),
    "",
    "<b>NFTs</b>",
    row("Volume", fmt(nfts.total)),
    ...(topNfts.length > 0
      ? [`Top: ${topNfts.map(([c, t]) => entry(nfts.label(c), fmt(t.total))).join(", ")}`]
      : []),
  ]
  return {
    chart: {
      type: "overview",
      head: { title: "Ink", what: `Volume per ${r.step < 86_400 ? "hour" : "day"}, ${window}` },
      axis: r,
      panels: [
        {
          label: "Tokens",
          total: fmt(tokens.total),
          values: daily(r, tokens.ranked),
          color: "warm",
        },
        { label: "NFTs", total: fmt(nfts.total), values: daily(r, nfts.ranked), color: "cool" },
      ],
    },
    caption: [`<b>Ink stats, ${window}</b>`, "", ...lines].join("\n"),
    metrics: [],
  }
}

const per = (r: Range) => (r.step < 86_400 ? "hour" : "day")

/** A bar chart of one count per bucket. */
function counts(
  r: Range,
  title: string,
  what: string,
  values: number[],
  big: string,
  color: Color,
) {
  return {
    type: "bars" as const,
    head: { title, what, big },
    axis: r,
    series: [{ color, values }],
    fmt: count,
  }
}

const perBucket = (r: Range, rows: { b: number; n: number }[]) => {
  const values = zeros(r.count)
  for (const x of rows) values[x.b]! += x.n
  return values
}

export async function tokensChart(ctx: Ctx, metric: Metric, window: StatWindow): Promise<Built> {
  const r = barRange(window, ctx.now)
  const heading = (what: string) => `<b>${what}, ${window}</b>`
  const built = (chart: Built["chart"], title: string, lines: string[]): Built => ({
    chart,
    caption: [heading(title), "", ...lines].join("\n"),
    metrics: METRICS.tokens,
  })
  const head = (title: string, what: string, big?: string) => ({
    title,
    what: `${what}, ${window}`,
    big,
  })

  if (metric === "traders") {
    const wallets = await q.traders(ctx.run, r, {})
    const values = perBucket(r, wallets.buckets)
    const top = best(r, values, count)
    return built(
      counts(
        r,
        "Traders on Ink",
        `Wallets per ${per(r)}, ${window}`,
        values,
        `${count(wallets.all)} traders`,
        "warm",
      ),
      "Traders on Ink",
      [
        row("Traders", wallets.all),
        row("Buyers", wallets.buyers),
        row("Sellers", wallets.sellers),
        ...(top ? [row(bestLabel(r), top)] : []),
      ],
    )
  }
  if (metric === "launches") {
    const values = perBucket(r, await q.launchEvents(ctx.run, r, "launchpad.launch"))
    const total = sum(values)
    const top = best(r, values, count)
    return built(
      counts(
        r,
        "Launches on Ink",
        `Per ${per(r)}, ${window}`,
        values,
        `${count(total)} launches`,
        "warm",
      ),
      "Token launches on Ink",
      [row("Total", total), ...(top ? [row(bestLabel(r), top)] : [])],
    )
  }
  if (metric === "mcap") {
    const caps = await q.latestCaps(ctx.run, r)
    const money = await moneyFor(
      ctx,
      r,
      caps.map((c) => c.quote),
    )
    const valued = caps
      .flatMap((c) => {
        const v = money.value(c.mcap, c.quote, ctx.now)
        return v === null ? [] : [{ token: c.token, v }]
      })
      .sort((a, b) => b.v - a.v)
    const tokens = await named(
      ctx,
      await safe(
        ctx,
        valued.map((v) => v.token),
        RANKED,
      ),
    )
    const value = new Map(valued.map((v) => [v.token, v.v]))
    const fmt = fmtMoney(money)
    return built(
      {
        type: "rank",
        head: head("Biggest tokens on Ink", "Market cap"),
        rows: rankRows(
          tokens.map((t) => ({
            ...t,
            address: t.token,
            value: value.get(t.token)!,
            text: fmt(value.get(t.token)!),
          })),
        ),
      },
      "Market caps on Ink",
      [
        ...(tokens.length > 0
          ? [`Biggest: ${entry(tokens[0]!, fmt(value.get(tokens[0]!.token)!))}`]
          : ["No trades in this period."]),
        ...leftOut(valued.length < caps.length),
      ],
    )
  }

  const trade = await tokenTrade(ctx, r)
  const fmt = fmtMoney(trade.money)
  const trades = sum(trade.ranked.map(([, t]) => t.trades))

  if (metric === "gainers" || metric === "losers") {
    return movers(ctx, r, metric, trade.money, built, head)
  }
  if (metric === "trending") {
    const byTrades = [...trade.ranked].sort((a, b) => b[1].trades - a[1].trades)
    const tokens = await named(
      ctx,
      await safe(
        ctx,
        byTrades.map(([k]) => k),
        RANKED,
      ),
    )
    const n = new Map(byTrades.map(([k, t]) => [k, t.trades]))
    return built(
      {
        type: "rank",
        head: head("Trending on Ink", "Trades"),
        rows: rankRows(
          tokens.map((t) => ({
            ...t,
            address: t.token,
            value: n.get(t.token)!,
            text: count(n.get(t.token)!),
          })),
        ),
      },
      "Trending tokens on Ink",
      [row("Trades", trades), row("Tokens traded", trade.ranked.length)],
    )
  }

  const order = byVolume(trade.ranked)
  const volumeOf = new Map(trade.ranked.map(([k, t]) => [k, t.total]))
  if (metric === "top") {
    const tokens = await named(ctx, await safe(ctx, order, RANKED))
    const share = sum(tokens.map((t) => volumeOf.get(t.token)!)) / trade.total
    return built(
      {
        type: "rank",
        head: head("Top tokens on Ink", "Volume"),
        rows: rankRows(
          tokens.map((t) => ({
            ...t,
            address: t.token,
            value: volumeOf.get(t.token)!,
            text: fmt(volumeOf.get(t.token)!),
          })),
        ),
      },
      "Top tokens on Ink",
      [
        ...(tokens.length > 0
          ? [`These ${tokens.length}: ${Math.round(share * 100)}% of all volume`]
          : []),
        row("Tokens traded", trade.ranked.length),
        ...leftOut(trade.partial),
      ],
    )
  }

  const tokens = await named(ctx, await safe(ctx, order, SPLIT.length))
  const values = daily(r, trade.ranked)
  const top = best(r, values, fmt)
  const wallets = await q.traderTotals(ctx.run, r, {})
  const biggest = tokens[0]
  return built(
    {
      type: "bars",
      head: head("Tokens on Ink", `Volume per ${per(r)}`, fmt(trade.total)),
      axis: r,
      series: stacked(
        r,
        trade.ranked,
        tokens.map((t) => [t.token, t.ticker]),
      ),
      fmt,
    },
    "Token volume on Ink",
    [
      row("Total", fmt(trade.total)),
      row(r.step < 86_400 ? "Hourly average" : "Daily average", fmt(trade.total / r.count)),
      ...(top ? [row(bestLabel(r), top)] : []),
      row("Trades", trades),
      row("Traders", wallets.all),
      ...(biggest
        ? [
            `Biggest: ${escapeHtml(biggest.ticker)}${badge(biggest.verified)}, ${Math.round((volumeOf.get(biggest.token)! / trade.total) * 100)}% of volume`,
          ]
        : []),
      ...leftOut(trade.partial),
    ],
  )
}

async function movers(
  ctx: Ctx,
  r: Range,
  metric: "gainers" | "losers",
  money: Money,
  built: (chart: Built["chart"], title: string, lines: string[]) => Built,
  head: (title: string, what: string) => { title: string; what: string },
): Promise<Built> {
  const hours = r.hourly ? MOVER_HOURS.day : MOVER_HOURS.longer
  const [pools, active] = await Promise.all([
    q.poolMoves(ctx.run, r),
    q.activeTokens(ctx.run, r, hours),
  ])
  const traded = new Set(active.map((a) => a.token))
  const best = new Map<string, { change: number; volume: number; deepest: number }>()
  let partial = false
  for (const p of pools) {
    partial ||= unpriced(money, p.volume, p.quote, ctx.now)
    const volume = money.value(p.volume, p.quote, ctx.now) ?? 0
    const ratio = (Number(p.close) / Number(p.open)) ** 2
    // Each price at the quote's rate of its own hour, as the quote can move as much as the token.
    const open = money.rate(p.quote, p.opened)
    const close = money.rate(p.quote, p.closed)
    const change =
      open === null || close === null
        ? Number.NaN
        : ((p.straight ? ratio : 1 / ratio) * close) / open - 1
    const have = best.get(p.token) ?? { change: 0, volume: 0, deepest: -1 }
    have.volume += volume
    // The change of the token's pool with the most volume.
    if (volume > have.deepest && Number.isFinite(change)) {
      have.change = change
      have.deepest = volume
    }
    best.set(p.token, have)
  }
  const up = metric === "gainers"
  const min = MOVER_MIN[money.unit === "USD" ? "USD" : "ETH"]
  const order = [...best]
    .filter(([k, m]) => traded.has(k) && m.volume >= min && (up ? m.change > 0 : m.change < 0))
    .sort((a, b) => (up ? b[1].change - a[1].change : a[1].change - b[1].change))
  const tokens = await named(
    ctx,
    await safe(
      ctx,
      await withNames(
        ctx,
        order.map(([k]) => k),
      ),
      RANKED,
    ),
  )
  const title = up ? "Gainers on Ink" : "Losers on Ink"
  return built(
    {
      type: "rank",
      head: head(title, "Price change"),
      rows: rankRows(
        tokens.map((t) => {
          const change = best.get(t.token)!.change
          return { ...t, address: t.token, value: Math.abs(change), text: signedPct(change) }
        }),
        up ? "cool" : "down",
      ),
    },
    title,
    [
      `Tokens with at least ${fmtMoney(money)(min)} volume that traded in ${hours} or more hours of the period.`,
      ...leftOut(partial),
    ],
  )
}

/** The first `CHECKED` tokens that have a name, asked for as many at a time as DexScreener takes. */
async function withNames(ctx: Ctx, tokens: string[]): Promise<string[]> {
  const found: string[] = []
  for (let i = 0; i < tokens.length && found.length < CHECKED; i += BATCH_SIZE) {
    const batch = tokens.slice(i, i + BATCH_SIZE)
    const labels = await tokenLabels(ctx, batch)
    // A token no source names is labelled with its short address.
    found.push(...batch.filter((t) => labels.get(t)!.ticker !== shortAddress(t)))
  }
  return found
}

export async function nftsChart(ctx: Ctx, metric: Metric, window: StatWindow): Promise<Built> {
  const r = barRange(window, ctx.now)
  const trade = await nftTrade(ctx, r)
  const fmt = fmtMoney(trade.money)
  const built = (chart: Built["chart"], title: string, lines: string[]): Built => ({
    chart,
    caption: [`<b>${title}, ${window}</b>`, "", ...lines].join("\n"),
    metrics: METRICS.nfts,
  })
  const head = (title: string, what: string, big?: string) => ({
    title,
    what: `${what}, ${window}`,
    big,
  })
  const sales = sum(trade.ranked.map(([, t]) => t.trades))
  const ranking = (
    title: string,
    what: string,
    entries: [string, number][],
    text: (v: number) => string,
    lines: string[],
  ) => {
    const items = entries.slice(0, RANKED).map(([address, value]) => ({
      ...trade.label(address),
      address,
      value,
      text: text(value),
    }))
    return built({ type: "rank", head: head(title, what), rows: rankRows(items, "cool") }, title, [
      ...(items[0] ? [`First: ${entry(items[0], items[0].text)}`] : []),
      ...lines,
    ])
  }

  switch (metric) {
    case "top":
      return ranking(
        "Top collections on Ink",
        "Sales volume",
        trade.ranked.map(([k, t]) => [k, t.total]),
        fmt,
        [row("Collections traded", trade.ranked.length)],
      )
    case "trending":
      return ranking(
        "Trending collections",
        "Sales",
        [...trade.ranked].sort((a, b) => b[1].trades - a[1].trades).map(([k, t]) => [k, t.trades]),
        count,
        [row("Sales", sales)],
      )
    case "floor": {
      const floors = trade.ranked
        .flatMap(([k]): [string, number][] => {
          const floor = trade.state.get(k)?.stats?.floorWei
          return floor ? [[k, Number(floor) / ETH_WEI]] : []
        })
        .sort((a, b) => b[1] - a[1])
      return ranking("Highest floors on Ink", "Floor now", floors, ether, [
        "Collections with a sale in the period.",
      ])
    }
    case "mints": {
      const days = barRange(window === "24h" ? "7d" : window, ctx.now)
      const by = new Map<string, number>()
      for (const m of await q.mintTotals(ctx.run, days)) {
        const col = trade.state.get(m.contract)?.col
        if (col && col.verdict !== "filtered")
          by.set(m.contract, (by.get(m.contract) ?? 0) + Number(m.mints))
      }
      const entries = [...by].sort((a, b) => b[1] - a[1])
      const shown = window === "24h" ? "7d" : window
      const out = ranking("Most minted on Ink", "Mints", entries, count, [
        row("Mints", sum(entries.map(([, n]) => n))),
      ])
      out.chart.head.what = `Mints, ${shown}`
      out.caption = out.caption.replace(`, ${window}</b>`, `, ${shown}</b>`)
      return out
    }
    case "buyers": {
      const wallets = await q.saleWallets(ctx.run, r)
      const [up, down] = [zeros(r.count), zeros(r.count)]
      for (const b of wallets.buckets) {
        up[b.b] = b.buyers
        down[b.b] = b.sellers
      }
      return built(
        {
          type: "mirror",
          head: head("NFT buyers on Ink", "Buyers vs sellers"),
          axis: r,
          up,
          down,
          sides: [
            { total: count(wallets.buyers), label: "Buyers" },
            { total: count(wallets.sellers), label: "Sellers" },
          ],
        },
        "NFT buyers and sellers",
        [row("Buyers", wallets.buyers), row("Sellers", wallets.sellers)],
      )
    }
    case "sales": {
      const values = zeros(r.count)
      for (const x of await q.saleTotals(ctx.run, r)) {
        const col = trade.state.get(x.contract)?.col
        if (col && col.verdict !== "filtered") values[x.b]! += x.n
      }
      const top = best(r, values, count)
      return built(
        counts(
          r,
          "NFT sales on Ink",
          `Per ${per(r)}, ${window}`,
          values,
          `${count(sales)} sales`,
          "cool",
        ),
        "NFT sales on Ink",
        [row("Sales", sales), ...(top ? [row(bestLabel(r), top)] : [])],
      )
    }
    default: {
      const named4 = trade.ranked.slice(0, SPLIT.length).map(([k]) => k)
      const values = daily(r, trade.ranked)
      const top = best(r, values, fmt)
      const first = trade.ranked[0]
      return built(
        {
          type: "bars",
          head: head("NFTs on Ink", `Volume per ${per(r)}`, fmt(trade.total)),
          axis: r,
          series: stacked(
            r,
            trade.ranked,
            named4.map((k) => [k, trade.label(k).ticker]),
          ),
          fmt,
        },
        "NFT volume on Ink",
        [
          row("Total", fmt(trade.total)),
          ...(top ? [row(bestLabel(r), top)] : []),
          row("Sales", sales),
          ...(first ? [`Biggest: ${entry(trade.label(first[0]), fmt(first[1].total))}`] : []),
        ],
      )
    }
  }
}

export async function platformMetrics(ctx: Ctx, key: LaunchpadKey): Promise<readonly Metric[]> {
  const bonds = await q.hasBonds(ctx.run, key)
  return METRICS.platform.filter((m) => m !== "bonded" || bonds)
}

export async function platformChart(
  ctx: Ctx,
  key: LaunchpadKey,
  metric: Metric,
  window: StatWindow,
): Promise<Built | { text: string }> {
  const name = LAUNCHPADS[key].name
  const metrics = await platformMetrics(ctx, key)
  if (!metrics.includes(metric))
    return { text: `Stats for ${name} don't include ${metricName(metric)}.` }
  const r = barRange(window, ctx.now)
  const scope = { launchpad: key }
  const built = (chart: Built["chart"], lines: string[]): Built => ({
    chart,
    caption: [`<b>${name}, ${window}</b>`, "", ...lines].join("\n"),
    metrics,
  })
  const bars = (what: string, values: number[], big: string) =>
    counts(r, name, `${what} per ${per(r)}, ${window}`, values, big, "warm")

  if (metric === "traders") {
    const wallets = await q.traders(ctx.run, r, scope)
    return built(bars("Wallets", perBucket(r, wallets.buckets), `${count(wallets.all)} traders`), [
      row("Traders", wallets.all),
      row("Buyers", wallets.buyers),
      row("Sellers", wallets.sellers),
    ])
  }
  if (metric === "launches" || metric === "bonded") {
    const type = metric === "launches" ? "launchpad.launch" : "launchpad.bond"
    const values = perBucket(r, await q.launchEvents(ctx.run, r, type, key))
    const total = sum(values)
    const top = best(r, values, count)
    const word = metric === "launches" ? "Launches" : "Bonded"
    return built(bars(word, values, `${count(total)} ${word.toLowerCase()}`), [
      row("Total", total),
      ...(top ? [row(bestLabel(r), top)] : []),
    ])
  }

  const rows = await q.flows(ctx.run, r, scope)
  const money = await moneyFor(
    ctx,
    r,
    rows.map((f) => f.quote),
  )
  const ranked = group(
    r,
    rows.map((f) => ({
      key: f.token,
      b: f.b,
      n: f.n,
      value: money.value(f.amount, f.quote, midOf(r, f.b)) ?? 0,
    })),
  )
  const fmt = fmtMoney(money)
  const partial = rows.some((f) => unpriced(money, f.amount, f.quote, midOf(r, f.b)))
  const total = sum(ranked.map(([, t]) => t.total))
  const trades = sum(ranked.map(([, t]) => t.trades))

  if (metric === "trades") {
    const values = zeros(r.count)
    for (const f of rows) values[f.b]! += f.n
    const top = best(r, values, count)
    return built(bars("Trades", values, `${count(trades)} trades`), [
      row("Trades", trades),
      ...(top ? [row(bestLabel(r), top)] : []),
    ])
  }
  if (metric === "top") {
    const volumeOf = new Map(ranked.map(([k, t]) => [k, t.total]))
    const tokens = await named(ctx, await safe(ctx, byVolume(ranked), RANKED))
    return built(
      {
        type: "rank",
        head: { title: name, what: `Top by volume, ${window}` },
        rows: rankRows(
          tokens.map((t) => ({
            ...t,
            address: t.token,
            value: volumeOf.get(t.token)!,
            text: fmt(volumeOf.get(t.token)!),
          })),
        ),
      },
      [row("Volume", fmt(total)), row("Tokens traded", ranked.length), ...leftOut(partial)],
    )
  }
  const values = daily(r, ranked)
  const top = best(r, values, fmt)
  return built(
    {
      type: "bars",
      head: { title: name, what: `Volume per ${per(r)}, ${window}`, big: fmt(total) },
      axis: r,
      series: [{ color: "warm", values }],
      fmt,
    },
    [
      row("Volume", fmt(total)),
      ...(top ? [row(bestLabel(r), top)] : []),
      row("Trades", trades),
      row("Tokens traded", ranked.length),
      ...leftOut(partial),
    ],
  )
}
