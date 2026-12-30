import { clean, count, escapeHtml, utcDate, utcTime } from "../format"
import type { CollectionState } from "../nft/state"
import { nftMark, optional } from "../platforms/telegram/render"
import { nftPointsOf, pointsLine } from "../points"
import { NATIVE } from "../prices"
import { shortAddress } from "../quotes"
import { isVerified } from "../verified"
import {
  barRange,
  best,
  bestLabel,
  type Ctx,
  ethIn,
  LINE_GAP_S,
  lineSince,
  moneyFor,
  newSince,
  periodOf,
  row,
  SourceError,
  since,
  sum,
  zeros,
} from "./context"
import { dollars, ether, signedPct } from "./format"
import { METRICS, type Metric, type StatWindow } from "./parse"
import * as q from "./queries"
import type { Point, RankRow } from "./render"
import type { Built } from "./token"

const ETH_WEI = 1e18
const inEth = (wei: string) => Number(wei) / ETH_WEI

export const collectionLabel = (s: CollectionState | undefined, address: string): string =>
  clean(s?.col?.name || s?.launch?.tokenName, 40) || shortAddress(address)

export async function nftChart(
  ctx: Ctx,
  address: string,
  metric: Metric,
  window: StatWindow,
): Promise<Built | { text: string }> {
  const state = ctx.deps.nft?.()
  if (!state) throw new SourceError("collection data")
  const s = state.get(address)
  const name = collectionLabel(s, address)
  if (!METRICS.nft.includes(metric))
    return { text: `Stats for ${escapeHtml(name)} don't include ${metric}.` }
  const verified = await isVerified(ctx.deps.sql, "nft", address)
  const openSea = s?.col?.safelist === "verified"
  // `legacy` collections minted before the stored history, so their first stored sale or mint may
  // not be their first. Without a snapshot the age is unknown, and so it is while the kind is
  // undecided, which the indexer publishes as a drop whose farm gate does not apply.
  const wholeHistory =
    s?.col != null &&
    s.col.kind !== "legacy" &&
    !(s.col.kind === "drop" && s.col.gates.farm === "n/a")
  const first = window === "24h" || !wholeHistory ? null : await q.firstSale(ctx.run, address)
  const start = newSince(window, ctx.now, first)
  const bars = since(barRange(window, ctx.now), start)
  const money = await moneyFor(ctx, bars, [NATIVE])
  const rate = ethIn(money, ctx.now)
  /** "0.2458 ETH ($380)", or ETH alone without a dollar price. */
  const price = (eth: number) =>
    money.unit === "USD" && rate > 0 ? `${ether(eth)} (${dollars(eth * rate)})` : ether(eth)
  const head = (what: string, big?: string, change?: string) => ({
    title: name,
    ca: shortAddress(address),
    verified,
    what: `${what}, ${periodOf(window, start)}`,
    big,
    change,
  })
  const caption = (lines: string[]) =>
    [
      `<b>${escapeHtml(name)}</b>${nftMark(verified, openSea)}`,
      ...optional(pointsLine(nftPointsOf(address))),
      "",
      ...lines,
    ].join("\n")
  const built = (chart: Built["chart"], lines: string[]): Built => ({
    chart,
    caption: caption(lines),
    metrics: METRICS.nft,
  })

  const perDay = async () => {
    const [volume, sales] = [zeros(bars.count), zeros(bars.count)]
    for (const r of await q.saleTotals(ctx.run, bars, address)) {
      volume[r.b] = inEth(r.wei)
      sales[r.b] = r.n
    }
    return { volume, sales }
  }
  const floors = async (): Promise<Point[]> => {
    const slug = s?.col?.slug
    const items = ctx.deps.items
    const found = slug && items ? await items.floorHistory(slug, window) : "unavailable"
    if (found === "unavailable") throw new SourceError("floor history")
    const r = lineSince(window, ctx.now, start)
    const points = new Map<number, Point>()
    // The newest floor in each bucket.
    for (const [ts, eth] of found) {
      if (ts >= r.from && ts < r.to) points.set(Math.floor((ts - r.from) / r.step), [ts, eth])
    }
    return [...points.values()]
  }
  const line = lineSince(window, ctx.now, start)
  const owners = s?.stats?.owners ?? null
  const supply = s?.stats?.totalSupply ?? s?.col?.maxSupply ?? null
  const ownersText = (n: number) =>
    supply === null ? count(n) : `${count(n)} of ${count(Number(supply))}`

  switch (metric) {
    case "floor": {
      const [points, days] = await Promise.all([floors(), perDay()])
      const first = points[0]?.[1]
      const last = points.at(-1)?.[1]
      const volume = sum(days.volume)
      const sales = sum(days.sales)
      return built(
        {
          type: "line",
          head: head(
            "Floor",
            last === undefined ? undefined : ether(last),
            first && last !== undefined && points.length > 1
              ? signedPct(last / first - 1)
              : undefined,
          ),
          axis: line,
          points,
          gap: LINE_GAP_S[window],
          color: "cool",
          fmt: ether,
          bars: days.volume,
          barsNote: `Bars: sales volume per ${bars.step < 86_400 ? "hour" : "day"}`,
        },
        [
          ...(last === undefined ? [] : [row("Floor", price(last))]),
          row("Volume", ether(volume)),
          row("Sales", sales),
          ...(sales > 0 ? [row("Average sale", ether(volume / sales))] : []),
          ...(owners === null ? [] : [row("Holders", ownersText(owners))]),
        ],
      )
    }
    case "volume":
    case "sales": {
      const days = await perDay()
      const volume = sum(days.volume)
      const sales = sum(days.sales)
      const isVolume = metric === "volume"
      const values = isVolume ? days.volume : days.sales
      const fmt = isVolume ? ether : count
      const top = best(bars, values, fmt)
      return built(
        {
          type: "bars",
          head: head(
            isVolume ? "Sales volume" : "Sales",
            isVolume ? ether(volume) : `${count(sales)} sales`,
          ),
          axis: bars,
          series: [{ color: "cool", values }],
          fmt,
        },
        [
          row("Volume", price(volume)),
          row("Sales", sales),
          ...(sales > 0 ? [row("Average sale", ether(volume / sales))] : []),
          ...(top ? [row(bestLabel(bars), top)] : []),
        ],
      )
    }
    case "spread": {
      const [sales, floor] = await Promise.all([q.salesOf(ctx.run, bars, address), floors()])
      const wallets = await q.saleWallets(ctx.run, bars, address)
      const prices = sales.map((x) => inEth(x.wei)).sort((a, b) => a - b)
      const mid = prices.length >> 1
      const median = prices.length % 2 ? prices[mid]! : (prices[mid - 1]! + prices[mid]!) / 2
      const top = sales.reduce<q.Sale | undefined>(
        (a, b) => (!a || BigInt(b.wei) > BigInt(a.wei) ? b : a),
        undefined,
      )
      return built(
        {
          type: "scatter",
          head: head("Every sale", `${count(sales.length)} sales`),
          axis: line,
          dots: sales.map((x): Point => [x.ts, inEth(x.wei)]),
          floor,
          gap: LINE_GAP_S[window],
          fmt: ether,
        },
        top
          ? [
              row("Sales", sales.length),
              `Buyers / Sellers: ${count(wallets.buyers)} / ${count(wallets.sellers)}`,
              row("Average", ether(sum(prices) / prices.length)),
              row("Median", ether(median)),
              row("Lowest", ether(prices[0]!)),
              `Highest: ${ether(inEth(top.wei))}, #${escapeHtml(top.tokenId)}`,
            ]
          : ["No sales in this period."],
      )
    }
    case "buyers": {
      const wallets = await q.saleWallets(ctx.run, bars, address)
      const [up, down] = [zeros(bars.count), zeros(bars.count)]
      for (const b of wallets.buckets) {
        up[b.b] = b.buyers
        down[b.b] = b.sellers
      }
      return built(
        {
          type: "mirror",
          head: head("Buyers vs sellers"),
          axis: bars,
          up,
          down,
          sides: [
            { total: count(wallets.buyers), label: "Buyers" },
            { total: count(wallets.sellers), label: "Sellers" },
          ],
        },
        [row("Buyers", wallets.buyers), row("Sellers", wallets.sellers)],
      )
    }
    case "top": {
      const sales = await q.salesOf(ctx.run, bars, address)
      const top = sales.sort((a, b) => (BigInt(b.wei) > BigInt(a.wei) ? 1 : -1)).slice(0, 8)
      const rows: RankRow[] = top.map((x) => ({
        label: `#${x.tokenId}`,
        value: inEth(x.wei),
        text: ether(inEth(x.wei)),
        ca: utcDate(x.ts),
        color: "cool",
      }))
      const first = top[0]
      return built(
        { type: "rank", head: head("Biggest sales"), rows },
        first
          ? [
              `Biggest: ${price(inEth(first.wei))}, #${escapeHtml(first.tokenId)}`,
              row("Sold", utcTime(first.ts, true)),
              row("Sales", sales.length),
            ]
          : ["No sales in this period."],
      )
    }
    case "owners": {
      const slug = s?.col?.slug
      const items = ctx.deps.items
      const holders = slug && items ? await items.holders(slug) : "unavailable"
      if (holders === "unavailable") throw new SourceError("holders")
      const top = holders.slice(0, 8)
      const held = top.reduce((n, h) => n + h.quantity, 0)
      return built(
        {
          type: "rank",
          head: {
            ...head(
              "Biggest holders",
              owners === null ? undefined : `${count(owners)} holder${owners === 1 ? "" : "s"}`,
            ),
            what: "Biggest holders",
          },
          rows: top.map((h) => ({
            label: shortAddress(h.address),
            value: h.quantity,
            text: count(h.quantity),
            color: "cool",
          })),
        },
        [
          ...(owners === null ? [] : [row("Holders", ownersText(owners))]),
          ...(top[0] ? [row("Biggest holder", `${count(top[0].quantity)} items`)] : []),
          ...(supply !== null && Number(supply) > 0
            ? [row(`Top ${top.length} hold`, `${Math.round((held / Number(supply)) * 100)}%`)]
            : []),
        ],
      )
    }
    case "mints": {
      // Only finished days are stored, so 24 hours shows the last 7 days.
      const shown = window === "24h" ? "7d" : window
      const firstMint = wholeHistory ? await q.firstMint(ctx.run, address) : null
      const minted = newSince(shown, ctx.now, firstMint)
      const days = since(barRange(shown, ctx.now), minted)
      const values = zeros(days.count)
      for (const d of await q.nftDays(ctx.run, days, address)) {
        const b = Math.floor((midOfDay(d.ts) - days.from) / days.step)
        if (b >= 0 && b < days.count && d.mints !== null) values[b]! += Number(d.mints)
      }
      const total = sum(values)
      const top = best(days, values, count)
      return built(
        {
          type: "bars",
          head: {
            ...head("Mints", `${count(total)} mints`),
            what: `Mints per day, ${periodOf(shown, minted)}`,
          },
          axis: days,
          series: [{ color: "cool", values }],
          fmt: count,
        },
        [row(`Mints, ${shown}`, total), ...(top ? [row("Best day", top)] : [])],
      )
    }
    default:
      return { text: `Stats for ${escapeHtml(name)} don't include ${metric}.` }
  }
}

/** Noon of the UTC day starting at `ts`. */
const midOfDay = (ts: number) => ts + 43_200
