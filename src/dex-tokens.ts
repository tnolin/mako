import type postgres from "postgres"
import type { Sql } from "./db"
import type { DexToken } from "./dexscreener"
import { launchesOf } from "./history"

export type TokenName = { ticker: string | null; name: string | null }

/** Names of the tokens among `cas` that are stored or launched; a launch's names win. */
export async function tokenNames(sql: Sql, cas: string[]): Promise<Map<string, TokenName>> {
  if (cas.length === 0) return new Map()
  const stored = await sql<(TokenName & { address: string })[]>`
    select address, ticker, name from bot.dex_tokens where address = any(${cas})`
  const out = new Map<string, TokenName>(stored.map((t) => [t.address, t]))
  for (const [ca, l] of await launchesOf(sql, cas)) out.set(ca, l)
  return out
}

/** Keeps a watched or muted token's name. Called after the watch or mute is written, so retention keeps the row. */
export async function storeDexToken(sql: Sql, t: DexToken): Promise<void> {
  await sql`
    insert into bot.dex_tokens (address, name, ticker, image_url, links)
    values (${t.address}, ${t.name}, ${t.ticker}, ${t.imageUrl}, ${sql.json(t.links as unknown as postgres.JSONValue)})
    on conflict (address) do nothing`
}
