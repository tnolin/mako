import type { Card } from "../cards/card"
import type { DexToken } from "../dexscreener"
import { age, buysSells, usd } from "../format"
import { DEXSCREENER } from "../launchpads"
import { PRIORITY } from "../settings"
import { MIN_LIQUIDITY_USD } from "../tokens"
import type { TargetRow } from "./mcap"
import { PUMP_BPS } from "./pumping"
import type { Candidate } from "./types"

/** PUMPING measures from the lowest market cap of this long. */
const WINDOW_S = 600

/** What the checks keep for one token between requests. */
export type History = {
  pool: string
  samples: { ts: number; mcap: number }[]
}

export type Reading = { gainBps: number; fromTs: number }

/**
 * One check of a token. `healthy` says alerts may be built on it: the same pool as the last check, with at least
 * $1,000 of liquidity. `reading` is the market cap's rise over the lowest of the last 10 minutes. A token without
 * history has that low worked out from DexScreener's 5-minute price change, so one found during a rise can alert.
 */
export function readCheck(
  before: History | undefined,
  t: DexToken,
  now: number,
): { history: History; healthy: boolean; reading: Reading | null } {
  const changed = before !== undefined && before.pool !== t.pool
  const samples = changed ? [] : (before?.samples ?? []).filter((s) => s.ts >= now - WINDOW_S)
  const history = { pool: t.pool, samples }
  const liquid = t.liquidity !== null && t.liquidity >= MIN_LIQUIDITY_USD
  if (t.mcap === null || t.mcap <= 0) return { history, healthy: false, reading: null }
  if (changed || !liquid) {
    // The new pool's first sample: without it the next check would measure across the two pools.
    if (changed) samples.push({ ts: now, mcap: t.mcap })
    return { history, healthy: false, reading: null }
  }
  if (samples.length === 0 && t.change5m !== null && t.change5m > -100)
    samples.push({ ts: now - 300, mcap: t.mcap / (1 + t.change5m / 100) })
  samples.push({ ts: now, mcap: t.mcap })
  // Of equal lows the latest, so the card claims no longer a rise than the figures show.
  const low = samples.reduce((a, b) => (b.mcap <= a.mcap ? b : a))
  const gainBps = Math.round(((t.mcap - low.mcap) / low.mcap) * 10_000)
  return { history, healthy: true, reading: { gainBps, fromTs: low.ts } }
}

function dexCard(alert: "pumping" | "mcap", title: string, t: DexToken, rows: Card["rows"]): Card {
  return {
    alert,
    title,
    ticker: t.ticker,
    name: t.name,
    launchpad: "DexScreener",
    launchpadKey: DEXSCREENER,
    rows,
    links: t.links,
    token: t.address,
    imageUrl: t.imageUrl,
  }
}

const poolAge = (t: DexToken, now: number): Card["rows"] =>
  t.poolCreatedAt === null ? [] : [["pool age", age(now - t.poolCreatedAt)]]
const hourVolume = (t: DexToken): Card["rows"] =>
  t.volume1h === null ? [] : [["volume", `${usd(t.volume1h)} (1h)`]]

/** Marks a token without links, which a chat's Links only filter may skip. */
const unlinked = (t: DexToken) => (t.links.length === 0 ? { unlinked: true as const } : {})

/** What a token needs for feeds to get its PUMPING, beside each chat's own market cap minimum. */
const FEED_MIN = { volume24h: 25_000, volume1h: 5_000, liquidity: 10_000 }
const busy = (t: DexToken): boolean =>
  (t.volume24h ?? 0) >= FEED_MIN.volume24h &&
  (t.volume1h ?? 0) >= FEED_MIN.volume1h &&
  (t.liquidity ?? 0) >= FEED_MIN.liquidity

/** PUMPING for one check. A rise under the alert's smallest threshold is only recorded by the re-arm state. */
export function dexPumping(t: DexToken, r: Reading, now: number, eventId: string): Candidate {
  const observeOnly = r.gainBps < PUMP_BPS
  const mins = Math.max(1, Math.ceil((now - r.fromTs) / 60))
  const rows: Card["rows"] = observeOnly
    ? []
    : [
        ["pumped", `+${Math.floor(r.gainBps / 100)}% (${mins}m)`],
        ["mcap", usd(t.mcap!)],
        ...(t.liquidity === null ? [] : [["liquidity", usd(t.liquidity)] as [string, string]]),
        ...hourVolume(t),
        ...(t.trades1h
          ? [["trades", `${buysSells(t.trades1h.buys, t.trades1h.sells)} (1h)`] as [string, string]]
          : []),
        ...poolAge(t, now),
      ]
  return {
    alert: "pumping",
    eventId,
    target: t.address,
    dedupeKey: `pump:dex:${t.address}:${now}`,
    priority: PRIORITY.pumping,
    eventTs: now,
    mcapUsd: t.mcap,
    pump: { token: t.address, gainBps: r.gainBps, ...(observeOnly ? { observeOnly } : {}) },
    hourlyPump: true,
    ...(busy(t) ? {} : { feedBlocked: true }),
    ...unlinked(t),
    card: dexCard("pumping", "PUMPING", t, rows),
  }
}

/** MCAP TARGET for one target the check's market cap reached. */
export function dexTarget(t: DexToken, r: TargetRow, now: number, eventId: string): Candidate {
  return {
    alert: "mcap",
    eventId,
    target: t.address,
    dedupeKey: `mcap:${r.kind}${r.id}:${t.address}:${r.usd}:${r.setAt}`,
    priority: PRIORITY.mcap,
    eventTs: now,
    recipient: r.kind === "u" ? { user: r.id } : { chat: r.id },
    mcapTarget: { usd: r.usd, setUsd: r.setUsd, setAt: r.setAt },
    card: dexCard("mcap", "MCAP TARGET", t, [
      ["mcap", usd(t.mcap!)],
      ["target", `${usd(r.usd)} (set at ${usd(r.setUsd)})`],
      ...hourVolume(t),
      ...poolAge(t, now),
    ]),
  }
}
