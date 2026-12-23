import type { LaunchEvent, SwapEvent, TradeEvent } from "@ink-indexer/events"
import type { Card } from "../cards/card"
import { priceText, quoteText, quoteUnits, valueText } from "../cards/money"
import { bar, bpsChange, clean, compact, units } from "../format"
import { swapLiquidity } from "../pool"
import type { Prices } from "../prices"
import { PRIORITY } from "../settings"
import { makeCard } from "./card"
import { withHooks } from "./hooks-row"
import { prevSoldBps } from "./stats"
import type { Candidate, SwapCtx, TradeCtx } from "./types"

/** The smallest selectable threshold; recipients compare sizeBps with their own setting. */
export const MIN_BIG_BPS = 250
/** A pool trade worth less than this in USD never sends BIG, however thin the pool. */
export const BIG_MIN_USD = 1000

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
  if (sizeBps < MIN_BIG_BPS) return []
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
      card: bigCard(l, p, t.prices, [
        ["curve", `${bar(p.soldBps)} ${bpsChange(p.soldBps - prevSoldBps(t.trades, t.ev.id))}`],
        ["mcap", valueText(p.marketCap, p.quoteAsset, t.prices)],
      ]),
    },
  ]
}

/**
 * BIG BUY/SELL on a pool trade, sized against the pool's quote side before the trade. Without a USD price the
 * $1,000 minimum can't be checked, so nothing is sent.
 */
export function bigSwap(s: SwapCtx): Candidate[] {
  const p = s.ev.p
  const l = s.launch.p
  if (p.side === "sell" && p.trader === l.creator) return []
  const quote = BigInt(p.quoteAmount)
  const liquidity = BigInt(p.quoteLiquidity)
  const buy = p.side === "buy"
  const before = buy ? liquidity - quote : liquidity + quote
  if (before <= 0n) return []
  const price = s.prices.usd(p.quoteAsset)
  if (price === null || quoteUnits(quote, p.quoteAsset) * price < BIG_MIN_USD) return []
  const sizeBps = Number((quote * 10_000n) / before)
  if (sizeBps < MIN_BIG_BPS) return []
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
      card: bigCard(l, p, s.prices, [
        ["mcap", valueText(s.market.p.marketCap, s.market.p.quoteAsset, s.prices)],
        ["liquidity", valueText(swapLiquidity(p), p.quoteAsset, s.prices)],
      ]),
    },
  ]
}
