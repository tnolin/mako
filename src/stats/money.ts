import type { Logger } from "../log"
import { cappedJson, NATIVE } from "../prices"
import { QUOTE_ASSETS, quoteDecimals } from "../quotes"
import { quoteCloses, type Range, type Run } from "./queries"

const KRAKEN = "https://api.kraken.com/0/public/OHLC?pair=XETHZUSD&interval="
const MAX_BYTES = 1024 * 1024
const TIMEOUT_MS = 8000
const KEEP_MS = 5 * 60_000

const WETH = "0x4200000000000000000000000000000000000006"
/** Priced at $1, as in prices.ts. */
export const STABLES = Object.entries(QUOTE_ASSETS)
  .filter(([, a]) => a.symbol.startsWith("USD"))
  .map(([address]) => address)
const isEth = (q: string) => q === NATIVE || q === WETH

/** [unix seconds, price], oldest first. */
export type Series = [number, number][]

/** The price at `ts`: the last point at or before it, else the first one. */
export function at(series: Series, ts: number): number | null {
  let lo = 0
  let hi = series.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (series[mid]![0] <= ts) lo = mid
    else hi = mid - 1
  }
  return series[lo]?.[1] ?? null
}

export type EthUsd = (ts: number) => number | null
/** ETH/USD history. Null when Kraken gives none. */
export type History = () => Promise<EthUsd | null>

/** ETH/USD from Kraken's hourly candles (the last 30 days) and daily candles (older), kept for 5 minutes. */
export function createEthHistory(deps: {
  fetch?: typeof fetch
  now?: () => number
  log: Logger
}): History {
  const { fetch: f = fetch, now = Date.now, log } = deps
  let cached: { at: number; rate: Promise<EthUsd | null> } | undefined

  async function candles(interval: number): Promise<Series> {
    const res = await f(`${KRAKEN}${interval}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`)
    const body = (await cappedJson(res, MAX_BYTES)) as { result?: { XETHZUSD?: unknown } }
    const rows = body.result?.XETHZUSD
    if (!Array.isArray(rows) || rows.length === 0) throw new Error("Kraken sent no candles")
    // A candle's close is the price at its end.
    return rows.map((r: [number, string, string, string, string]) => [r[0], Number(r[4])])
  }

  async function load(): Promise<EthUsd | null> {
    try {
      const [hourly, daily] = await Promise.all([candles(60), candles(1440)])
      return (ts) => at(ts >= hourly[0]![0] ? hourly : daily, ts)
    } catch (err) {
      log("warn", "ETH/USD history fetch failed", { error: String(err) })
      cached = undefined
      return null
    }
  }

  return () => {
    if (!cached || now() - cached.at >= KEEP_MS) cached = { at: now(), rate: load() }
    return cached.rate
  }
}

export type Money = {
  /** What amounts are shown in: USD, ETH without ETH/USD history, or a quote's symbol (`inQuote`). */
  unit: string
  /** `unit` per whole token of `quote` at `ts`, or null when there is no price. */
  rate(quote: string, ts: number): number | null
  /** Quote base units in `unit`, or null. */
  value(raw: string | number, quote: string, ts: number): number | null
}

/**
 * Prices quote currencies over time: ETH from Kraken, stablecoins at $1, and any other (wQQQx, HKT) from the
 * hourly closes of its own v4 pools against ETH or a stablecoin, taking the pool with the most swaps.
 */
export async function loadMoney(
  run: Run,
  history: History,
  range: Range,
  quotes: Iterable<string>,
): Promise<Money> {
  const eth = await history()
  const others = [...new Set(quotes)].filter((q) => !isEth(q) && !STABLES.includes(q))
  const series = new Map<string, { base: string; points: Series }>()
  if (others.length > 0) {
    const rows = await quoteCloses(run, range, others, [NATIVE, WETH, ...STABLES])
    const pools = new Map<string, { quote: string; base: string; swaps: number; points: Series }>()
    for (const r of rows) {
      const key = `${r.quote}:${r.pool}`
      const pool = pools.get(key) ?? { quote: r.quote, base: r.base, swaps: 0, points: [] }
      pools.set(key, pool)
      pool.swaps += r.swaps
      const price = priceOf(r.close, r.straight, quoteDecimals(r.quote), quoteDecimals(r.base))
      if (price !== null) pool.points.push([r.ts, price])
    }
    for (const p of [...pools.values()].sort((a, b) => a.swaps - b.swaps)) series.set(p.quote, p)
  }
  const unit = eth ? "USD" : "ETH"
  function rate(quote: string, ts: number): number | null {
    if (isEth(quote)) return eth ? eth(ts) : 1
    if (STABLES.includes(quote)) return eth ? 1 : null
    const s = series.get(quote)
    const price = s ? at(s.points, ts) : null
    if (price === null) return null
    if (isEth(s!.base)) return rate(NATIVE, ts) === null ? null : price * rate(NATIVE, ts)!
    return eth ? price : null
  }
  return {
    unit,
    rate,
    value(raw, quote, ts) {
      const r = rate(quote, ts)
      return r === null ? null : (Number(raw) / 10 ** quoteDecimals(quote)) * r
    },
  }
}

const sameQuote = (a: string, b: string) => a === b || (isEth(a) && isEth(b))

/** Amounts in `quote` itself, for a currency with no price. Amounts in other currencies have none. */
export function inQuote(quote: string): Money {
  const rate = (q: string) => (sameQuote(q, quote) ? 1 : null)
  return {
    unit: QUOTE_ASSETS[quote]?.symbol ?? "ETH",
    rate,
    value: (raw, q) => (rate(q) === null ? null : Number(raw) / 10 ** quoteDecimals(q)),
  }
}

/** Whether an amount is left out of `money`'s figures for lack of a price. */
export const unpriced = (money: Money, raw: string, quote: string, ts: number) =>
  Number(raw) > 0 && money.value(raw, quote, ts) === null

/** Quote per whole token from a pool's sqrtPriceX96, given both currencies' decimals. */
export function priceOf(
  sqrtPriceX96: string,
  straight: boolean,
  tokenDecimals: number,
  quoteDec: number,
): number | null {
  const raw = (Number(sqrtPriceX96) / 2 ** 96) ** 2
  if (!(raw > 0) || !Number.isFinite(raw)) return null
  return (straight ? raw : 1 / raw) * 10 ** (tokenDecimals - quoteDec)
}
