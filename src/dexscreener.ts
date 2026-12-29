import type { Card } from "./cards/card"
import { clean, safeUrl } from "./format"
import { cappedJson } from "./prices"

const API = "https://api.dexscreener.com"
const MAX_BYTES = 1024 * 1024
/** The bot handles one update at a time, so a lookup a person waits for is short. */
const LOOKUP_TIMEOUT_MS = 3000
const CHECK_TIMEOUT_MS = 5000
const CACHE_MS = 30_000
/** Lookups by address and name, across all users. DexScreener allows 60 requests a minute. */
const LOOKUPS_PER_MINUTE = 20
/** The most addresses one token request returns; further ones are dropped without an error. */
export const BATCH_SIZE = 30

type Trades = { buys: number; sells: number }

/** A token as DexScreener reports it, from one of its pools. A value DexScreener does not give is null. */
export type DexToken = {
  /** Lowercase. */
  address: string
  name: string
  ticker: string
  /** Pool address or v4 pool id. */
  pool: string
  /** USD per whole token. */
  priceUsd: number | null
  /** Market cap in USD, or the fully diluted value when there is no market cap. */
  mcap: number | null
  liquidity: number | null
  volume24h: number | null
  volume1h: number | null
  trades24h: Trades | null
  trades1h: Trades | null
  /** Price change over 5 minutes, in percent. */
  change5m: number | null
  /** Unix seconds. */
  poolCreatedAt: number | null
  imageUrl: string | null
  links: Card["links"]
}

export type DexScreener = {
  /** The token, null when DexScreener has no pool with it as the base token. */
  lookup(address: string): Promise<DexToken | null | "unavailable">
  /** Ink tokens in the name search's pools, each once, with its 24-hour volume summed over them. */
  search(query: string): Promise<DexToken[] | "unavailable">
  /** Up to BATCH_SIZE tokens. Throws when the request fails. */
  tokens(addresses: string[]): Promise<DexToken[]>
  /** The other token of each pool that holds `address`. Throws when the request fails. */
  pairedWith(address: string): Promise<string[]>
}

const ADDRESS = /^0x[0-9a-f]{40}$/
const POOL = /^0x[0-9a-f]{40}([0-9a-f]{24})?$/

type Raw = Record<string, unknown>
const obj = (v: unknown): Raw => (typeof v === "object" && v !== null ? (v as Raw) : {})
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown): string => (typeof v === "string" ? v : "")
const lower = (v: unknown, re: RegExp): string | null => {
  const s = str(v).toLowerCase()
  return re.test(s) ? s : null
}
// Past 1e15 USD a figure is not real, and arithmetic on it would no longer be exact.
const signed = (v: unknown): number | null =>
  typeof v === "number" && Math.abs(v) < 1e15 ? v : null
const amount = (v: unknown): number | null => {
  const n = signed(v)
  return n !== null && n >= 0 ? n : null
}

function trades(v: unknown): Trades | null {
  const buys = amount(obj(v).buys)
  const sells = amount(obj(v).sells)
  return buys === null || sells === null ? null : { buys, sells }
}

function links(info: Raw): Card["links"] {
  const socials = list(info.socials).map(obj)
  const social = (type: string) => safeUrl(str(socials.find((s) => s.type === type)?.url))
  const out: Card["links"] = []
  const x = social("twitter")
  const tg = social("telegram")
  const web = safeUrl(str(obj(list(info.websites)[0]).url))
  if (x) out.push({ label: "X", url: x })
  if (tg) out.push({ label: "Telegram", url: tg })
  if (web) out.push({ label: "Website", url: web })
  return out
}

/** One pool entry, or null when it is not an Ink pool with a valid base token and pool id. */
function parsePool(v: unknown): DexToken | null {
  const p = obj(v)
  const base = obj(p.baseToken)
  const address = lower(base.address, ADDRESS)
  const pool = lower(p.pairAddress, POOL)
  if (p.chainId !== "ink" || !address || !pool) return null
  const ticker = clean(str(base.symbol), 32) || "?"
  const info = obj(p.info)
  const volume = obj(p.volume)
  const txns = obj(p.txns)
  const created = amount(p.pairCreatedAt)
  const image = safeUrl(str(info.imageUrl))
  return {
    address,
    name: clean(str(base.name), 64) || ticker,
    ticker,
    pool,
    priceUsd: amount(Number(p.priceUsd)) || null,
    mcap: amount(p.marketCap) ?? amount(p.fdv),
    liquidity: amount(obj(p.liquidity).usd),
    volume24h: amount(volume.h24),
    volume1h: amount(volume.h1),
    trades24h: trades(txns.h24),
    trades1h: trades(txns.h1),
    change5m: signed(obj(p.priceChange).m5),
    poolCreatedAt: created === null ? null : Math.floor(created / 1000),
    imageUrl: image?.startsWith("https:") ? image : null,
    links: links(info),
  }
}

const parsePools = (v: unknown): DexToken[] =>
  list(v)
    .map(parsePool)
    .filter((t) => t !== null)

export function createDexScreener(
  deps: { fetch?: typeof fetch; now?: () => number } = {},
): DexScreener {
  const { fetch: f = fetch, now = Date.now } = deps
  const cache = new Map<string, { at: number; token: DexToken | null }>()
  let asked: number[] = []

  const get = async (path: string, timeoutMs: number): Promise<unknown> => {
    const res = await f(`${API}${path}`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    })
    if (!res.ok) throw new Error(`DexScreener HTTP ${res.status}`)
    return cappedJson(res, MAX_BYTES)
  }
  const array = async (path: string, timeoutMs: number): Promise<unknown[]> => {
    const body = await get(path, timeoutMs)
    if (!Array.isArray(body)) throw new Error("DexScreener response is not a list")
    return body
  }

  /** Runs one lookup a person asked for, within the shared limit. */
  async function limited<T>(run: () => Promise<T>): Promise<T | "unavailable"> {
    asked = asked.filter((t) => now() - t < 60_000)
    if (asked.length >= LOOKUPS_PER_MINUTE) return "unavailable"
    asked.push(now())
    try {
      return await run()
    } catch {
      return "unavailable"
    }
  }

  return {
    async lookup(address) {
      const hit = cache.get(address)
      if (hit && now() - hit.at < CACHE_MS) return hit.token
      return limited(async () => {
        const body = await array(`/tokens/v1/ink/${address}`, LOOKUP_TIMEOUT_MS)
        const token = parsePools(body).find((t) => t.address === address) ?? null
        // Entries are only added within the request limit, so dropping the expired ones keeps the map small.
        for (const [k, v] of cache) if (now() - v.at >= CACHE_MS) cache.delete(k)
        cache.set(address, { at: now(), token })
        return token
      })
    },
    search(query) {
      return limited(async () => {
        const body = await get(
          `/latest/dex/search?q=${encodeURIComponent(query)}`,
          LOOKUP_TIMEOUT_MS,
        )
        const pools = obj(body).pairs
        if (!Array.isArray(pools)) throw new Error("DexScreener response has no pools")
        const byToken = new Map<string, DexToken[]>()
        for (const p of parsePools(pools))
          byToken.set(p.address, [...(byToken.get(p.address) ?? []), p])
        return [...byToken.values()].map((ps) => ({
          ...ps.reduce((a, b) => ((b.liquidity ?? -1) > (a.liquidity ?? -1) ? b : a)),
          volume24h: ps.reduce((sum, p) => sum + (p.volume24h ?? 0), 0),
        }))
      })
    },
    async tokens(addresses) {
      if (addresses.length > BATCH_SIZE) throw new Error(`more than ${BATCH_SIZE} addresses`)
      return parsePools(await array(`/tokens/v1/ink/${addresses.join(",")}`, CHECK_TIMEOUT_MS))
    },
    async pairedWith(address) {
      const pools = await array(`/token-pairs/v1/ink/${address}`, CHECK_TIMEOUT_MS)
      const out = new Set<string>()
      for (const p of pools.map(obj)) {
        for (const side of [p.baseToken, p.quoteToken]) {
          const a = lower(obj(side).address, ADDRESS)
          if (a && a !== address) out.add(a)
        }
      }
      return [...out]
    },
  }
}
