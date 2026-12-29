import type { Sql } from "./db"
import type { DexScreener } from "./dexscreener"
import { type TokenHit, tokensNamed } from "./history"
import { type CheckToken, dangerousAmong } from "./token-check"
import { verifiedAddresses } from "./verified"

export type { TokenHit }

/**
 * Tokens matching a ticker (with or without `$`) or a name exactly, ignoring case: bonded first, then by the most
 * recent trade or swap, at most 8. The `first` addresses come before all others.
 */
export function findTokens(sql: Sql, query: string, first: string[] = []): Promise<TokenHit[]> {
  const q = query.trim()
  const bare = q.replace(/^\$/, "")
  if (bare === "") return Promise.resolve([])
  return tokensNamed(sql, bare, [...new Set([q, bare])], first)
}

/** A DexScreener token with less liquidity than this is not listed by name, and sends no alerts. */
export const MIN_LIQUIDITY_USD = 1000
const LIST_SIZE = 8
/** Longer than a token's name, so there is nothing to ask DexScreener about. */
const QUERY_MAX = 64

export type Match = {
  token: string
  ticker: string | null
  name: string | null
  /** DexScreener's 24-hour volume in USD, or null when it has none. */
  volume: number | null
  /** HyperBloom's token check marks it as dangerous. Verified tokens are not checked. */
  dangerous?: boolean
}

/**
 * Supported and DexScreener tokens whose whole ticker or name is the query, ignoring case, at most 8: verified
 * tokens first, then by highest 24-hour volume, then supported tokens without a volume. Of those 8, the ones the
 * token check marks as dangerous go last.
 */
export async function searchTokens(
  sql: Sql,
  dex: DexScreener | undefined,
  query: string,
  check?: CheckToken,
): Promise<{ hits: Match[]; unavailable: boolean }> {
  const bare = query.trim().replace(/^\$/, "")
  const ask = dex !== undefined && bare !== "" && bare.length <= QUERY_MAX
  const verified = await verifiedAddresses(sql, "token")
  const [supported, found] = await Promise.all([
    findTokens(sql, query, verified),
    ask ? dex.search(bare) : [],
  ])
  const listed = found === "unavailable" ? [] : found
  const volumes = new Map(listed.map((t) => [t.address, t.volume24h]))
  const lower = bare.toLowerCase()
  const known = new Set(supported.map((t) => t.token))
  const hits: Match[] = [
    ...supported.map((t) => ({ ...t, volume: volumes.get(t.token) ?? null })),
    ...listed
      .filter(
        (t) =>
          !known.has(t.address) &&
          (t.ticker.toLowerCase() === lower || t.name.toLowerCase() === lower) &&
          (t.liquidity ?? 0) >= MIN_LIQUIDITY_USD,
      )
      .map((t) => ({ token: t.address, ticker: t.ticker, name: t.name, volume: t.volume24h })),
  ]
  // The sort is stable, so tokens without a volume keep the order the database gave them.
  const top = new Set(verified)
  hits.sort(
    (a, b) =>
      Number(top.has(b.token)) - Number(top.has(a.token)) || (b.volume ?? -1) - (a.volume ?? -1),
  )
  // Only the listed tokens are checked, which bounds the requests one search can make.
  const listedHits = hits.slice(0, LIST_SIZE)
  const dangerous = await dangerousAmong(
    check,
    listedHits.map((t) => t.token).filter((t) => !top.has(t)),
  )
  const marked = listedHits.map((t) => ({ ...t, dangerous: dangerous.has(t.token) }))
  marked.sort((a, b) => Number(a.dangerous) - Number(b.dangerous))
  return { hits: marked, unavailable: found === "unavailable" }
}
