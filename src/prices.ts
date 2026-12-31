import type { Logger } from "./log"
import { QUOTE_ASSETS, SENTRY, shortAddress } from "./quotes"

export const NATIVE = "0x0000000000000000000000000000000000000000"
const KRAKEN = "https://api.kraken.com/0/public/Ticker?pair=XETHZUSD"
const INKY = "https://inkypump.com/api/xstocks/quote-assets?chainId=57073&pageSize=100"
const HOOKIT = "https://www.hookit.fun/api/launches"
// shortcut: the list holds every pool in one response (4.7 MiB at 2,290 pools), so this cap allows about
// 7,500 pools. Upgrade path: a paginated or per-quote price endpoint.
const HOOKIT_MAX_BYTES = 16 * 1024 * 1024
const DEXSCREENER_SENTRY = `https://api.dexscreener.com/token-pairs/v1/ink/${SENTRY}`
const DEXSCREENER_MAX_BYTES = 1024 * 1024
const ETH_FRESH_MS = 10 * 60_000
/** Freshness of InkyPump's, Hookit's and DexScreener's prices. */
const PAIR_FRESH_MS = 30 * 60_000
const OUTAGE_MS = 30 * 60_000

const WETH = "0x4200000000000000000000000000000000000006"
/** Stablecoins priced at exactly $1: USDG, USDC and USD₮0. */
const DOLLAR_QUOTES = new Set([
  "0xe343167631d89b6ffc58b88d6b7fb0228795491d",
  "0x2d270e6886d130d724215a266106e6832161eaed",
  "0x0200c29006150606b650577bbe7b6248f58470c1",
])

// shortcut: symbols of the 11 xStocks wrappers on 2026-10-12, used until InkyPump's list loads.
// The bot can't read indexer.hooks and makes no RPC call for symbols. Wrappers not listed here show the
// symbol from `QUOTE_ASSETS`, or a short address.
// Upgrade path: read wrapper symbols from the indexer or over RPC if the xStock set grows.
const SEED_SYMBOLS: Record<string, string> = {
  "0x943bf64d566c32a2bcd41ac92fb63c111cc9de8f": "AAPLx",
  "0xd37a850b99a8b80126e025c2ecfcdf853a1eb77d": "ACNx",
  "0x459d3ae62b86cc6125e06260dddfd3afed24a877": "GMEx",
  "0x30987adf0b11dc698438a99ba04ec3a1ab2c7eab": "MSTRx",
  "0x9ac987161435191b055447c288033ea34b0c1477": "NDAQx",
  "0x7d87fd6a379714194a797c0bbb8b40c30d250856": "NFLXx",
  "0xa8ddb5cd96b5222afe198316e9a57caa642850d5": "NVDAx",
  "0x4a2df09536f62341c9f946427d16414c04e21342": "PLTRx",
  "0x8e2eed8b8b5e13ea7bf38e50d7821d2c57309072": "SPCXx",
  "0xe7e553cd128f0011777323a0b44a7b96ea1cb540": "SPYx",
  "0xc3fdbe3a68ee5de461d30415a8165cf9aefe1171": "TSLAx",
}

export function parseKraken(json: unknown): number | null {
  const v = (json as { result?: { XETHZUSD?: { c?: unknown[] } } })?.result?.XETHZUSD?.c?.[0]
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
}

export function parseXstocks(json: unknown): Map<string, { usd: number | null; symbol: string }> {
  const out = new Map<string, { usd: number | null; symbol: string }>()
  const assets = (json as { assets?: unknown[] })?.assets ?? []
  for (const a of assets as {
    wrapperAddress?: string
    symbol?: string
    valuation?: { wrapperPriceUsd?: string | null } | null
  }[]) {
    if (!a.wrapperAddress || !a.symbol) continue
    const n = Number(a.valuation?.wrapperPriceUsd)
    out.set(a.wrapperAddress.toLowerCase(), {
      usd: a.valuation?.wrapperPriceUsd != null && Number.isFinite(n) && n > 0 ? n : null,
      symbol: a.symbol,
    })
  }
  return out
}

/** USD per quote currency from Hookit's launch list, which repeats the quote's price on every pool. */
export function parseHookit(json: unknown): Map<string, number> {
  const range = new Map<string, { min: number; max: number }>()
  const pools = (json as { pools?: unknown })?.pools
  for (const p of Array.isArray(pools) ? pools : []) {
    const { quoteAddress: quote, quoteUsd: usd } = (p ?? {}) as Record<string, unknown>
    if (typeof quote !== "string" || typeof usd !== "number") continue
    if (!Number.isFinite(usd) || usd <= 0) continue
    const key = quote.toLowerCase()
    const r = range.get(key)
    range.set(key, { min: Math.min(usd, r?.min ?? usd), max: Math.max(usd, r?.max ?? usd) })
  }
  const out = new Map<string, number>()
  // Pools that differ by more than 5% leave no way to tell which price is right.
  for (const [quote, { min, max }] of range) if (max <= min * 1.05) out.set(quote, min)
  return out
}

/**
 * SENTRY's USD price from DexScreener's pool list: that of the deepest Ink pool with SENTRY as the base token
 * and ETH, WETH or a stablecoin as the quote token. Anyone can open a pool against a worthless token, so no
 * other pool counts.
 */
export function parseSentry(json: unknown): number | null {
  let best: { usd: number; liquidity: number } | undefined
  for (const p of (Array.isArray(json) ? json : []) as {
    chainId?: string
    baseToken?: { address?: string }
    quoteToken?: { address?: string }
    priceUsd?: unknown
    liquidity?: { usd?: unknown }
  }[]) {
    const quote = p?.quoteToken?.address?.toLowerCase() ?? ""
    if (p?.chainId !== "ink" || p.baseToken?.address?.toLowerCase() !== SENTRY) continue
    if (quote !== NATIVE && quote !== WETH && !DOLLAR_QUOTES.has(quote)) continue
    const usd = Number(p.priceUsd)
    const liquidity = Number(p.liquidity?.usd)
    if (!Number.isFinite(usd) || usd <= 0 || !Number.isFinite(liquidity)) continue
    if (!best || liquidity > best.liquidity) best = { usd, liquidity }
  }
  return best?.usd ?? null
}

/** The body as JSON, read no further than `limit` bytes. */
export async function cappedJson(res: Response, limit: number): Promise<unknown> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength
    if (size > limit) throw new Error(`response over ${limit} bytes`)
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

export type Prices = {
  /** USD per whole quote token, or null when no fresh price exists. */
  usd(quote: string): number | null
  /** "ETH", the quote's symbol, or its short address. */
  symbol(quote: string): string
}

export function createPrices(deps: {
  fetch?: typeof fetch
  now?: () => number
  log: Logger
  report?: (msg: string) => void
}): Prices & { refresh(): Promise<void>; start(): () => void } {
  const { fetch: f = fetch, now = Date.now, log, report = () => {} } = deps
  let eth: { usd: number; at: number } | undefined
  let xs: { map: Map<string, { usd: number | null; symbol: string }>; at: number } | undefined
  let hk: { map: Map<string, number>; at: number } | undefined
  let sentry: { usd: number; at: number } | undefined
  const outage = {
    eth: { since: 0, reported: false },
    xs: { since: 0, reported: false },
    hk: { since: 0, reported: false },
    sentry: { since: 0, reported: false },
  }

  const health = (key: keyof typeof outage, ok: boolean, label: string) => {
    const o = outage[key]
    if (ok) {
      o.since = 0
      o.reported = false
      return
    }
    if (!o.since) o.since = now()
    if (!o.reported && now() - o.since >= OUTAGE_MS) {
      o.reported = true
      report(`${label} price unavailable for 30 minutes`)
    }
  }

  const request = async (url: string, init?: RequestInit) => {
    const res = await f(url, { ...init, signal: AbortSignal.timeout(10_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res
  }
  const get = async (url: string) => (await request(url)).json()

  const refreshEth = async () => {
    try {
      const v = parseKraken(await get(KRAKEN))
      if (v !== null) eth = { usd: v, at: now() }
    } catch (err) {
      log("warn", "ETH/USD fetch failed", { error: String(err) })
    }
    health("eth", eth !== undefined && now() - eth.at < ETH_FRESH_MS, "ETH/USD")
  }

  const refreshXstocks = async () => {
    try {
      const map = parseXstocks(await get(INKY))
      // An empty parse means the response shape changed: keep the old map and let the outage clock run.
      if (map.size === 0) throw new Error("no assets in response")
      xs = { map, at: now() }
    } catch (err) {
      log("warn", "xStock prices fetch failed", { error: String(err) })
    }
    health("xs", xs !== undefined && now() - xs.at < PAIR_FRESH_MS, "xStock/USD")
  }

  const refreshHookit = async () => {
    try {
      const res = await request(HOOKIT, { redirect: "error" })
      const map = parseHookit(await cappedJson(res, HOOKIT_MAX_BYTES))
      if (map.size === 0) throw new Error("no prices in response")
      hk = { map, at: now() }
    } catch (err) {
      log("warn", "Hookit pair prices fetch failed", { error: String(err) })
    }
    health("hk", hk !== undefined && now() - hk.at < PAIR_FRESH_MS, "Hookit pair/USD")
  }

  const refreshSentry = async () => {
    try {
      const res = await request(DEXSCREENER_SENTRY, { redirect: "error" })
      const usd = parseSentry(await cappedJson(res, DEXSCREENER_MAX_BYTES))
      if (usd === null) throw new Error("no price in response")
      sentry = { usd, at: now() }
    } catch (err) {
      log("warn", "SENTRY price fetch failed", { error: String(err) })
    }
    health("sentry", sentry !== undefined && now() - sentry.at < PAIR_FRESH_MS, "SENTRY/USD")
  }

  return {
    usd(quote) {
      const q = quote.toLowerCase()
      if (q === NATIVE || q === WETH) return eth && now() - eth.at < ETH_FRESH_MS ? eth.usd : null
      if (DOLLAR_QUOTES.has(q)) return 1
      const fresh = <T extends { at: number }>(feed: T | undefined) =>
        feed && now() - feed.at < PAIR_FRESH_MS ? feed : undefined
      if (q === SENTRY) return fresh(sentry)?.usd ?? null
      return fresh(xs)?.map.get(q)?.usd ?? fresh(hk)?.map.get(q) ?? null
    },
    symbol(quote) {
      const q = quote.toLowerCase()
      if (q === NATIVE) return "ETH"
      return xs?.map.get(q)?.symbol ?? SEED_SYMBOLS[q] ?? QUOTE_ASSETS[q]?.symbol ?? shortAddress(q)
    },
    async refresh() {
      await Promise.all([refreshEth(), refreshXstocks(), refreshHookit(), refreshSentry()])
    },
    start() {
      void refreshEth()
      void refreshXstocks()
      void refreshHookit()
      void refreshSentry()
      const a = setInterval(() => void refreshEth(), 60_000)
      const b = setInterval(() => {
        void refreshXstocks()
        void refreshHookit()
        void refreshSentry()
      }, 5 * 60_000)
      return () => {
        clearInterval(a)
        clearInterval(b)
      }
    },
  }
}
