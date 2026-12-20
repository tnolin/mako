import type { LaunchEvent, SwapEvent, TradeEvent } from "@ink-indexer/events"
import { quoteText, quoteUnits, valueText } from "../cards/money"
import { clean, count, pct1, usd } from "../format"
import type { Row } from "../history"
import { SENTRY } from "../launchpads"
import type { Prices } from "../prices"
import { PRIORITY } from "../settings"
import { creatorLinks, makeCard } from "./card"
import { withHooks } from "./hooks-row"
import { launchTxTrades } from "./stats"
import type { Candidate } from "./types"

/** The launch count, this one included, from which a Sentry card warns about the creator. */
const SERIAL_WARNING_MIN_LAUNCHES = 3

/** A Sentry trade fee above this, in basis points, gets a `fee` row. */
const FEE_ROW_ABOVE_BPS = 100

/** What the card says about the token's creator and name. */
export type NewTokenStats = {
  launches: number
  bonded: number
  /** Sentry only: the highest market cap of each of the creator's earlier tokens, per quote asset. */
  best: { quote: string; ath: string }[]
  /** Sentry only: earlier launches with the same name. */
  sameName: number
}

/** The launch count at which a creator can be a serial launcher, whose launches send no NEW TOKEN. */
export const SERIAL_LAUNCHER_MIN_LAUNCHES = 10

/** A Sentry launch with this many earlier tokens of its name, on any launchpad, sends no NEW TOKEN. */
export const COPIED_NAME_MIN = 10

/** A creator's Sentry launches within 24 hours from which they send no NEW TOKEN. */
export const DAILY_LAUNCH_LIMIT = 3

/**
 * On Sentry, a creator with that many earlier Sentry launches. Elsewhere, a creator with that many launches and
 * none bonded; a token that starts in a pool never bonds, so those launches always send.
 */
export const isSerialLauncher = (
  launch: Pick<LaunchEvent, "startsInPool" | "launchpad">,
  stats: { launches: number; bonded: number; onLaunchpad: number },
): boolean =>
  launch.launchpad === SENTRY
    ? // The count includes this launch.
      stats.onLaunchpad > SERIAL_LAUNCHER_MIN_LAUNCHES
    : launch.startsInPool !== true &&
      stats.launches >= SERIAL_LAUNCHER_MIN_LAUNCHES &&
      stats.bonded === 0

export function newToken(
  ev: Row<LaunchEvent>,
  trades: Row<TradeEvent>[],
  /** The swaps of the launch transaction, for a token that starts in a pool. */
  swaps: Row<SwapEvent>[],
  stats: NewTokenStats,
  prices: Prices,
): Candidate {
  const l = ev.p
  const card = makeCard("new", "NEW TOKEN", l, [], creatorLinks(l))
  const others = (l.markets?.length ?? 0) - 1
  const rows: [string, string][] = [
    ["pair", `${card.ticker}/${prices.symbol(l.quoteAsset)}${others > 0 ? ` +${others}` : ""}`],
  ]
  const sentry = l.launchpad === SENTRY
  if (sentry && l.startMarketCap !== undefined)
    rows.push(["mcap", valueText(l.startMarketCap, l.quoteAsset, prices)])
  if (sentry && (l.feeBps ?? 0) > FEE_ROW_ABOVE_BPS)
    rows.push(["fee", `${l.feeBps! / 100}% per trade`])
  // A token that starts in a pool has no curve, so nothing to bond at.
  if (l.targetRaise !== null)
    rows.push(["bonds at", quoteText(l.targetRaise, l.quoteAsset, prices)])
  const devBuys = [
    ...launchTxTrades(trades, l.txHash),
    // Only market 0's pool: a launch transaction can also swap in the token's other markets.
    ...swaps.filter((s) => s.p.txHash === l.txHash && s.p.poolId === l.poolId),
  ].filter((t) => t.p.side === "buy" && t.p.trader === l.creator)
  if (devBuys.length > 0) {
    const quote = devBuys.reduce((s, t) => s + BigInt(t.p.quoteAmount), 0n)
    const tokens = devBuys.reduce((s, t) => s + BigInt(t.p.tokenAmount), 0n)
    const share = Number((tokens * 1_000_000n) / BigInt(l.totalSupply)) / 10_000
    rows.push(["dev buy", `${quoteText(quote, l.quoteAsset, prices, false)} (${pct1(share)})`])
  }
  const launches = `${count(stats.launches)} launch${stats.launches === 1 ? "" : "es"}`
  // Sentry tokens can't bond, so their card has no bonded count.
  let dev = `${launches} | ${count(stats.bonded)} bonded`
  if (sentry) {
    const priced = stats.best.flatMap(({ quote, ath }) => {
      const p = prices.usd(quote)
      return p === null ? [] : [quoteUnits(ath, quote) * p]
    })
    dev = priced.length > 0 ? `${launches} | best ${usd(Math.max(...priced))} mcap` : launches
  }
  rows.push(["dev", dev])
  const warnings: string[] = []
  if (sentry && stats.launches >= SERIAL_WARNING_MIN_LAUNCHES)
    warnings.push(`⚠ SERIAL CREATOR: ${launches}`)
  if (stats.sameName > 0)
    warnings.push(
      `⚠ ${count(stats.sameName)} earlier token${stats.sameName === 1 ? "" : "s"} named ${clean(card.name, 64)}`,
    )
  return {
    alert: "new",
    eventId: ev.id,
    target: l.token,
    dedupeKey: `new:${l.token}`,
    priority: PRIORITY.new,
    eventTs: l.blockTimestamp,
    card: {
      ...card,
      rows: withHooks(rows, l),
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  }
}
