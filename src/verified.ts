import type { Sql } from "./db"
import type { DexScreener } from "./dexscreener"
import { clean } from "./format"
import { arePaired, collectionName, launchOf } from "./history"
import type { Logger } from "./log"
import type { NftState } from "./nft/state"

export type VerifiedKind = "token" | "nft"

/** Whether a card for this address carries the badge. */
export async function isVerified(sql: Sql, kind: VerifiedKind, address: string): Promise<boolean> {
  const rows = await sql`
    select 1 from bot.verified where kind = ${kind} and address = ${address.toLowerCase()}`
  return rows.length > 0
}

/** The token or collection a card is about. */
export type Subject = { address: string; name?: string | null; ticker?: string | null }

/** The verified token or collection a subject copies. */
export type SameName = {
  field: "NAME" | "TICKER"
  name: string
  kind: VerifiedKind
  address: string
}

const key = (v: string | null | undefined, max: number) => clean(v, max).toLowerCase()

/**
 * What an unverified subject copies: a verified address with its name, else with its ticker (ADR 0042). Never
 * throws: after a failed lookup the card is sent as it is.
 */
export async function sameName(sql: Sql, subject: Subject): Promise<SameName | undefined> {
  try {
    const address = subject.address.toLowerCase()
    const rows = await sql<
      { kind: VerifiedKind; address: string; name: string | null; ticker: string | null }[]
    >`select kind, address, name, ticker from bot.verified order by address, kind`
    if (rows.some((r) => r.address === address)) return
    const name = key(subject.name, 64)
    const ticker = key(subject.ticker, 32)
    const hits = [
      ...rows
        .filter((r) => name && key(r.name, 64) === name)
        .map((r) => ({ r, field: "NAME" as const })),
      ...rows
        .filter((r) => ticker && key(r.ticker, 32) === ticker)
        .map((r) => ({ r, field: "TICKER" as const })),
    ]
    for (const { r, field } of hits) {
      if (await arePaired(sql, address, r.address)) continue
      const shown = clean(r.name, 32) || clean(r.ticker, 32)
      return { field, name: shown, kind: r.kind, address: r.address }
    }
  } catch {
    return
  }
}

/** The verified addresses of one kind, for lists that put them first. Empty after a failed lookup. */
export async function verifiedAddresses(sql: Sql, kind: VerifiedKind): Promise<string[]> {
  try {
    const rows = await sql<{ address: string }[]>`
      select address from bot.verified where kind = ${kind}`
    return rows.map((r) => r.address)
  } catch {
    return []
  }
}

/** Brings the collection state up to date with `bot.verified`. After a failed lookup it stays as it was. */
export async function syncVerified(sql: Sql, state: NftState | undefined): Promise<void> {
  if (!state) return
  try {
    const rows = await sql<{ address: string }[]>`
      select address from bot.verified where kind = 'nft'`
    state.setVerified(new Set(rows.map((r) => r.address)))
  } catch {}
}

export type Names = { name: string | null; ticker: string | null }

/**
 * The name and ticker to save for an address: a token's from its launch, else from DexScreener, and a
 * collection's from the indexer's collection events. Both null when none of them has it.
 */
export async function namesOf(
  sql: Sql,
  dex: DexScreener | undefined,
  kind: VerifiedKind,
  address: string,
): Promise<Names> {
  if (kind === "nft")
    return { name: clean(await collectionName(sql, address), 64) || null, ticker: null }
  const launch = await launchOf(sql, address)
  const found = launch ? launch.p : await dex?.lookup(address)
  if (!found || found === "unavailable") return { name: null, ticker: null }
  return { name: clean(found.name, 64) || null, ticker: clean(found.ticker, 32) || null }
}

/** Saves the names of verified rows that have none. A row that fails is logged and tried at the next start. */
export async function fillVerifiedNames(
  sql: Sql,
  dex: DexScreener | undefined,
  log: Logger,
): Promise<void> {
  const failed = (err: unknown) => log("warn", "verified name not filled", { error: String(err) })
  try {
    const rows = await sql<{ kind: VerifiedKind; address: string }[]>`
      select kind, address from bot.verified where name is null`
    for (const r of rows) {
      try {
        const { name, ticker } = await namesOf(sql, dex, r.kind, r.address)
        if (name === null) continue
        await sql`
          update bot.verified set name = ${name}, ticker = ${ticker}
          where kind = ${r.kind} and address = ${r.address} and name is null`
      } catch (err) {
        failed(err)
      }
    }
  } catch (err) {
    failed(err)
  }
}
