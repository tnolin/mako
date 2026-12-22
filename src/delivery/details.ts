import type { LaunchDetailsEvent } from "@ink-indexer/events"
import type postgres from "postgres"
import type { Card, Payload } from "../cards/card"
import type { Sql } from "../db"
import type { Row } from "../history"
import type { Logger } from "../log"
import { creatorLinks, httpsImage } from "../rules/card"
import { sharedLinkWarning, withSharedWarning } from "../shared-link"
import { BATCH_GRACE_S } from "./flood"

export type ReleasedPump = { token: string; chatId: string }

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
 * Updates the token's NEW TOKEN cards, queued and sent. A sent one is marked for an edit of its message. Links
 * release every alert and grouped entry held for them, and a grouped card with no entry left to wait for moves
 * back to its usual time. Applying a patch again changes nothing. Returns the held pool PUMPING alerts it released.
 */
export async function applyPatch(
  tx: postgres.TransactionSql,
  p: CardPatch,
): Promise<ReleasedPump[]> {
  const linked = p.links.length > 0
  const released = linked
    ? await tx<{ chatId: string; rearm: boolean }[]>`
        update bot.deliveries set card = card - 'needsLink' || '{"released": true}', send_after = null
        where token = ${p.token} and status = 'pending' and card ? 'needsLink'
        returning chat_id::text as "chatId", card ? 'rearm' as rearm`
    : []
  const rows = await tx<{ id: string; card: Extract<Payload, { type: "card" }> }[]>`
    select id::text, card from bot.deliveries
    where token = ${p.token} and alert = 'new' and status in ('pending', 'sent')
      and card->>'type' = 'card'
    for update`
  if (linked) {
    const held = { entries: [{ token: p.token, needsLink: true }] }
    await tx`
      update bot.deliveries
      set card = jsonb_set(card, '{entries}', (
        select jsonb_agg(case when e->>'token' = ${p.token} then e - 'needsLink' else e end order by n)
        from jsonb_array_elements(card->'entries') with ordinality as x(e, n))),
        send_after = case
          when exists (
            select 1 from jsonb_array_elements(card->'entries') e
            where e ? 'needsLink' and e->>'token' <> ${p.token}) then send_after
          else least(send_after, event_ts + ${BATCH_GRACE_S} * interval '1 second') end
      where status = 'pending' and card @> ${tx.json(held)}`
  }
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
  return released.filter((r) => r.rearm).map((r) => ({ token: p.token, chatId: r.chatId }))
}
