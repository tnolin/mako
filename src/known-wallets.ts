import type { Sql } from "./db"

/** X handles by lowercase wallet address. */
export type Handles = ReadonlyMap<string, string>

export async function knownHandles(sql: Sql, addresses: string[]): Promise<Handles> {
  const rows = await sql<{ address: string; x_handle: string }[]>`
    select address, x_handle from bot.known_wallets
    where address = any(${addresses.map((a) => a.toLowerCase())})`
  return new Map(rows.map((r) => [r.address, r.x_handle]))
}
