import type { LaunchDetailsEvent } from "@ink-indexer/events"
import type postgres from "postgres"
import type { Card, Payload } from "../cards/card"
import type { Sql } from "../db"
import type { Row } from "../history"
import type { Logger } from "../log"
import { creatorLinks, httpsImage } from "../rules/card"
import { sharedLinkWarning, withSharedWarning } from "../shared-link"

/** What a details event changes on its token's NEW TOKEN cards. */
export type CardPatch = {
  token: string
  links: Card["links"]
  imageUrl: string | null
  /** Null when the links are not shared; undefined when the lookup failed. */
  shared: string | null | undefined
}

export async function cardPatch(
  sql: Sql,
  ev: Row<LaunchDetailsEvent>,
  log: Logger,
): Promise<CardPatch> {
  // The warning is optional: a failed lookup keeps the card's own.
  const shared = await sharedLinkWarning(sql, ev.p.token, ev.id).catch((e: unknown) => {
    log("warn", "shared link lookup failed", { id: ev.id, error: String(e) })
    return undefined
  })
  return {
    token: ev.p.token,
    links: creatorLinks(ev.p),
    imageUrl: httpsImage(ev.p.imageUrl),
    shared,
  }
}

/**
 * Updates the token's NEW TOKEN cards, queued and sent. A sent one is marked for an edit of its message. Applying
 * a patch again changes nothing.
 */
export async function applyPatch(tx: postgres.TransactionSql, p: CardPatch): Promise<void> {
  const rows = await tx<{ id: string; card: Extract<Payload, { type: "card" }> }[]>`
    select id::text, card from bot.deliveries
    where token = ${p.token} and alert = 'new' and status in ('pending', 'sent')
      and card->>'type' = 'card'
    for update`
  for (const r of rows) {
    const { warnings: before = [], ...old } = r.card.card
    const warnings = p.shared === undefined ? before : withSharedWarning(before, p.shared)
    const card: Card = {
      ...old,
      links: p.links,
      imageUrl: p.imageUrl ?? old.imageUrl,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
    const next = tx.json({ ...r.card, card } as unknown as postgres.JSONValue)
    await tx`
      update bot.deliveries
      set card = ${next}, edit_due = status = 'sent' and message_id is not null, attempts = 0
      where id = ${r.id} and card <> ${next}`
  }
}
