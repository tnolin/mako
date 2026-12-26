import type { LaunchEvent, SwapEvent, TradeEvent } from "@ink-indexer/events"
import type { Card } from "../cards/card"
import { priceText, quoteText, quoteUnits, valueText } from "../cards/money"
import { bar, bpsChange, clean, compact, units } from "../format"
import { swapLiquidity } from "../pool"
import type { Prices } from "../prices"
import { BIG_USD_STEPS, PRIORITY } from "../settings"
import { makeCard } from "./card"
import { withHooks } from "./hooks-row"
import { prevSoldBps } from "./stats"
import type { Candidate, SwapCtx, TradeCtx } from "./types"

/** The smallest selectable percentage; recipients compare each candidate with their own setting. */
export const MIN_BIG_BPS = 250

// shortcut: every trade from the smallest USD step up builds a card and is checked against every user and
// chat, though only watchers at a USD amount take most of them. Past a few thousand trades a minute, skip
// tokens nobody watches at an amount that low.
const quoteUsd = (p: TradeEvent | SwapEvent, prices: Prices): number | null => {
  const price = prices.usd(p.quoteAsset)
  return price === null ? null : quoteUnits(BigInt(p.quoteAmount), p.quoteAsset) * price
}

/** Amounts of 1,000 or more use `compact`, amounts from 1 keep up to two decimals, smaller ones three significant digits. */
const tokenCount = (n: number): string =>
  n >= 1000
    ? compact(n)
    : n >= 0.9995
      ? n.toLocaleString("en-US", { maximumFractionDigits: 2 })
      : n.toFixed(Math.min(18, Math.ceil(-Math.log10(n)) + 2)).replace(/0+$/, "")

/**
 * A BIG BUY/SELL card: the quote side, the tokens traded and their price, then the rows of the
 * trade's market. The trader and transaction go in `trade` for the renderer's explorer links.
 */
function bigCard(
  l: LaunchEvent,
  p: TradeEvent | SwapEvent,
  prices: Prices,
  market: Card["rows"],
): Card {
  const buy = p.side === "buy"
  const price = priceText(p.quoteAmount, p.tokenAmount, p.quoteAsset, prices)
  const tokens: Card["rows"] =
    BigInt(p.tokenAmount) === 0n
      ? []
      : [
          ["tokens", `${tokenCount(units(p.tokenAmount))} ${clean(l.ticker, 32) || "?"}`],
          ...(price === null ? [] : [["price", price] as [string, string]]),
        ]
  const rows: Card["rows"] = [
    [buy ? "bought" : "sold", quoteText(p.quoteAmount, p.quoteAsset, prices)],
    ...tokens,
    ...market,
  ]
  return {
    ...makeCard("big", buy ? "BIG BUY" : "BIG SELL", l, withHooks(rows, l)),
    ...(buy ? {} : { points: undefined }),
    trade: { side: p.side, trader: p.trader, txHash: p.txHash },
  }
}

export function big(t: TradeCtx): Candidate[] {
  const p = t.ev.p
  const l = t.launch.p
  if (p.txHash === l.txHash) return []
  if (p.side === "sell" && p.trader === l.creator) return []
  const sizeBps = Number((BigInt(p.quoteAmount) * 10_000n) / BigInt(p.target))
  const usd = quoteUsd(p, t.prices)
  if (sizeBps < MIN_BIG_BPS && (usd ?? 0) < BIG_USD_STEPS[0]) return []
  return [
    {
      alert: "big",
      eventId: t.ev.id,
      target: p.token,
      dedupeKey: `big:${p.txHash}:${p.logIndex}`,
      priority: PRIORITY.big,
      separate: true,
      eventTs: p.blockTimestamp,
      sizeBps,
      quoteUsd: usd,
      card: bigCard(l, p, t.prices, [
        ["curve", `${bar(p.soldBps)} ${bpsChange(p.soldBps - prevSoldBps(t.trades, t.ev.id))}`],
        ["mcap", valueText(p.marketCap, p.quoteAsset, t.prices)],
      ]),
    },
  ]
}

/**
 * BIG BUY/SELL on a pool trade, sized against the pool's quote side before the trade. Every threshold needs the
 * trade's USD value, so without a price nothing is sent.
 */
export function bigSwap(s: SwapCtx): Candidate[] {
  const p = s.ev.p
  const l = s.launch.p
  if (p.side === "sell" && p.trader === l.creator) return []
  const quote = BigInt(p.quoteAmount)
  const liquidity = BigInt(p.quoteLiquidity)
  const buy = p.side === "buy"
  const before = buy ? liquidity - quote : liquidity + quote
  const usd = quoteUsd(p, s.prices)
  if (usd === null || usd < BIG_USD_STEPS[0]) return []
  // A pool that held no quote before the trade has no percentage; a USD threshold still applies.
  const sizeBps = before > 0n ? Number((quote * 10_000n) / before) : 0
  return [
    {
      alert: "big",
      eventId: s.ev.id,
      target: p.token,
      dedupeKey: `big:${p.txHash}:${p.logIndex}`,
      priority: PRIORITY.big,
      separate: true,
      eventTs: p.blockTimestamp,
      sizeBps,
      quoteUsd: usd,
      pool: true,
      card: bigCard(l, p, s.prices, [
        ["mcap", valueText(s.market.p.marketCap, s.market.p.quoteAsset, s.prices)],
        ["liquidity", valueText(swapLiquidity(p), p.quoteAsset, s.prices)],
      ]),
    },
  ]
}
