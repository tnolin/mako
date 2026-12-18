import type { LaunchEvent, SwapEvent, TradeEvent } from "@ink-indexer/events"
import { quoteText } from "../cards/money"
import { count, pct1 } from "../format"
import type { Row } from "../history"
import { SENTRY } from "../launchpads"
import type { Prices } from "../prices"
import { PRIORITY } from "../settings"
import { creatorLinks, makeCard } from "./card"
import { withHooks } from "./hooks-row"
import { launchTxTrades } from "./stats"
import type { Candidate } from "./types"

/** The launch count at which a creator can be a serial launcher, whose launches send no NEW TOKEN. */
export const SERIAL_LAUNCHER_MIN_LAUNCHES = 10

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
  stats: { launches: number; bonded: number },
  prices: Prices,
): Candidate {
  const l = ev.p
  const card = makeCard("new", "NEW TOKEN", l, [], creatorLinks(l))
  const others = (l.markets?.length ?? 0) - 1
  const rows: [string, string][] = [
    ["pair", `${card.ticker}/${prices.symbol(l.quoteAsset)}${others > 0 ? ` +${others}` : ""}`],
  ]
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
  rows.push([
    "dev",
    l.launchpad === SENTRY ? launches : `${launches} | ${count(stats.bonded)} bonded`,
  ])
  return {
    alert: "new",
    eventId: ev.id,
    target: l.token,
    dedupeKey: `new:${l.token}`,
    priority: PRIORITY.new,
    eventTs: l.blockTimestamp,
    card: { ...card, rows: withHooks(rows, l) },
  }
}
