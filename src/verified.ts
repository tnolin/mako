import type { Sql } from "./db"

export type VerifiedKind = "token" | "nft"

/** Whether a card for this address carries the badge. */
export async function isVerified(sql: Sql, kind: VerifiedKind, address: string): Promise<boolean> {
  const rows = await sql`
    select 1 from bot.verified where kind = ${kind} and address = ${address.toLowerCase()}`
  return rows.length > 0
}
