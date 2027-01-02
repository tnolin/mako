import type {
  BondEvent,
  IndexerEvent,
  LaunchDetailsEvent,
  LaunchEvent,
  StoredEvent,
  SwapEvent,
  TradeEvent,
} from "@ink-indexer/events"
import type { Sql } from "./db"
import type { LaunchMark } from "./delivery/flood"
import { current } from "./events"
import { SENTRY } from "./launchpads"
import {
  COPIED_NAME_MIN,
  DAILY_LAUNCH_LIMIT,
  SERIAL_LAUNCHER_MIN_LAUNCHES,
} from "./rules/new-token"

/** An indexer event and its table id (a decimal string). */
export type Row<T> = { id: string; p: T }

/** Stored rows in their current shapes. `T` is the shape the query's `type` filter selects. */
const upgrade = <T extends IndexerEvent>(rows: Row<StoredEvent>[]): Row<T>[] =>
  rows.map((r) => ({ id: r.id, p: current(r.p) as T }))

// The bot's reads of the indexer live here, except those of /stats (stats/queries.ts).
// Selecting `id::text` makes a bare `order by id` sort the text, so these orders use `events.id`.

/** An event as the poller reads it, with the time the indexer wrote it (unix seconds). */
export type Written<T> = Row<T> & { writtenTs: number }

/** Confirmed events after `cursor`, up to and including `maxId` when given (replay tooling only). */
export async function eventsAfter(
  sql: Sql,
  cursor: string,
  limit = 500,
  maxId?: string,
): Promise<Written<IndexerEvent>[]> {
  const rows = await sql<Written<StoredEvent>[]>`
    select id::text, payload as p, extract(epoch from created_at)::int as "writtenTs"
    from indexer.events
    where confirmed and id > ${cursor} ${maxId === undefined ? sql`` : sql`and id <= ${maxId}`}
    order by events.id limit ${limit}`
  return rows.map((r) => ({ id: r.id, p: current(r.p), writtenTs: r.writtenTs }))
}

/** The newest confirmed event id. Unconfirmed rows are skipped, so they are read once they confirm. */
export async function maxEventId(sql: Sql): Promise<string> {
  const [r] = await sql<
    { id: string }[]
  >`select coalesce(max(id), 0)::text as id from indexer.events where confirmed`
  return r!.id
}

/** A token's launch, with the logo and links its launchpad listed after it. */
export async function launchOf(sql: Sql, token: string): Promise<Row<LaunchEvent> | null> {
  const [r] = await sql<(Row<StoredEvent> & { d: LaunchDetailsEvent | null })[]>`
    select l.id::text, l.payload as p, d.payload as d
    from indexer.events l
    left join indexer.events d
      on d.entity = l.entity and d.type = 'launchpad.details' and d.confirmed
    where l.entity = ${token} and l.type = 'launchpad.launch' order by l.id limit 1`
  if (!r) return null
  const p = current(r.p) as LaunchEvent
  return {
    id: r.id,
    p: r.d ? { ...p, links: r.d.links, imageUrl: r.d.imageUrl ?? p.imageUrl } : p,
  }
}

/** The links each of `tokens` got in a details event, for those that have one. */
export async function detailLinks(
  sql: Sql,
  tokens: string[],
): Promise<Map<string, LaunchEvent["links"]>> {
  if (tokens.length === 0) return new Map()
  const rows = await sql<{ entity: string; links: LaunchEvent["links"] }[]>`
    select entity, payload->'links' as links from indexer.events
    where entity = any(${tokens}) and type = 'launchpad.details' and confirmed`
  return new Map(rows.map((r) => [r.entity, r.links]))
}

/** The highest market cap, per quote asset, of each token a creator launched before event `beforeId`. */
export function athOfEarlier(
  sql: Sql,
  creator: string,
  beforeId: string,
): Promise<{ quote: string; ath: string }[]> {
  // A version 1 trade carries no ath: its market cap stands in.
  return sql`
    select payload->>'quoteAsset' as quote,
      max(coalesce(payload->>'athMarketCap', payload->>'marketCap')::numeric)::text as ath
    from indexer.events
    where type in ('launchpad.trade', 'launchpad.swap') and id < ${beforeId}
      and entity in (select entity from indexer.events
        where type = 'launchpad.launch' and payload->>'creator' = ${creator} and id < ${beforeId})
    group by entity, 1`
}

/**
 * Launches before event `beforeId` whose name is `name`, ignoring case and outer spaces.
 * shortcut: compares every launch's name; add an expression index past ~100K launches.
 */
export async function sameNameCount(
  sql: Sql,
  name: string | null,
  beforeId: string,
): Promise<number> {
  const [r] = await sql<{ n: number }[]>`
    select count(*)::int as n from indexer.events
    where type = 'launchpad.launch' and confirmed and id < ${beforeId}
      and lower(btrim(payload->>'name')) = lower(btrim(${name ?? ""}))
      and btrim(payload->>'name') <> ''`
  return r!.n
}

/**
 * The ids among `ids` of Sentry launches that send no NEW TOKEN as duplicates: a name COPIED_NAME_MIN earlier tokens
 * have, the creator's DAILY_LAUNCH_LIMITth or later Sentry launch within 24 hours of block time, or a name or ticker
 * the creator launched before. Names and tickers ignore case and outer spaces, and empty ones match nothing.
 * shortcut: reads every launch's name once per call; add an expression index past ~100K launches.
 */
export async function duplicateLaunches(sql: Sql, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const rows = await sql<{ id: string }[]>`
    with t as materialized (
      select id, payload->>'creator' as creator, (payload->>'blockTimestamp')::bigint as ts,
        lower(btrim(coalesce(payload->>'name', ''))) as name,
        lower(btrim(coalesce(payload->>'ticker', ''))) as ticker
      from indexer.events
      where id = any(${ids}::bigint[]) and type = 'launchpad.launch' and payload->>'launchpad' = ${SENTRY}
    ),
    -- Every launch with one of those names, read once however many launches are checked.
    named as materialized (
      select id, lower(btrim(payload->>'name')) as name from indexer.events
      where type = 'launchpad.launch' and confirmed and id < (select max(id) from t)
        -- An array, not a join: with a join the planner reads every launch once per name.
        and lower(btrim(payload->>'name')) = any(array(select name from t where name <> ''))
    )
    select t.id::text from t
    where (select count(*) from (
        select 1 from named n where n.name = t.name and n.id < t.id limit ${COPIED_NAME_MIN}
      ) c) >= ${COPIED_NAME_MIN}
      or (select count(*) from (
        select 1 from indexer.events p
        where p.type = 'launchpad.launch' and p.payload->>'creator' = t.creator and p.id < t.id
          and p.payload->>'launchpad' = ${SENTRY} and (p.payload->>'blockTimestamp')::bigint >= t.ts - ${DAY_S}
        limit ${DAILY_LAUNCH_LIMIT - 1}
      ) d) >= ${DAILY_LAUNCH_LIMIT - 1}
      or exists (
        select 1 from indexer.events p
        where p.type = 'launchpad.launch' and p.payload->>'creator' = t.creator and p.id < t.id
          and (lower(btrim(p.payload->>'name')) = nullif(t.name, '')
            or lower(btrim(p.payload->>'ticker')) = nullif(t.ticker, ''))
      )`
  return new Set(rows.map((r) => r.id))
}

/** A token's curve trades in id order, up to and including `uptoId` when given. */
export async function tradesOf(
  sql: Sql,
  token: string,
  uptoId?: string,
): Promise<Row<TradeEvent>[]> {
  return upgrade(
    await sql<Row<StoredEvent>[]>`
      select id::text, payload as p from indexer.events
      where entity = ${token} and type = 'launchpad.trade'
        ${uptoId === undefined ? sql`` : sql`and id <= ${uptoId}`}
      order by events.id`,
  )
}

/**
 * A token's pool swaps in id order, from `sinceTs` (blockTimestamp) up to and including `uptoId` when given. With
 * both, the read is narrowed to recent blocks: Ink makes about one block per second, so blocks within 10× the time
 * span before `uptoId`'s block are a safe superset.
 */
export async function swapsOf(
  sql: Sql,
  token: string,
  uptoId?: string,
  sinceTs = 0,
): Promise<Row<SwapEvent>[]> {
  let fromBlock: string | null = null
  if (uptoId !== undefined && sinceTs > 0) {
    const [to] = await sql<{ block: string; ts: number }[]>`
      select block::text, (payload->>'blockTimestamp')::float8 as ts from indexer.events where id = ${uptoId}`
    if (to) {
      const span = Math.max(0, to.ts - sinceTs)
      fromBlock = String(BigInt(to.block) - BigInt(Math.ceil(span * 10) + 100))
    }
  }
  return upgrade(
    await sql<Row<StoredEvent>[]>`
      select id::text, payload as p from indexer.events
      where entity = ${token} and type = 'launchpad.swap'
        ${uptoId === undefined ? sql`` : sql`and id <= ${uptoId}`}
        ${fromBlock === null ? sql`` : sql`and block >= ${fromBlock}::bigint`}
        and (payload->>'blockTimestamp')::bigint >= ${sinceTs}
      order by events.id`,
  )
}

/**
 * The newest pool swap of each of a token's pools, up to and including `uptoId` when given.
 * shortcut: reads every swap the token has to find each pool's newest, and is only called for tokens with more
 * than one market; keep a per-pool latest-swap row in the indexer past ~100K swaps on such a token.
 */
export async function latestSwapPerPool(
  sql: Sql,
  token: string,
  uptoId?: string,
): Promise<Row<SwapEvent>[]> {
  return upgrade(
    await sql<Row<StoredEvent>[]>`
      select distinct on (payload->>'poolId') id::text, payload as p from indexer.events
      where entity = ${token} and type = 'launchpad.swap'
        ${uptoId === undefined ? sql`` : sql`and id <= ${uptoId}`}
      order by payload->>'poolId', events.id desc`,
  )
}

/** The market cap, quote asset, ath and time of a token's newest curve trade or pool swap. */
export async function lastMarketOf(
  sql: Sql,
  token: string,
): Promise<{ marketCap: bigint; quote: string; ath: bigint; atTs: number } | null> {
  const [r] = await sql<{ p: StoredEvent }[]>`
    select payload as p from indexer.events
    where entity = ${token} and type in ('launchpad.trade', 'launchpad.swap')
    order by events.id desc limit 1`
  if (!r) return null
  const p = current(r.p) as TradeEvent | SwapEvent
  let ath = BigInt(p.athMarketCap)
  // A version 1 row carries no ath, and every trade before it is version 1 too: take their highest market cap.
  if (r.p.v === 1) {
    const [m] = await sql<{ ath: string }[]>`
      select max((payload->>'marketCap')::numeric)::text as ath from indexer.events
      where entity = ${token} and type = 'launchpad.trade'`
    ath = BigInt(m!.ath)
  }
  return { marketCap: BigInt(p.marketCap), quote: p.quoteAsset, ath, atTs: p.blockTimestamp }
}

/** The pool swaps in one transaction of a token, in id order. Reads the transaction's block only. */
export async function swapsInTx(
  sql: Sql,
  token: string,
  txHash: string,
  block: string,
): Promise<Row<SwapEvent>[]> {
  return upgrade(
    await sql<Row<StoredEvent>[]>`
      select id::text, payload as p from indexer.events
      where entity = ${token} and type = 'launchpad.swap' and block = ${block}::bigint
        and tx_hash = ${txHash}
      order by events.id`,
  )
}

/** The creator's curve trades and pool swaps of a token, in id order, up to and including `uptoId`. */
export async function devTradesOf(
  sql: Sql,
  token: string,
  trader: string,
  uptoId: string,
): Promise<{ trades: Row<TradeEvent>[]; swaps: Row<SwapEvent>[] }> {
  const rows = await sql<(Row<StoredEvent> & { type: string })[]>`
    select id::text, type, payload as p from indexer.events
    where entity = ${token} and type in ('launchpad.trade', 'launchpad.swap')
      and payload->>'trader' = ${trader} and id <= ${uptoId}
    order by events.id`
  return {
    trades: upgrade(rows.filter((r) => r.type === "launchpad.trade")),
    swaps: upgrade(rows.filter((r) => r.type === "launchpad.swap")),
  }
}

export async function bondOf(sql: Sql, token: string): Promise<Row<BondEvent> | null> {
  const [r] = upgrade<BondEvent>(
    await sql<Row<StoredEvent>[]>`
      select id::text, payload as p from indexer.events
      where entity = ${token} and type = 'launchpad.bond' order by events.id limit 1`,
  )
  return r ?? null
}

/** A token found by ticker or name. A token that started in a pool counts as bonded. */
export type TokenHit = {
  token: string
  ticker: string | null
  name: string | null
  bonded: boolean
  lastTradeTs: number | null
}

/** A collection's name from its newest `nft.collection` event, else from the token of its NFTX open. */
export async function collectionName(sql: Sql, contract: string): Promise<string | null> {
  const [r] = await sql<{ name: string }[]>`
    select coalesce(payload->>'name', payload->>'tokenName') as name from indexer.events
    where entity = ${contract}
      and (type = 'nft.collection' or (type = 'nft.launch' and payload->>'launchpad' = 'nftx'))
      and coalesce(payload->>'name', payload->>'tokenName') <> ''
    order by (type = 'nft.collection') desc, id desc limit 1`
  return r?.name ?? null
}

/** Whether the indexer records `a` and `b` as one project's token and collection. Uses events_entity_id. */
export async function arePaired(sql: Sql, a: string, b: string): Promise<boolean> {
  const both = [a, b]
  const rows = await sql`
    select 1 from indexer.events
    where entity = any(${both}) and type in ('nft.collection', 'nft.launch')
      and coalesce(payload->>'launchToken', payload->>'token') = any(${both})
    limit 1`
  return rows.length > 0
}

/**
 * Tokens whose ticker equals `ticker` or whose name equals one of `names`, ignoring case: the `first` addresses,
 * then bonded ones, then by the newest curve trade or pool swap, at most 8.
 */
export function tokensNamed(
  sql: Sql,
  ticker: string,
  names: string[],
  first: string[] = [],
): Promise<TokenHit[]> {
  const lower = names.map((n) => n.toLowerCase())
  // shortcut: compares every launch's ticker and name; add an expression index past ~100K launches.
  return sql`
    select l.entity as token, l.payload->>'ticker' as ticker, l.payload->>'name' as name,
      -- A token that started in a pool trades there from launch, like a bonded one.
      exists (select 1 from indexer.events b where b.entity = l.entity and b.type = 'launchpad.bond')
        or coalesce((l.payload->>'startsInPool')::boolean, false) as bonded,
      (select (t.payload->>'blockTimestamp')::int from indexer.events t
        where t.entity = l.entity and t.type in ('launchpad.trade', 'launchpad.swap')
        order by t.id desc limit 1) as "lastTradeTs"
    from indexer.events l
    where l.type = 'launchpad.launch'
      and (lower(l.payload->>'ticker') = ${ticker.toLowerCase()} or lower(l.payload->>'name') = any(${lower}))
    order by l.entity = any(${first}) desc, bonded desc, "lastTradeTs" desc nulls last, l.id desc
    limit 8`
}

/** Every launched token with its launchpad key. Version 1 rows already carry `launchpad`. */
export async function tokenLaunchpads(sql: Sql): Promise<[string, string][]> {
  const rows = await sql<{ token: string; launchpad: string }[]>`
    select distinct entity as token, payload->>'launchpad' as launchpad
    from indexer.events where type = 'launchpad.launch'`
  return rows.map((r) => [r.token, r.launchpad])
}

/**
 * Launches by a creator up to an id, how many of them bonded and how many were on `launchpad`. Uses
 * events_launch_creator.
 */
export async function creatorStats(
  sql: Sql,
  creator: string,
  uptoId: string,
  launchpad: string,
): Promise<{ launches: number; bonded: number; onLaunchpad: number }> {
  const [r] = await sql<{ launches: number; bonded: number; onLaunchpad: number }[]>`
    with l as (
      select entity, payload->>'launchpad' as launchpad from indexer.events
      where type = 'launchpad.launch' and payload->>'creator' = ${creator} and id <= ${uptoId}
    )
    select (select count(*) from l)::int as launches,
           (select count(*) from l where launchpad = ${launchpad})::int as "onLaunchpad",
           (select count(*) from indexer.events b
             where b.entity in (select entity from l) and b.type = 'launchpad.bond' and b.id <= ${uptoId})::int as bonded`
  return r!
}

export async function launchesOf(sql: Sql, tokens: string[]): Promise<Map<string, LaunchEvent>> {
  if (tokens.length === 0) return new Map()
  const rows = await sql<{ p: StoredEvent }[]>`
    select payload as p from indexer.events where entity = any(${tokens}) and type = 'launchpad.launch'`
  return new Map(
    rows.map((r) => {
      const p = current(r.p) as LaunchEvent
      return [p.token, p]
    }),
  )
}

export async function cursorBlock(sql: Sql): Promise<string | null> {
  const [r] = await sql<{ block: string }[]>`
    select block::text from indexer.cursors where source = 'inkypump'`
  return r?.block ?? null
}

const DAY_S = 86_400

// shortcut: Ink makes one block per second, so the last day is the last 86,400 blocks.
// Switch to blockTimestamp ranges if the block time changes.
export const DAY_BLOCKS = 86_400
/** How far back the Near bonding and Recently bonded lists, and Hot now's fallback, look. */
export const LIST_DAYS = 7
const WEEK_BLOCKS = LIST_DAYS * DAY_BLOCKS

function hottest(sql: Sql, blocks: number): Promise<{ token: string; trades: number }[]> {
  return sql<{ token: string; trades: number }[]>`
    select entity as token, count(*)::int as trades from indexer.events
    where type = 'launchpad.trade'
      and block >= (select block - ${blocks} from indexer.cursors where source = 'inkypump')
    group by entity order by trades desc, max(id) desc limit 5`
}

/** Tokens by trade count over the last 24h, or over 7 days when nothing traded in 24h. */
export async function hotNow(
  sql: Sql,
): Promise<{ window: "24h" | "7d"; rows: { token: string; trades: number }[] }> {
  const day = await hottest(sql, DAY_BLOCKS)
  if (day.length > 0) return { window: "24h", rows: day }
  return { window: "7d", rows: await hottest(sql, WEEK_BLOCKS) }
}

/** Unbonded tokens traded in the last 7 days, at 10% or more of the curve, by latest progress. */
export function nearBonding(sql: Sql): Promise<{ token: string; soldBps: number }[]> {
  return sql<{ token: string; soldBps: number }[]>`
    select token, sold_bps as "soldBps" from (
      select distinct on (entity) entity as token, (payload->>'soldBps')::int as sold_bps
      from indexer.events
      where type = 'launchpad.trade'
        and block >= (select block - ${WEEK_BLOCKS} from indexer.cursors where source = 'inkypump')
      order by entity, id desc
    ) t
    where sold_bps >= 1000
      and not exists (select 1 from indexer.events b where b.entity = t.token and b.type = 'launchpad.bond')
    order by sold_bps desc, token limit 5`
}

/** Latest bonds of the last 7 days. Uses events_type_id. */
export async function justBonded(sql: Sql): Promise<Row<BondEvent>[]> {
  return upgrade(
    await sql<Row<StoredEvent>[]>`
      select id::text, payload as p from indexer.events
      where type = 'launchpad.bond'
        and block >= (select block - ${WEEK_BLOCKS} from indexer.cursors where source = 'inkypump')
      order by events.id desc limit 5`,
  )
}

/**
 * Confirmed launches from `fromTs` (blockTimestamp) up to event `toId`, in id order, for flood detection.
 * Narrowed by block first so it uses events_block: Ink makes about one block per second, so blocks within
 * 10× the time span are a safe superset. With `maxWriteLagS`, launches written more than that many seconds after
 * their block (a backfill) are left out. So are Sentry launches by a serial launcher and duplicate Sentry launches:
 * they send no NEW TOKEN, so they neither start a flood nor appear on a NEW TOKENS card.
 */
export async function launchesAround(
  sql: Sql,
  fromTs: number,
  toId: string,
  maxWriteLagS?: number,
): Promise<LaunchMark[]> {
  const [to] = await sql<{ block: string; ts: number }[]>`
    select block::text, (payload->>'blockTimestamp')::float8 as ts from indexer.events where id = ${toId}`
  if (!to) return []
  const span = Math.max(0, to.ts - fromTs)
  const marks = await sql<LaunchMark[]>`
    select id::text, payload->>'launchpad' as launchpad, (payload->>'blockTimestamp')::float8 as ts
    from indexer.events
    where type = 'launchpad.launch' and confirmed
      and block >= ${String(BigInt(to.block) - BigInt(Math.ceil(span * 10) + 100))}::bigint
      and events.id <= ${toId}
      and (payload->>'blockTimestamp')::bigint >= ${fromTs}
      and (${maxWriteLagS ?? null}::float8 is null
        or extract(epoch from created_at)::int - (payload->>'blockTimestamp')::float8 <= ${maxWriteLagS ?? null}::float8)
      -- The limit stops the count of a wallet with thousands of launches at the number that matters.
      and not (payload->>'launchpad' = ${SENTRY} and (
        select count(*) from (
          select 1 from indexer.events p
          where p.type = 'launchpad.launch' and p.payload->>'creator' = events.payload->>'creator'
            and p.payload->>'launchpad' = ${SENTRY} and p.id < events.id
          limit ${SERIAL_LAUNCHER_MIN_LAUNCHES}
        ) earlier) >= ${SERIAL_LAUNCHER_MIN_LAUNCHES})
    order by events.id`
  const duplicates = await duplicateLaunches(
    sql,
    marks.filter((m) => m.launchpad === SENTRY).map((m) => m.id),
  )
  return marks.filter((m) => !duplicates.has(m.id))
}

/** A launched token or an NFT collection, as the shared-link lookup reads it. */
export type LinkProject = {
  entity: string
  type: "launchpad.launch" | "nft.collection"
  name: string | null
  links: { twitter?: string | null; website?: string | null } | null
  verdict: string | null
  /** The id of the project's first event, a decimal string. */
  firstId: string
}

/** Each token's and collection's newest snapshot up to `uptoId`. */
const snapshots = (sql: Sql, uptoId: string, where: ReturnType<Sql>) => sql`
  select distinct on (entity) entity, type, payload->>'name' as name, payload->'links' as links,
    payload->>'verdict' as verdict, (min(id) over (partition by entity))::text as "firstId"
  from indexer.events
  where ${where} and type in ('launchpad.launch', 'nft.collection') and confirmed and id <= ${uptoId}
  order by entity, id desc`

/** The snapshots with the links a launchpad listed after a launch, which replace the launch's. */
const projects = (sql: Sql, uptoId: string, where: ReturnType<Sql>) => sql`
  select p.entity, p.type, p.name, coalesce(d.payload->'links', p.links) as links, p.verdict, p."firstId"
  from (${snapshots(sql, uptoId, where)}) p
  left join indexer.events d
    on d.entity = p.entity and d.type = 'launchpad.details' and d.confirmed and d.id <= ${uptoId}`

/** A token's or collection's newest snapshot up to `uptoId`, or null. Uses events_entity_id. */
export async function linkProjectOf(
  sql: Sql,
  entity: string,
  uptoId: string,
): Promise<LinkProject | null> {
  const [r] = await sql<LinkProject[]>`${projects(sql, uptoId, sql`entity = ${entity}`)}`
  return r ?? null
}

/**
 * Other tokens and collections, as of `uptoId`, whose links hold one of the `patterns` (SQL `like` patterns on the
 * links text, a superset the caller checks) or whose name equals `name` ignoring case (the caller keeps collections only).
 * Collections the gate marked filtered are left out, unless verified.
 * shortcut: reads every launch, collection and details row (about 65K on the production table) to find the projects
 * that can match; add an index on the links past ~500K, or keep a projects table.
 */
export function linkProjectsLike(
  sql: Sql,
  entity: string,
  uptoId: string,
  patterns: string[],
  name: string,
): Promise<LinkProject[]> {
  // Only a project's newest snapshot counts, so one found through any of its rows is checked again on that.
  return sql<LinkProject[]>`
    with matched as materialized (
      select entity from indexer.events
      where type in ('launchpad.launch', 'nft.collection', 'launchpad.details') and confirmed and id <= ${uptoId}
        and entity <> ${entity}
        and ((payload->'links')::text ilike any(${patterns}::text[])
          or (${name} <> '' and lower(btrim(payload->>'name')) = ${name}))
    )
    select * from (${projects(sql, uptoId, sql`entity = any(array(select entity from matched))`)}) p
    where (verdict is distinct from 'filtered'
        or entity in (select address from bot.verified where kind = 'nft'))
      and (links::text ilike any(${patterns}::text[])
        or (${name} <> '' and lower(btrim(name)) = ${name}))`
}
