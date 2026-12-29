import type { Sql } from "../db"
import type { Logger } from "../log"

/** What the NFT card reads from OpenSea about one item. */
export type ItemData = {
  /** OpenSea's rarity rank; null when the collection has none. */
  rank: number | null
  traits: { type: string; value: string }[]
  imageUrl: string | null
  /** Wei. Null when there is none. */
  bestOffer: bigint | null
  listed: bigint | null
  /** The offer or listing read failed: the card says some details are unavailable. */
  partial: boolean
}

export type TrendingTimeframe = "one_hour" | "one_day" | "seven_days"
/** A trending collection, with the details OpenSea's trending response carries (it has no prices). */
export type TrendingRow = {
  slug: string
  name: string
  contract: string
  imageUrl: string | null
  verified: boolean
  links: { twitter: string | null; website: string | null; discord: string | null }
}

/** What OpenSea says about a collection MAKO has no events for, for its card. */
export type LiveCollection = {
  slug: string
  name: string | null
  imageUrl: string | null
  verified: boolean
  links: { twitter: string | null; website: string | null; discord: string | null }
  totalSupply: number | null
  /** Wei; null when the stats read failed or has no value. */
  floorWei: bigint | null
  owners: number | null
  volume24hWei: bigint | null
  sales24h: number | null
}

/** OpenSea's floor history ranges. It has none for 90 days: that reads the year and trims it. */
const FLOOR_TIMEFRAMES = {
  "24h": "one_day",
  "7d": "seven_days",
  "30d": "thirty_days",
  "90d": "one_year",
} as const
export type FloorRange = keyof typeof FLOOR_TIMEFRAMES
export type Holder = { address: string; quantity: number }

export type ItemReader = {
  /** A collection's floor in ETH over time, as `[unix seconds, ETH]`, oldest first. */
  floorHistory(slug: string, range: FloorRange): Promise<[number, number][] | "unavailable">
  /** A collection's biggest holders, most items first. */
  holders(slug: string): Promise<Holder[] | "unavailable">
  /** `calcAt` is the collection's rarity `calculated_at`; a different value drops the cached rank. */
  get(
    contract: string,
    tokenId: string,
    calcAt: string | null,
    /** Who asked. Lookups that reach OpenSea are limited per user; omit for none. */
    user?: number | string,
  ): Promise<ItemData | "unavailable">
  trending(timeframe: TrendingTimeframe): Promise<TrendingRow[] | "unavailable">
  /**
   * A collection and its stats, by contract. A trending collection is built from its trending entry and
   * one stats read; any other needs its collection read too. "unavailable" when that read fails.
   */
  collection(contract: string): Promise<LiveCollection | "unavailable">
  /** Reads the stats of these trending collections into the cache, one at a time. Never rejects. */
  prefetch(contracts: string[]): Promise<void>
}

const BASE = "https://api.opensea.io/api/v2"
/** Longest wait for the request spacing between two takes; a longer wait is an empty budget. */
const SPACING_WAIT_MS = 500
/** Lookups a user can start in a minute that reach OpenSea; cached answers cost nothing. */
export const USER_LOOKUPS_PER_MIN = 5
/** How long a 404 or failed item lookup is remembered. */
const FAILED_TTL_MS = 10 * 60_000
const TIMEOUT_MS = 8_000
const RANK_TTL_MS = 7 * 24 * 3600_000
const OFFER_TTL_MS = 5 * 60_000
const TRENDING_TTL_MS = 10 * 60_000
const REJECTED_LOG_EVERY_MS = 3600_000
const DEFAULT_BLOCK_MS = 60_000

type Got<T> = { ok: true; value: T } | { ok: false; reason: "budget" | "not_found" | "error" }

/**
 * Reads OpenSea for the NFT card and the Trending list. Every request takes one token from the indexer's
 * shared budget (class 0, the bot). It waits only for the short request spacing and otherwise answers at once
 * when no token is free, so an update is never held up. Each user can start a few lookups a minute. A 429
 * blocks every process sharing the key. The key is only ever sent in the x-api-key header and never logged.
 */
export function createItemReader(deps: {
  key: string
  sql: Sql
  fetch?: typeof fetch
  log: Logger
  now?: () => number
}): ItemReader {
  const { key, sql, log } = deps
  const doFetch = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
  let rejectedAt: number | undefined
  const scrub = (v: unknown) => {
    const s = v instanceof Error ? v.message : String(v)
    return (key ? s.split(key).join("***") : s).slice(0, 200)
  }

  /**
   * Takes a budget token. Waits only out the request spacing (a few hundred ms); an empty budget refills
   * in seconds, so a longer wait means false at once.
   */
  async function take(): Promise<boolean> {
    for (let tries = 1; ; tries++) {
      const [row] = await sql<{ wait: number }[]>`select indexer.opensea_take(0) as wait`
      const wait = row?.wait ?? 0
      if (wait === 0) return true
      if (wait > SPACING_WAIT_MS || tries === 3) return false
      await sleep(wait)
    }
  }

  /** One token bucket per user, refilled continuously. */
  const buckets = new Map<string, { tokens: number; at: number }>()
  function allow(user: number | string | undefined): boolean {
    if (user === undefined) return true
    const t = now()
    const key = String(user)
    const b = buckets.get(key) ?? { tokens: USER_LOOKUPS_PER_MIN, at: t }
    b.tokens = Math.min(
      USER_LOOKUPS_PER_MIN,
      b.tokens + ((t - b.at) * USER_LOOKUPS_PER_MIN) / 60_000,
    )
    b.at = t
    if (b.tokens < 1) {
      buckets.set(key, b)
      return false
    }
    b.tokens -= 1
    buckets.set(key, b)
    if (buckets.size > 10_000) {
      for (const [k, v] of buckets) if (t - v.at > 60_000) buckets.delete(k)
    }
    return true
  }
  /** Items whose lookup failed, until FAILED_TTL_MS passes. */
  // Cleared whole past 10,000 items rather than evicted one by one.
  const failed = new Map<string, number>()

  async function get<T>(path: string, parse: (j: unknown) => T): Promise<Got<T>> {
    const where = path.split("?")[0] ?? path
    try {
      if (!(await take())) return { ok: false, reason: "budget" }
      const res = await doFetch(`${BASE}${path}`, {
        headers: { accept: "application/json", "x-api-key": key },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (res.ok) return { ok: true, value: parse(await res.json()) }
      await res.body?.cancel().catch(() => {})
      if (res.status === 404) return { ok: false, reason: "not_found" }
      if (res.status === 401 || res.status === 403) {
        const t = now()
        if (rejectedAt === undefined || t - rejectedAt >= REJECTED_LOG_EVERY_MS) {
          rejectedAt = t
          log("error", "opensea key rejected", { status: res.status })
        }
      } else if (res.status === 429) {
        const secs = Number(res.headers.get("retry-after")?.trim())
        const ms =
          Number.isFinite(secs) && secs >= 0
            ? Math.min(Math.max(secs * 1000, 1000), 3600_000)
            : DEFAULT_BLOCK_MS
        await sql`select indexer.opensea_block(${Math.round(ms)})`.catch((e) =>
          log("warn", "opensea block not recorded", { error: scrub(e) }),
        )
        log("warn", "opensea rate limited", { path: where, blockedMs: ms })
      } else {
        log("warn", "opensea request failed", { path: where, status: res.status })
      }
      return { ok: false, reason: "error" }
    } catch (err) {
      log("warn", "opensea request failed", { path: where, error: scrub(err) })
      return { ok: false, reason: "error" }
    }
  }

  type Base = {
    at: number
    calcAt: string | null
    rank: number | null
    traits: ItemData["traits"]
    imageUrl: string | null
    slug: string | null
  }
  type Prices = { at: number; bestOffer: bigint | null; listed: bigint | null; partial: boolean }
  // shortcut: in memory and per process, never evicted; one entry per item looked up. Add a size cap if
  // lookups grow past a few thousand items a day.
  const bases = new Map<string, Base>()
  const prices = new Map<string, Prices>()
  const trends = new Map<string, { at: number; rows: TrendingRow[] }>()
  const collections = new Map<string, { at: number; value: LiveCollection }>()
  type Stats = Pick<LiveCollection, "floorWei" | "owners" | "volume24hWei" | "sales24h">
  const NO_STATS: Stats = { floorWei: null, owners: null, volume24hWei: null, sales24h: null }
  /** By slug: stats read in the last 5 minutes, and reads under way (so a tap joins a prefetch). */
  const stats = new Map<string, { at: number; value: Stats }>()
  const statsReads = new Map<string, Promise<Stats | null>>()

  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null)
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null)
  /** An ETH amount, as OpenSea's stats give it (a float), to wei. Read from its decimal text, so 0.562 stays exact. */
  const ethWei = (v: unknown): bigint | null => {
    if (typeof v !== "number" && typeof v !== "string") return null
    const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(v).trim())
    if (!m) return null
    const [, whole = "", frac = "", exp = "0"] = m
    const shift = Number(exp) - frac.length + 18
    const digits = whole + frac
    if (shift >= 0) return BigInt(digits) * 10n ** BigInt(shift)
    const keep = digits.length + shift
    return keep <= 0 ? 0n : BigInt(digits.slice(0, keep))
  }
  const parseItem = (j: unknown): Omit<Base, "at" | "calcAt"> => {
    const n = (j as { nft?: Record<string, unknown> }).nft
    if (!n) throw new Error("no nft")
    const rank = (n.rarity as { rank?: unknown } | null | undefined)?.rank
    const traits = Array.isArray(n.traits)
      ? (n.traits as { trait_type?: unknown; value?: unknown }[])
          .filter(
            (t) =>
              str(t.trait_type) !== null &&
              t.value !== null &&
              t.value !== undefined &&
              String(t.value) !== "",
          )
          .map((t) => ({ type: String(t.trait_type), value: String(t.value) }))
      : []
    return {
      rank: typeof rank === "number" && Number.isInteger(rank) && rank > 0 ? rank : null,
      traits,
      imageUrl: str(n.image_url) ?? str(n.display_image_url),
      slug: str(n.collection),
    }
  }
  /** A price in wei from a Price object; only 18-decimal ETH and WETH count. */
  const wei = (p: unknown): bigint | null => {
    const o = p as { currency?: unknown; decimals?: unknown; value?: unknown } | undefined
    if (o?.decimals !== 18 || typeof o.value !== "string" || !/^[0-9]+$/.test(o.value)) return null
    return BigInt(o.value)
  }

  const trendingRow = (contract: string) =>
    [...trends.values()].flatMap((t) => t.rows).find((r) => r.contract === contract)
  const parseStats = (j: unknown): Stats => {
    const o = j as { total?: Record<string, unknown>; intervals?: Record<string, unknown>[] }
    const day = (Array.isArray(o.intervals) ? o.intervals : []).find(
      (i) => i?.interval === "one_day",
    )
    return {
      floorWei: ethWei(o.total?.floor_price),
      owners: num(o.total?.num_owners),
      volume24hWei: ethWei(day?.volume),
      sales24h: num(day?.sales),
    }
  }
  /** A collection's stats from the cache, a read under way, or a new read. Null when OpenSea fails. */
  function statsFor(slug: string): Promise<Stats | null> {
    const hit = stats.get(slug)
    if (hit && now() - hit.at <= OFFER_TTL_MS) return Promise.resolve(hit.value)
    const running = statsReads.get(slug)
    if (running) return running
    const read = get(`/collections/${slug}/stats`, parseStats)
      .then((r) => {
        if (!r.ok) return null
        stats.set(slug, { at: now(), value: r.value })
        return r.value
      })
      .catch(() => null)
      .finally(() => statsReads.delete(slug))
    statsReads.set(slug, read)
    return read
  }

  const parseFloors = (j: unknown): [number, number][] => {
    const rows = (j as { floor_prices?: unknown }).floor_prices
    if (!Array.isArray(rows)) throw new Error("no floor_prices")
    return (rows as { time?: unknown; token_unit?: unknown; chain?: unknown }[])
      .flatMap((r): [number, number][] => {
        const at = num(r.time)
        const eth = num(r.token_unit)
        return at !== null && eth !== null && eth > 0 && r.chain === "ink" ? [[at, eth]] : []
      })
      .sort((a, b) => a[0] - b[0])
  }
  const parseHolders = (j: unknown): Holder[] => {
    const rows = (j as { holders?: unknown }).holders
    if (!Array.isArray(rows)) throw new Error("no holders")
    return (rows as { address?: unknown; quantity?: unknown }[]).flatMap((r) => {
      const address = str(r.address)?.toLowerCase()
      const quantity = num(r.quantity)
      return address && /^0x[0-9a-f]{40}$/.test(address) && quantity !== null
        ? [{ address, quantity }]
        : []
    })
  }

  return {
    async floorHistory(slug, range) {
      const r = await get(
        `/collections/${encodeURIComponent(slug)}/floor_prices?timeframe=${FLOOR_TIMEFRAMES[range]}`,
        parseFloors,
      )
      return r.ok ? r.value : "unavailable"
    },

    async holders(slug) {
      const r = await get(`/collections/${encodeURIComponent(slug)}/holders?limit=8`, parseHolders)
      return r.ok ? r.value : "unavailable"
    },

    async get(contract, tokenId, calcAt, user) {
      const id = `${contract}:${tokenId}`
      const t = now()
      const failedAt = failed.get(id)
      if (failedAt !== undefined) {
        if (t - failedAt < FAILED_TTL_MS) return "unavailable"
        failed.delete(id)
      }
      let base = bases.get(id)
      const needsBase = !base || t - base.at > RANK_TTL_MS || base.calcAt !== calcAt
      const p0 = prices.get(id)
      if ((needsBase || !p0 || t - p0.at > OFFER_TTL_MS) && !allow(user)) return "unavailable"
      if (needsBase) {
        const r = await get(`/chain/ink/contract/${contract}/nfts/${tokenId}`, parseItem)
        if (!r.ok) {
          if (r.reason !== "budget") {
            if (failed.size > 10_000) failed.clear()
            failed.set(id, t)
          }
          return "unavailable"
        }
        base = { ...r.value, at: t, calcAt }
        bases.set(id, base)
      }
      if (!base) return "unavailable"
      let p = prices.get(id)
      if (!p || t - p.at > OFFER_TTL_MS) {
        let partial = false
        let bestOffer: bigint | null = null
        let listed: bigint | null = null
        if (base.slug) {
          const [o, l] = await Promise.all([
            get(`/offers/collection/${base.slug}/nfts/${tokenId}/best`, (j) =>
              wei((j as { price?: unknown }).price),
            ),
            get(`/listings/collection/${base.slug}/nfts/${tokenId}/best`, (j) =>
              wei((j as { price?: { current?: unknown } }).price?.current),
            ),
          ])
          if (o.ok) bestOffer = o.value
          else if (o.reason !== "not_found") partial = true
          if (l.ok) listed = l.value
          else if (l.reason !== "not_found") partial = true
        } else partial = true
        p = { at: t, bestOffer, listed, partial }
        prices.set(id, p)
      }
      return {
        rank: base.rank,
        traits: base.traits,
        imageUrl: base.imageUrl,
        bestOffer: p.bestOffer,
        listed: p.listed,
        partial: p.partial,
      }
    },

    async trending(timeframe) {
      const hit = trends.get(timeframe)
      if (hit && now() - hit.at <= TRENDING_TTL_MS) return hit.rows
      const r = await get(
        `/collections/trending?chains=ink&timeframe=${timeframe}&limit=20`,
        (j) => {
          type Entry = Record<string, unknown>
          const cs = (j as { collections?: Entry[] }).collections
          if (!Array.isArray(cs)) throw new Error("no collections")
          // In OpenSea's order. A collection opens by its Ink contract, so one without it is left out.
          return cs.flatMap((c) => {
            const slug = str(c.collection)
            const ink = (Array.isArray(c.contracts) ? c.contracts : []).find(
              (k: { chain?: unknown }) => k?.chain === "ink",
            ) as { address?: unknown } | undefined
            const contract = str(ink?.address)?.toLowerCase()
            if (!slug || !contract) return []
            return [
              {
                slug,
                name: str(c.name) ?? slug,
                contract,
                imageUrl: str(c.image_url),
                verified: c.safelist_status === "verified",
                links: {
                  twitter: str(c.twitter_username),
                  website: str(c.project_url),
                  discord: str(c.discord_url),
                },
              },
            ]
          })
        },
      )
      if (!r.ok) return "unavailable"
      trends.set(timeframe, { at: now(), rows: r.value })
      return r.value
    },

    async collection(contract) {
      const row = trendingRow(contract)
      if (row) {
        const { contract: _, ...details } = row
        return { ...details, totalSupply: null, ...((await statsFor(row.slug)) ?? NO_STATS) }
      }
      const hit = collections.get(contract)
      if (hit && now() - hit.at <= OFFER_TTL_MS) return hit.value
      const c = await get(`/chain/ink/contract/${contract}`, (j) =>
        str((j as { collection?: unknown }).collection),
      )
      if (!c.ok || !c.value) return "unavailable"
      const slug = c.value
      const col = await get(`/collections/${slug}`, (j) => j as Record<string, unknown>)
      if (!col.ok) return "unavailable"
      const o = col.value
      const value: LiveCollection = {
        slug,
        name: str(o.name),
        imageUrl: str(o.image_url),
        verified: o.safelist_status === "verified",
        links: {
          twitter: str(o.twitter_username),
          website: str(o.project_url),
          discord: str(o.discord_url),
        },
        totalSupply: num(o.total_supply),
        ...((await statsFor(slug)) ?? NO_STATS),
      }
      collections.set(contract, { at: now(), value })
      return value
    },

    async prefetch(contracts) {
      for (const contract of contracts) {
        const row = trendingRow(contract)
        if (row) await statsFor(row.slug)
      }
    },
  }
}
