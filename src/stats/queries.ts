import type postgres from "postgres"
import type { Sql } from "../db"
import type { LaunchpadKey } from "../launchpads"
import { NATIVE } from "../prices"
import { QUOTE_ASSETS } from "../quotes"

/**
 * Reads for /stats: `indexer.events`, `indexer.v4_pools`, `indexer.v4_pool_hours_all` and `indexer.nft_days`
 * (the production grants). Every query runs in its own transaction with a statement timeout.
 */

export const STATEMENT_TIMEOUT_MS = 20_000
/** On Ink a block's Unix time is its number plus this, so a time range is a block range that an index serves. */
export const BLOCK_EPOCH = 1_733_498_411

const HKT = "0xcf010ba185fd6ee6027b141e2c32614d673f8258"
/**
 * Currencies that are never ranked as tokens: ETH, WETH, stablecoins, wrapped BTC and stocks. HKT is a quote of
 * other pools and a token of its own.
 */
export const BIG_ASSETS = [NATIVE, ...Object.keys(QUOTE_ASSETS).filter((a) => a !== HKT)]

/** A time range in `count` buckets of `step` seconds. `to` is exclusive. */
export type Range = {
  from: number
  to: number
  step: number
  count: number
  /** A 24h window, whose chart is labelled with times rather than days. */
  hourly?: boolean
}

type Tx = postgres.TransactionSql
export type Run = <T>(fn: (tx: Tx) => PromiseLike<T>) => Promise<T>

/** Connections the pool keeps for alerts: all charts together run at most this many queries at once. */
const MAX_QUERIES = 3
let free = MAX_QUERIES
const waiting: (() => void)[] = []

export const runner =
  (sql: Sql, timeoutMs = STATEMENT_TIMEOUT_MS): Run =>
  async <T>(fn: (tx: Tx) => PromiseLike<T>) => {
    if (free > 0) free--
    else await new Promise<void>((next) => waiting.push(next))
    try {
      return (await sql.begin(async (tx) => {
        await tx.unsafe(`set local statement_timeout = ${Math.round(timeoutMs)}`)
        return await fn(tx)
      })) as T
    } finally {
      const next = waiting.shift()
      if (next) next()
      else free++
    }
  }

/** Which launchpad events a query reads. */
export type Scope = { token?: string; launchpad?: LaunchpadKey; curveOnly?: boolean }

const blockFrom = (r: Range) => r.from - BLOCK_EPOCH - 3600

/** Confirmed curve trades and pool swaps of `scope` in the range. */
const fills = (tx: Tx, r: Range, s: Scope) => tx`
  from indexer.events
  where ${
    s.token
      ? tx`entity = ${s.token} and type in ('launchpad.trade', 'launchpad.swap')`
      : s.curveOnly
        ? tx`type = 'launchpad.trade'`
        : tx`type in ('launchpad.trade', 'launchpad.swap')`
  }
    and confirmed and block >= ${blockFrom(r)}
    and (payload->>'blockTimestamp')::bigint >= ${r.from}
    and (payload->>'blockTimestamp')::bigint < ${r.to}
    ${s.launchpad ? tx`and coalesce(payload->>'launchpad', 'inkypump') = ${s.launchpad}` : tx``}`

const bucket = (tx: Tx, r: Range) =>
  tx`(((payload->>'blockTimestamp')::bigint - ${r.from}) / ${r.step})::int`

/**
 * A token's first stored trade, and when it can have first traded at all: for one with no launch,
 * the creation of its earliest pool, as its stored hours can begin long after that.
 */
export async function firstTrade(run: Run, token: string, launched: boolean) {
  type Row = { born: number | null; first: number | null }
  const rows = await run((tx) =>
    launched
      ? tx<Row[]>`
          select min((payload->>'blockTimestamp')::bigint)::int as born,
            min((payload->>'blockTimestamp')::bigint)::int as first
          from indexer.events
          where entity = ${token} and type in ('launchpad.trade', 'launchpad.swap') and confirmed`
      : tx<Row[]>`
          select (min(s.block) + ${BLOCK_EPOCH})::int as born,
            extract(epoch from min(h.hour))::int as first
          from (${sides(tx)}) s
          left join indexer.v4_pool_hours_all h on h.manager = s.manager and h.pool_id = s.pool_id
          where s.token = ${token}`,
  )
  return rows[0]!
}

export async function firstSale(run: Run, contract: string) {
  const rows = await run(
    (tx) => tx<{ ts: number | null }[]>`
      select min((payload->>'blockTimestamp')::bigint)::int as ts from indexer.events
      where entity = ${contract} and type = 'nft.sale' and confirmed`,
  )
  return rows[0]!.ts
}

/** The first day with mints. Null when an earlier day has no count, as it may have had some. */
export async function firstMint(run: Run, contract: string) {
  const rows = await run(
    (tx) => tx<{ ts: number | null }[]>`
      select case
          when min(day) filter (where mints is null) < min(day) filter (where mints > 0) then null
          else extract(epoch from (min(day) filter (where mints > 0))::timestamp at time zone 'utc')::int
        end as ts
      from indexer.nft_days where contract = ${contract}`,
  )
  return rows[0]!.ts
}

export type FlowRow = {
  token: string
  b: number
  quote: string
  side: "buy" | "sell"
  n: number
  amount: string
}

export const flows = (run: Run, r: Range, s: Scope) =>
  run(
    (tx) => tx<FlowRow[]>`
      select entity as token, ${bucket(tx, r)} as b, payload->>'quoteAsset' as quote,
        payload->>'side' as side, count(*)::int as n, sum((payload->>'quoteAmount')::numeric)::text as amount
      ${fills(tx, r, s)}
      group by 1, 2, 3, 4`,
  )

/** The bucket, wallet and side of each fill: counting from these alone avoids sorting whole events. */
const wallets = (tx: Tx, r: Range, s: Scope) => tx`
  with f as materialized (
    select ${bucket(tx, r)} as b, payload->>'trader' as trader, payload->>'side' as side
    ${fills(tx, r, s)}
  )`

/** Unique wallets over the whole range, in all and by side. */
export async function traderTotals(run: Run, r: Range, s: Scope) {
  const rows = await run(
    (tx) => tx<{ all: number; buyers: number; sellers: number }[]>`
      ${wallets(tx, r, s)}
      select count(distinct trader)::int as all,
        count(distinct trader) filter (where side = 'buy')::int as buyers,
        count(distinct trader) filter (where side = 'sell')::int as sellers
      from f`,
  )
  return rows[0]!
}

/** Unique wallets per bucket, and the totals of `traderTotals`. */
export async function traders(run: Run, r: Range, s: Scope) {
  const [buckets, total] = await Promise.all([
    run(
      (tx) => tx<{ b: number; n: number }[]>`
        ${wallets(tx, r, s)}
        select b, count(distinct trader)::int as n from f group by 1`,
    ),
    traderTotals(run, r, s),
  ])
  return { buckets, ...total }
}

export type BigRow = { side: "buy" | "sell"; quote: string; amount: string; ts: number }

/** The 8 largest trades of each side and quote currency. */
export const biggest = (run: Run, r: Range, s: Scope) =>
  run(
    (tx) => tx<BigRow[]>`
      select side, quote, amount::text, ts from (
        select *, row_number() over (partition by side, quote order by amount desc) as rank from (
          select payload->>'side' as side, payload->>'quoteAsset' as quote,
            (payload->>'quoteAmount')::numeric as amount, (payload->>'blockTimestamp')::int as ts
          ${fills(tx, r, s)}
        ) f
      ) ranked
      where rank <= 8`,
  )

export type LastRow = {
  b: number
  ts: number
  pool: string | null
  quote: string
  price: string
  mcap: string
  quoteLiquidity: string | null
  tokenLiquidity: string | null
  supply: string | null
}

/** The newest trade of each pool (or the curve) in each bucket. */
export const lastFills = (run: Run, r: Range, token: string) =>
  run(
    (tx) => tx<LastRow[]>`
      select distinct on (1, 3) ${bucket(tx, r)} as b, (payload->>'blockTimestamp')::int as ts,
        payload->>'poolId' as pool, payload->>'quoteAsset' as quote, payload->>'price' as price,
        payload->>'marketCap' as mcap, payload->>'quoteLiquidity' as "quoteLiquidity",
        payload->>'tokenLiquidity' as "tokenLiquidity", payload->>'supply' as supply
      ${fills(tx, r, { token })}
      order by 1, 3, id desc`,
  )

/** Each token's market cap at its newest trade in the range. */
export const latestCaps = (run: Run, r: Range) =>
  run(
    (tx) => tx<{ token: string; quote: string; mcap: string }[]>`
      select distinct on (entity) entity as token, payload->>'quoteAsset' as quote,
        payload->>'marketCap' as mcap
      ${fills(tx, r, {})}
      order by entity, id desc`,
  )

/** Launches or bonds per bucket. */
export const launchEvents = (
  run: Run,
  r: Range,
  type: "launchpad.launch" | "launchpad.bond",
  launchpad?: LaunchpadKey,
) =>
  run(
    (tx) => tx<{ b: number; n: number }[]>`
      select ${bucket(tx, r)} as b, count(*)::int as n from indexer.events
      where type = ${type} and confirmed and block >= ${blockFrom(r)}
        and (payload->>'blockTimestamp')::bigint >= ${r.from}
        and (payload->>'blockTimestamp')::bigint < ${r.to}
        ${launchpad ? tx`and coalesce(payload->>'launchpad', 'inkypump') = ${launchpad}` : tx``}
      group by 1`,
  )

/** Whether any token of a launchpad has bonded: launchpads whose tokens start in a pool have none. */
export const hasBonds = async (run: Run, launchpad: LaunchpadKey) => {
  const rows = await run(
    (tx) => tx`
      select 1 from indexer.events
      where type = 'launchpad.bond' and coalesce(payload->>'launchpad', 'inkypump') = ${launchpad}
      limit 1`,
  )
  return rows.length > 0
}

/** Each pool with the currency counted as the token and the one it is priced in. */
const sides = (tx: Tx) => tx`
  select manager, pool_id, block, currency0, token, case when token = currency0 then currency1 else currency0 end as quote
  from (
    select manager, pool_id, block, currency0, currency1,
      case
        when currency0 = any(${BIG_ASSETS}) and currency1 = any(${BIG_ASSETS}) then null
        when currency0 = any(${BIG_ASSETS}) then currency1
        when currency1 = any(${BIG_ASSETS}) then currency0
        when currency0 = ${HKT} then currency1
        when currency1 = ${HKT} then currency0
      end as token
    from indexer.v4_pools
  ) p where token is not null`

const hours = (tx: Tx, r: Range, token?: string) => tx`
  from (${sides(tx)}) s
  join indexer.v4_pool_hours_all h on h.manager = s.manager and h.pool_id = s.pool_id
  where h.hour >= to_timestamp(${r.from}) and h.hour < to_timestamp(${r.to})
    ${token ? tx`and s.token = ${token}` : tx``}`

const hourBucket = (tx: Tx, r: Range) =>
  tx`((extract(epoch from h.hour)::bigint - ${r.from}) / ${r.step})::int`

export type PoolFlowRow = {
  token: string
  b: number
  quote: string
  buys: number
  sells: number
  bought: string
  sold: string
}

/** Swaps and quote amounts per token, bucket and quote currency. A buy pays the quote for the token. */
export const poolFlows = (run: Run, r: Range, token?: string) =>
  run(
    (tx) => tx<PoolFlowRow[]>`
      select s.token, ${hourBucket(tx, r)} as b, s.quote,
        sum(case when s.quote = s.currency0 then h.zero_for_one_swaps else h.one_for_zero_swaps end)::int as buys,
        sum(case when s.quote = s.currency0 then h.one_for_zero_swaps else h.zero_for_one_swaps end)::int as sells,
        sum(case when s.quote = s.currency0 then h.zero_for_one_in else h.one_for_zero_in end)::text as bought,
        sum(case when s.quote = s.currency0 then h.one_for_zero_out else h.zero_for_one_out end)::text as sold
      ${hours(tx, r, token)}
      group by 1, 2, 3`,
  )

export type PoolPriceRow = {
  token: string
  quote: string
  pool: string
  /** True when sqrtPriceX96² / 2^192 is quote per token; else it is token per quote. */
  straight: boolean
  b: number
  open: string
  close: string
  volume: string
}

const straight = (tx: Tx) => tx`(s.token = s.currency0)`

/** Each pool's first and last price in each bucket, for one token. */
export const poolPrices = (run: Run, r: Range, token: string) =>
  run(
    (tx) => tx<PoolPriceRow[]>`
      select s.token, s.quote, s.pool_id as pool, ${straight(tx)} as straight, ${hourBucket(tx, r)} as b,
        ((array_agg(h.open order by h.hour))[1])::text as open,
        ((array_agg(h.close order by h.hour desc))[1])::text as close,
        sum(case when s.quote = s.currency0 then h.zero_for_one_in + h.one_for_zero_out
          else h.one_for_zero_in + h.zero_for_one_out end)::text as volume
      ${hours(tx, r, token)}
      group by 1, 2, 3, 4, 5`,
  )

/** Tokens that traded in at least `min` different hours of the range, over all their pools. */
export const activeTokens = (run: Run, r: Range, min: number) =>
  run(
    (tx) => tx<{ token: string }[]>`
      select s.token ${hours(tx, r)}
      group by 1 having count(distinct h.hour) >= ${min}`,
  )

/** Every pool's first and last price over the whole range, and the hours they are from. */
export const poolMoves = (run: Run, r: Range) =>
  run(
    (tx) => tx<(Omit<PoolPriceRow, "b"> & { opened: number; closed: number })[]>`
      select s.token, s.quote, s.pool_id as pool, ${straight(tx)} as straight,
        extract(epoch from min(h.hour))::int as opened, extract(epoch from max(h.hour))::int as closed,
        ((array_agg(h.open order by h.hour))[1])::text as open,
        ((array_agg(h.close order by h.hour desc))[1])::text as close,
        sum(case when s.quote = s.currency0 then h.zero_for_one_in + h.one_for_zero_out
          else h.one_for_zero_in + h.zero_for_one_out end)::text as volume
      ${hours(tx, r)}
      group by 1, 2, 3, 4`,
  )

/** Hourly closes of the pools that price `quotes` in ETH or a stablecoin. */
export const quoteCloses = (run: Run, r: Range, quotes: string[], bases: string[]) =>
  run(
    (tx) => tx<
      {
        quote: string
        base: string
        pool: string
        straight: boolean
        ts: number
        close: string
        swaps: number
      }[]
    >`
      select q.quote, q.base, p.pool_id as pool, (q.quote = p.currency0) as straight,
        extract(epoch from h.hour)::int as ts, h.close::text,
        (h.zero_for_one_swaps + h.one_for_zero_swaps) as swaps
      from indexer.v4_pools p
      join lateral (values (p.currency0, p.currency1), (p.currency1, p.currency0)) q (quote, base)
        on q.quote = any(${quotes}) and q.base = any(${bases})
      join indexer.v4_pool_hours_all h on h.manager = p.manager and h.pool_id = p.pool_id
      where h.hour >= to_timestamp(${r.from - 7 * 86_400}) and h.hour < to_timestamp(${r.to})
      order by h.hour`,
  )

export type SaleRow = { contract: string; b: number; n: number; wei: string }

const sales = (tx: Tx, r: Range, contract?: string) => tx`
  from indexer.events
  where ${contract ? tx`entity = ${contract} and` : tx``} type = 'nft.sale' and confirmed
    and block >= ${blockFrom(r)}
    and (payload->>'blockTimestamp')::bigint >= ${r.from}
    and (payload->>'blockTimestamp')::bigint < ${r.to}`

export const saleTotals = (run: Run, r: Range, contract?: string) =>
  run(
    (tx) => tx<SaleRow[]>`
      select entity as contract, ${bucket(tx, r)} as b, count(*)::int as n,
        sum((payload->>'priceWei')::numeric)::text as wei
      ${sales(tx, r, contract)}
      group by 1, 2`,
  )

/** Unique buyers and sellers per bucket, and over the range. */
export async function saleWallets(run: Run, r: Range, contract?: string) {
  const [buckets, total] = await Promise.all([
    run(
      (tx) => tx<{ b: number; buyers: number; sellers: number }[]>`
        select ${bucket(tx, r)} as b, count(distinct payload->>'buyer')::int as buyers,
          count(distinct payload->>'seller')::int as sellers
        ${sales(tx, r, contract)} group by 1`,
    ),
    run(
      (tx) => tx<{ buyers: number; sellers: number }[]>`
        select count(distinct payload->>'buyer')::int as buyers,
          count(distinct payload->>'seller')::int as sellers
        ${sales(tx, r, contract)}`,
    ),
  ])
  return { buckets, ...total[0]! }
}

export type Sale = { ts: number; wei: string; tokenId: string }

/** Every sale of one collection, oldest first. */
export const salesOf = (run: Run, r: Range, contract: string) =>
  run(
    (tx) => tx<Sale[]>`
      select (payload->>'blockTimestamp')::int as ts, payload->>'priceWei' as wei,
        payload->>'tokenId' as "tokenId"
      ${sales(tx, r, contract)}
      order by 1`,
  )

export type DayRow = { ts: number; owners: number | null; mints: string | null }

export const nftDays = (run: Run, r: Range, contract: string) =>
  run(
    (tx) => tx<DayRow[]>`
      select extract(epoch from day::timestamp at time zone 'utc')::int as ts, owners, mints::text
      from indexer.nft_days
      where contract = ${contract} and day >= (to_timestamp(${r.from}) at time zone 'utc')::date
      order by day`,
  )

export const mintTotals = (run: Run, r: Range) =>
  run(
    (tx) => tx<{ contract: string; ts: number; mints: string }[]>`
      select contract, extract(epoch from day::timestamp at time zone 'utc')::int as ts, mints::text
      from indexer.nft_days
      where mints > 0 and day >= (to_timestamp(${r.from}) at time zone 'utc')::date`,
  )
