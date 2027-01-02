import type { SwapEvent } from "@ink-indexer/events"
import { count, escapeHtml, utcDate } from "../format"
import { lastMarketOf, launchOf } from "../history"
import { checkLine } from "../menus/copy"
import { badge, optional } from "../platforms/telegram/render"
import { pointsLine, pointsOf } from "../points"
import { swapLiquidity } from "../pool"
import { NATIVE } from "../prices"
import { quoteDecimals, shortAddress } from "../quotes"
import { isVerified } from "../verified"
import { warningLines } from "../warnings"
import {
  barRange,
  best,
  bestLabel,
  type Ctx,
  flagged,
  fmtMoney,
  LEFT_OUT,
  LINE_GAP_S,
  lineSince,
  midOf,
  moneyFor,
  newSince,
  periodOf,
  row,
  SourceError,
  since,
  sum,
  tokenLabels,
  zeros,
} from "./context"
import { signedPct } from "./format"
import { inQuote, type Money, priceOf, STABLES, unpriced } from "./money"
import { METRICS, type Metric, metricName, type StatWindow, UNLAUNCHED_METRICS } from "./parse"
import type { Range } from "./queries"
import * as q from "./queries"
import type { Chart, Point, RankRow } from "./render"

export type Built = { chart: Chart; caption: string; metrics: readonly Metric[] }

type Flow = { b: number; quote: string; side: "buy" | "sell"; n: number; amount: string }

/** Money paid in and out and the trades per bucket. */
export function tally(r: Range, rows: Flow[], money: Money) {
  const [bought, sold, buys, sells] = [
    zeros(r.count),
    zeros(r.count),
    zeros(r.count),
    zeros(r.count),
  ]
  // Trades whose amount has a price, for averages.
  const priced = { buy: 0, sell: 0 }
  let leftOut = false
  for (const f of rows) {
    const value = money.value(f.amount, f.quote, midOf(r, f.b))
    const [amounts, trades] = f.side === "buy" ? [bought, buys] : [sold, sells]
    trades[f.b]! += f.n
    if (value === null) leftOut ||= unpriced(money, f.amount, f.quote, midOf(r, f.b))
    else {
      amounts[f.b]! += value
      priced[f.side] += f.n
    }
  }
  const volume = bought.map((v, i) => v + sold[i]!)
  return { bought, sold, volume, buys, sells, priced, leftOut }
}

export const poolAsFlows = (rows: q.PoolFlowRow[]): (Flow & { token: string })[] =>
  rows.flatMap((p) => [
    { token: p.token, b: p.b, quote: p.quote, side: "buy" as const, n: p.buys, amount: p.bought },
    { token: p.token, b: p.b, quote: p.quote, side: "sell" as const, n: p.sells, amount: p.sold },
  ])

/** Prices a token's amounts: in the chart's money, or in its own quote when that has no price. */
type Load = (r: Range, quotes: Iterable<string>) => Promise<Money>

/** The currency of most of the trades. */
function mainQuote(rows: Flow[]): string {
  const n = new Map<string, number>()
  for (const f of rows) n.set(f.quote, (n.get(f.quote) ?? 0) + f.n)
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? NATIVE
}

type Source = {
  launched: boolean
  flows: (r: Range) => Promise<Flow[]>
  /** The price over time in the money unit, and the quote it came from. */
  prices: (r: Range, load: Load) => Promise<{ money: Money; points: Point[] }>
}

/** A launched token is read from its trade events; any other from its pools' hourly totals. */
async function source(ctx: Ctx, address: string): Promise<Source & { poolId?: string }> {
  const launch = await launchOf(ctx.deps.sql, address)
  if (launch) {
    return {
      launched: true,
      flows: (r) => q.flows(ctx.run, r, { token: address }),
      async prices(r, load) {
        const fills = await q.lastFills(ctx.run, r, address)
        const money = await load(
          r,
          fills.map((f) => f.quote),
        )
        // With several pools, a bucket's price is that of its newest trade.
        const newest = new Map<number, (typeof fills)[number]>()
        for (const f of fills) if ((newest.get(f.b)?.ts ?? -1) <= f.ts) newest.set(f.b, f)
        const points = [...newest.values()]
          .sort((a, b) => a.ts - b.ts)
          .flatMap((f): Point[] => {
            // Quote base units per whole token.
            const price = money.value(f.price, f.quote, f.ts)
            return price === null ? [] : [[f.ts, price]]
          })
        return { money, points }
      },
    }
  }
  // Pool amounts need no decimals of the token; its price does, and DexScreener's price fixes them.
  return {
    launched: false,
    flows: async (r) => poolAsFlows(await q.poolFlows(ctx.run, r, address)),
    async prices(r, load) {
      const rows = await q.poolPrices(ctx.run, r, address)
      const money = await load(
        r,
        rows.map((p) => p.quote),
      )
      if (rows.length === 0) return { money, points: [] }
      const weight = new Map<string, number>()
      for (const p of rows) {
        const value = money.value(p.volume, p.quote, midOf(r, p.b)) ?? 0
        weight.set(p.pool, (weight.get(p.pool) ?? 0) + value)
      }
      const deepest = [...weight].sort((a, b) => b[1] - a[1])[0]![0]
      const own = rows.filter((p) => p.pool === deepest).sort((a, b) => a.b - b.b)
      const last = own.at(-1)!
      const decimals = await tokenDecimals(ctx, address, last, money)
      const points = own.flatMap((p): Point[] => {
        const ts = midOf(r, p.b)
        const quoted = priceOf(p.close, p.straight, decimals, quoteDecimals(p.quote))
        const rate = money.rate(p.quote, ts)
        return quoted === null || rate === null ? [] : [[ts, quoted * rate]]
      })
      return { money, points }
    },
  }
}

async function tokenDecimals(
  ctx: Ctx,
  address: string,
  last: q.PoolPriceRow,
  money: Money,
): Promise<number> {
  const found = await ctx.deps.dex?.lookup(address)
  // A stablecoin is $1 here even when the chart itself is not in dollars.
  const rate = STABLES.includes(last.quote)
    ? 1
    : money.unit === "USD"
      ? money.rate(last.quote, ctx.now)
      : null
  if (!found || found === "unavailable" || !found.priceUsd || !rate)
    throw new SourceError("the price")
  // The price at 0 token decimals, so the distance to DexScreener's is the decimals.
  const raw = priceOf(last.close, last.straight, 0, quoteDecimals(last.quote))
  if (raw === null) throw new SourceError("the price")
  return Math.round(Math.log10(found.priceUsd / rate / raw))
}

export async function tokenChart(
  ctx: Ctx,
  address: string,
  metric: Metric,
  window: StatWindow,
): Promise<Built | { text: string }> {
  const { sql } = ctx.deps
  const launch = await launchOf(sql, address)
  const [labels, verified, dangerous] = await Promise.all([
    tokenLabels(ctx, [address]),
    isVerified(sql, "token", address),
    flagged(ctx, [address]),
  ])
  const label = labels.get(address)!
  const metrics = launch ? METRICS.token : UNLAUNCHED_METRICS
  if (!metrics.includes(metric))
    return {
      text: `Stats for $${escapeHtml(label.ticker)} don't include ${metricName(metric)}.`,
    }
  const verdict = dangerous.get(address)
  const src = await source(ctx, address)
  const traded = window === "24h" ? null : await q.firstTrade(ctx.run, address, src.launched)
  const isNew = traded !== null && newSince(window, ctx.now, traded.born) !== null
  const start = isNew ? newSince(window, ctx.now, traded.first) : null
  const bars = since(barRange(window, ctx.now), start)
  const lineOf = (hourly = false) => lineSince(window, ctx.now, start, hourly)
  const scope = { token: address }
  const head = (what: string, big?: string, change?: string) => ({
    title: label.ticker,
    ca: shortAddress(address),
    verified,
    what: `${what}, ${periodOf(window, start)}`,
    big,
    change,
  })
  const points = launch ? pointsLine(pointsOf(launch.p)) : null
  const caption = (lines: string[]) =>
    [
      launch
        ? `<b>${escapeHtml(label.name)} ($${escapeHtml(label.ticker)})</b>${badge(verified)}`
        : `<b>$${escapeHtml(label.ticker)}</b>${badge(verified)}`,
      ...optional(points),
      ...warningLines(address),
      "",
      ...lines,
      ...(t.leftOut ? [LEFT_OUT] : []),
      ...(verdict === undefined ? [] : ["", checkLine({ dangerous: true, verdict })!]),
    ].join("\n")

  // The volume bars under a line, and the totals every text uses.
  const flowRows = await src.flows(bars)
  const main = mainQuote(flowRows)
  const load: Load = async (r, quotes) => {
    const money = await moneyFor(ctx, r, [...quotes, main])
    return money.rate(main, ctx.now) === null ? inQuote(main) : money
  }
  const money = await load(
    bars,
    flowRows.map((f) => f.quote),
  )
  const t = tally(bars, flowRows, money)
  const fmt = fmtMoney(money)
  const volume = sum(t.volume)
  const buys = sum(t.buys)
  const sells = sum(t.sells)

  const line = async (
    r: Range,
    pts: Point[],
    what: string,
    f: (v: number) => string,
    extra: { mark?: { value: number; label: string }; note?: string } = {},
  ): Promise<Chart> => {
    const first = pts[0]?.[1]
    const last = pts.at(-1)?.[1]
    return {
      type: "line",
      head: head(
        what,
        last === undefined ? undefined : f(last),
        first && last !== undefined && pts.length > 1 ? signedPct(last / first - 1) : undefined,
      ),
      axis: r,
      points: pts,
      gap: LINE_GAP_S[window],
      color: "warm",
      fmt: f,
      mark: extra.mark,
      bars: t.volume,
      barsNote: `Bars: volume per ${bars.step < 86_400 ? "hour" : "day"}`,
    }
  }

  // Market cap and its distance from the all-time high, from the newest trade.
  const market = launch ? await lastMarketOf(sql, address) : null
  const marketMoney = market ? await load(bars, [market.quote]) : money
  const mcapNow = market
    ? marketMoney.value(market.marketCap.toString(), market.quote, ctx.now)
    : null
  const fromAth =
    market && market.ath > 0n
      ? Number((market.marketCap * 10_000n) / market.ath) / 10_000 - 1
      : null

  switch (metric) {
    case "price": {
      const r = lineOf(!src.launched)
      const { money: m, points: pts } = await src.prices(r, load)
      const lines = [
        ...(mcapNow === null ? [] : [row("MCap", fmt(mcapNow))]),
        ...(fromAth === null ? [] : [row("From all-time high", signedPct(fromAth))]),
        row("Volume", fmt(volume)),
        `Buys / Sells: ${count(buys)} / ${count(sells)}`,
        ...(launch ? [row("Traders", (await q.traderTotals(ctx.run, bars, scope)).all)] : []),
      ]
      return { chart: await line(r, pts, "Price", fmtMoney(m)), caption: caption(lines), metrics }
    }
    case "mcap": {
      const r = lineOf()
      const fills = await q.lastFills(ctx.run, r, address)
      const m = await load(
        r,
        fills.map((f) => f.quote),
      )
      const newest = new Map<number, (typeof fills)[number]>()
      for (const f of fills) if ((newest.get(f.b)?.ts ?? -1) <= f.ts) newest.set(f.b, f)
      const pts = [...newest.values()]
        .sort((a, b) => a.ts - b.ts)
        .flatMap((f): Point[] => {
          const v = m.value(f.mcap, f.quote, f.ts)
          return v === null ? [] : [[f.ts, v]]
        })
      const ath =
        mcapNow !== null && fromAth !== null && fromAth > -1 ? mcapNow / (1 + fromAth) : null
      const lines = [
        ...(mcapNow === null ? [] : [row("MCap", fmt(mcapNow))]),
        ...(ath === null ? [] : [row("All-time high", fmt(ath))]),
        ...(fromAth === null ? [] : [row("From all-time high", signedPct(fromAth))]),
      ]
      const mark = ath === null ? undefined : { value: ath, label: "All-time high" }
      return {
        chart: await line(r, pts, "Market cap", fmtMoney(m), { mark }),
        caption: caption(lines),
        metrics,
      }
    }
    case "liquidity": {
      const r = lineOf()
      const fills = (await q.lastFills(ctx.run, r, address)).filter(
        (f) => f.quoteLiquidity !== null,
      )
      const m = await load(
        r,
        fills.map((f) => f.quote),
      )
      // The deepest pool at each point, each pool keeping its last figure until it trades again.
      const pools = new Map<string, number>()
      const byBucket = new Map<number, { ts: number; v: number }>()
      for (const f of fills.sort((a, b) => a.ts - b.ts)) {
        const raw = swapLiquidity({
          quoteLiquidity: f.quoteLiquidity!,
          tokenLiquidity: f.tokenLiquidity ?? undefined,
          supply: f.supply ?? "0",
          marketCap: f.mcap,
        } as SwapEvent)
        const v = m.value(raw.toString(), f.quote, f.ts)
        if (v === null) continue
        pools.set(f.pool ?? "", v)
        byBucket.set(f.b, { ts: f.ts, v: Math.max(...pools.values()) })
      }
      const pts = [...byBucket.values()].map((p): Point => [p.ts, p.v])
      const last = pts.at(-1)?.[1]
      const first = pts[0]?.[1]
      const lines = [
        ...(last === undefined ? [] : [row("Liquidity", fmtMoney(m)(last))]),
        ...(first && last !== undefined
          ? [row(`Change, ${window}`, signedPct(last / first - 1))]
          : []),
        row("Volume", fmt(volume)),
      ]
      return {
        chart: await line(r, pts, "Liquidity", fmtMoney(m)),
        caption: caption(lines),
        metrics,
      }
    }
    case "volume": {
      const top = best(bars, t.volume, fmt)
      const lines = [
        row("Total", fmt(volume)),
        row(bars.step < 86_400 ? "Hourly average" : "Daily average", fmt(volume / bars.count)),
        ...(top ? [row(bestLabel(bars), top)] : []),
        row("Trades", buys + sells),
      ]
      return {
        chart: {
          type: "bars",
          head: head("Volume", fmt(volume)),
          axis: bars,
          series: [{ color: "warm", values: t.volume }],
          fmt,
        },
        caption: caption(lines),
        metrics,
      }
    }
    case "flow": {
      const net = t.bought.map((v, i) => v - t.sold[i]!)
      const total = sum(net)
      const lines = [
        row("Money in", fmt(sum(t.bought))),
        row("Money out", fmt(sum(t.sold))),
        row("Net flow", `${total >= 0 ? "+" : "-"}${fmt(Math.abs(total))}`),
      ]
      return {
        chart: {
          type: "mirror",
          head: head("Money in minus money out"),
          axis: bars,
          up: net.map((v) => Math.max(v, 0)),
          down: net.map((v) => Math.max(-v, 0)),
          sides: [
            {
              total: `${total >= 0 ? "+" : "-"}${fmt(Math.abs(total))}`,
              label: "Net",
              color: total >= 0 ? "cool" : "down",
            },
          ],
        },
        caption: caption(lines),
        metrics,
      }
    }
    case "trades": {
      const wallets = launch ? await q.traderTotals(ctx.run, bars, scope) : null
      const big = launch ? await q.biggest(ctx.run, bars, scope) : []
      const m = await load(bars, big.map((b) => b.quote).concat(flowRows.map((f) => f.quote)))
      const side = (title: string, total: number, people: number, key: "buy" | "sell") => {
        const n = t.priced[key]
        const top = big
          .filter((b) => b.side === key)
          .flatMap((b) => {
            const v = m.value(b.amount, b.quote, b.ts)
            return v === null ? [] : [{ ts: b.ts, v }]
          })
          .sort((a, b) => b.v - a.v)[0]
        return [
          `<b>${title}</b>`,
          wallets
            ? `Total: ${fmt(total)} from ${count(people)} wallet${people === 1 ? "" : "s"}`
            : row("Total", fmt(total)),
          row("Average", fmt(n > 0 ? total / n : 0)),
          ...(top ? [`Biggest: ${fmt(top.v)}, ${utcDate(top.ts)}`] : []),
        ]
      }
      const net = sum(t.bought) - sum(t.sold)
      const lines = [
        ...side("Buys", sum(t.bought), wallets?.buyers ?? 0, "buy"),
        "",
        ...side("Sells", sum(t.sold), wallets?.sellers ?? 0, "sell"),
        "",
        `Net flow: ${net >= 0 ? "+" : "-"}${fmt(Math.abs(net))}`,
      ]
      return {
        chart: {
          type: "mirror",
          head: head("Buys vs sells"),
          axis: bars,
          up: t.buys,
          down: t.sells,
          sides: [
            { total: count(buys), label: "Buys" },
            { total: count(sells), label: "Sells" },
          ],
        },
        caption: caption(lines),
        metrics,
      }
    }
    case "traders": {
      const wallets = await q.traders(ctx.run, bars, scope)
      const values = zeros(bars.count)
      for (const b of wallets.buckets) values[b.b] = b.n
      const top = best(bars, values, count)
      return {
        chart: {
          type: "bars",
          head: head(
            `Unique wallets per ${bars.step < 86_400 ? "hour" : "day"}`,
            `${count(wallets.all)} traders`,
          ),
          axis: bars,
          series: [{ color: "warm", values }],
          fmt: count,
        },
        caption: caption([
          row("Traders", wallets.all),
          row("Buyers", wallets.buyers),
          row("Sellers", wallets.sellers),
          ...(top ? [row(bestLabel(bars), top)] : []),
        ]),
        metrics,
      }
    }
    case "whales": {
      const big = await q.biggest(ctx.run, bars, scope)
      const m = await load(
        bars,
        big.map((b) => b.quote),
      )
      const priced = big.flatMap((b) => {
        const v = m.value(b.amount, b.quote, b.ts)
        return v === null ? [] : [{ ...b, v }]
      })
      const sized = (side: "buy" | "sell") =>
        priced.filter((b) => b.side === side).sort((a, b) => b.v - a.v)
      const rows: RankRow[] = [...sized("buy").slice(0, 4), ...sized("sell").slice(0, 4)]
        .sort((a, b) => b.v - a.v)
        .map((b) => ({
          label: `${b.side === "buy" ? "Buy" : "Sell"}, ${utcDate(b.ts)}`,
          value: b.v,
          text: fmtMoney(m)(b.v),
          color: b.side === "buy" ? "cool" : "down",
        }))
      const biggestOf = (title: string, side: "buy" | "sell") => {
        const top = sized(side)[0]
        return top ? [`${title}: ${fmtMoney(m)(top.v)}, ${utcDate(top.ts)}`] : []
      }
      const lines = [...biggestOf("Biggest buy", "buy"), ...biggestOf("Biggest sell", "sell")]
      return {
        chart: { type: "rank", head: head("Biggest buys and sells"), rows },
        caption: caption(lines.length > 0 ? lines : ["No trades in this period."]),
        metrics,
      }
    }
    default:
      return { text: `Stats for $${escapeHtml(label.ticker)} don't include ${metric}.` }
  }
}
