import { tokenNames } from "../dex-tokens"
import { clean, count, utcDate, utcTime } from "../format"
import type { BotDeps } from "../menus/deps"
import { QUOTE_ASSETS, shortAddress } from "../quotes"
import { dangerVerdicts } from "../token-check"
import { verifiedAddresses } from "../verified"
import { dollars, ether } from "./format"
import { at, type History, loadMoney, type Money, type Series } from "./money"
import { STAT_WINDOWS, type StatWindow } from "./parse"
import type { Range, Run } from "./queries"

/** What building one chart needs. */
export type Ctx = {
  deps: BotDeps
  run: Run
  history: History
  now: number
}

/** A data source that did not answer. The message names it for the person who asked. */
export class SourceError extends Error {}

const WINDOW_S: Record<StatWindow, number> = {
  "24h": 86_400,
  "7d": 7 * 86_400,
  "30d": 30 * 86_400,
  "90d": 90 * 86_400,
}
/** Bars: hours over 24h, else days. */
const BAR_S: Record<StatWindow, number> = {
  "24h": 3600,
  "7d": 86_400,
  "30d": 86_400,
  "90d": 86_400,
}
/** Line points. Pool totals are hourly, so a line from them has at least an hour between points. */
const LINE_S: Record<StatWindow, number> = { "24h": 600, "7d": 3600, "30d": 14_400, "90d": 43_200 }
/** A line breaks where it has no point for this long. */
export const LINE_GAP_S: Record<StatWindow, number> = {
  "24h": 6 * 3600,
  "7d": 86_400,
  "30d": 2.5 * 86_400,
  "90d": 5 * 86_400,
}

/** Whole UTC days ending with today's so far; over 24h, hours ending with this one. */
function rangeOf(window: StatWindow, now: number, step: number): Range {
  const hourly = window === "24h"
  const unit = hourly ? 3600 : 86_400
  const to = Math.floor(now / unit) * unit + unit
  const from = to - WINDOW_S[window]
  return { from, to, step, count: Math.ceil((to - from) / step), hourly }
}
export const barRange = (w: StatWindow, now: number) => rangeOf(w, now, BAR_S[w])
export const lineRange = (w: StatWindow, now: number, hourly = false) =>
  rangeOf(w, now, hourly ? Math.max(LINE_S[w], 3600) : LINE_S[w])

/** `r` from `start` on, when that is inside it. */
export const since = (r: Range, start: number | null): Range =>
  start === null || start <= r.from
    ? r
    : { ...r, from: start, count: Math.ceil((r.to - start) / r.step) }

/** The day of a first trade, sale or mint that the window holds: the days before it would be empty. */
export function newSince(w: StatWindow, now: number, first: number | null): number | null {
  if (w === "24h" || first === null) return null
  const day = first - (first % 86_400)
  return day >= barRange(w, now).from ? day : null
}

/** The period a chart's heading names. */
export const periodOf = (w: StatWindow, start: number | null) =>
  start === null ? w : `since ${utcDate(start)}`

/** A line from `start` on has the finer points of the shortest window that holds it. */
export function lineSince(w: StatWindow, now: number, start: number | null, hourly = false): Range {
  const short = start !== null && start > barRange(w, now).from
  const fits = short ? STAT_WINDOWS.slice(1).find((v) => barRange(v, now).from <= start)! : w
  return since(lineRange(fits, now, hourly), start)
}

/** A bucket's middle, for pricing what happened in it. */
export const midOf = (r: Range, b: number) => Math.min(r.from + (b + 0.5) * r.step, r.to - 3600)

export const zeros = (n: number): number[] => Array.from({ length: n }, () => 0)
export const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

export const fmtMoney = (money: Pick<Money, "unit">) => (n: number) =>
  money.unit === "USD" ? dollars(n) : ether(n).replace(/ETH$/, money.unit)

/** The caption line of a figure that could not count every amount. */
export const LEFT_OUT = "Amounts in currencies without a price are left out."

/** The best bucket of a series as "$4.16M, Dec 24", or null when it is all zero. */
export function best(r: Range, values: number[], fmt: (n: number) => string): string | null {
  const max = Math.max(...values)
  if (!(max > 0)) return null
  const ts = r.from + values.indexOf(max) * r.step
  return `${fmt(max)}, ${r.step < 86_400 ? utcTime(ts, true) : utcDate(ts)}`
}
export const bestLabel = (r: Range) => (r.step < 86_400 ? "Best hour" : "Best day")

export const row = (label: string, value: string | number) =>
  `${label}: ${typeof value === "number" ? count(value) : value}`

export function moneyFor(ctx: Ctx, range: Range, quotes: Iterable<string>): Promise<Money> {
  return loadMoney(ctx.run, ctx.history, range, quotes)
}

/** ETH in `money`'s unit at `ts`, for NFT sales, which are priced in ETH and WETH. */
export const ethIn = (money: Money, ts: number) =>
  money.value("1000000000000000000", "0x0000000000000000000000000000000000000000", ts) ?? 0

export { at, type Series }

export type TokenLabel = { ticker: string; name: string; verified: boolean }

/**
 * Ticker and name of each token: from its launch or MAKO's own table, else from DexScreener. A token no
 * source names shows its short address.
 */
export async function tokenLabels(ctx: Ctx, tokens: string[]): Promise<Map<string, TokenLabel>> {
  const { sql } = ctx.deps
  const [stored, verified] = await Promise.all([
    tokenNames(sql, tokens),
    verifiedAddresses(sql, "token"),
  ])
  const unknown = tokens.filter((t) => !stored.get(t)?.ticker && !QUOTE_ASSETS[t])
  const found = await dexNames(ctx, unknown)
  return new Map(
    tokens.map((t) => {
      const s = stored.get(t)
      const d = found.get(t)
      const ticker =
        clean(s?.ticker, 20) || QUOTE_ASSETS[t]?.symbol || clean(d?.ticker, 20) || shortAddress(t)
      const name = clean(s?.name || d?.name, 48) || ticker
      return [t, { ticker, name, verified: verified.includes(t) }]
    }),
  )
}

async function dexNames({ deps }: Ctx, tokens: string[]) {
  if (!deps.dex || tokens.length === 0) return new Map<string, { ticker: string; name: string }>()
  try {
    return new Map((await deps.dex.tokens(tokens.slice(0, 30))).map((t) => [t.address, t]))
  } catch (err) {
    // Names only: the chart still has each token's address.
    deps.log("warn", "token names not read", { error: String(err) })
    return new Map<string, { ticker: string; name: string }>()
  }
}

/** HyperBloom's verdicts of the dangerous tokens among `tokens`. Verified tokens are not checked. */
export async function flagged(ctx: Ctx, tokens: string[]): Promise<Map<string, string>> {
  const verified = new Set(await verifiedAddresses(ctx.deps.sql, "token"))
  return dangerVerdicts(
    ctx.deps.checkToken,
    tokens.filter((t) => !verified.has(t)),
  )
}
