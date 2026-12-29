import { type Context, GrammyError } from "grammy"
import type { Sql } from "../db"
import { clean, usd } from "../format"
import { btn, type Kb } from "../platforms/telegram/ui"
import { VERIFIED_EMOJI_ID } from "../points"
import { shortAddress } from "../quotes"
import type { Match } from "../tokens"
import { verifiedAddresses } from "../verified"
import { whenChecked } from "./checked"
import {
  DANGER_PICK_MARK,
  dangerLabel,
  TARGET_PICK,
  TARGET_PICK_RANKED,
  TARGET_PICK_VERIFIED,
} from "./copy"
import type { BotDeps } from "./deps"

/** One button of a pick list. `label` puts `mark` after the name. */
export type PickRow = { label: (mark: string) => string; data: string; verified: boolean }

/**
 * Sends a pick list, one button per row. A verified row carries the badge as the button's icon, which shows on
 * dark buttons where ✔️ is hard to see. Telegram accepts custom emoji on buttons only from some bots, so a
 * refused list is sent again with ✔️ after the name.
 */
export async function withBadges(
  rows: PickRow[],
  send: (kb: Kb) => Promise<unknown>,
): Promise<void> {
  const keyboard = (icons: boolean): Kb =>
    rows.map((r) => {
      const button = btn(r.label(r.verified && !icons ? " ✔️" : ""), r.data)
      return [r.verified && icons ? { ...button, icon_custom_emoji_id: VERIFIED_EMOJI_ID } : button]
    })
  try {
    await send(keyboard(true))
  } catch (err) {
    const refused = err instanceof GrammyError && err.error_code === 400
    if (!refused || !rows.some((r) => r.verified)) throw err
    await send(keyboard(false))
  }
}

/**
 * Asks which of several tokens with one ticker or name is meant. `data` is a button's callback data. Tokens in
 * `dangerous` go last, in the order given, with HyperBloom's label where the volume stands.
 */
async function sendPickList(
  ctx: Context,
  sql: Sql,
  query: string,
  hits: Match[],
  data: (token: string) => string,
  dangerous: Map<string, string>,
): Promise<void> {
  const bare = query.replace(/^\$/, "").toLowerCase()
  const byTicker = hits.find((t) => t.ticker?.toLowerCase() === bare)
  const called = byTicker ? `$${clean(byTicker.ticker, 32)}` : query
  const verified = new Set(await verifiedAddresses(sql, "token"))
  const ordered = [...hits].sort(
    (a, b) => Number(dangerous.has(a.token)) - Number(dangerous.has(b.token)),
  )
  const rows: PickRow[] = ordered.map((t) => {
    const name = clean(t.name, 20) || `$${clean(t.ticker, 20) || "?"}`
    const verdict = dangerous.get(t.token)
    const warn = verdict === undefined ? "" : DANGER_PICK_MARK
    const volume = t.volume === null ? "" : ` · ${usd(t.volume)} vol`
    const tail = verdict === undefined ? volume : ` · ${dangerLabel(verdict)}`
    return {
      label: (mark) => `${warn}${name}${mark} · ${shortAddress(t.token)}${tail}`,
      data: data(t.token),
      verified: verified.has(t.token),
    }
  })
  const heading = hits.some((t) => verified.has(t.token))
    ? TARGET_PICK_VERIFIED
    : hits.some((t) => t.volume !== null)
      ? TARGET_PICK_RANKED
      : TARGET_PICK
  await withBadges(rows, (kb) =>
    ctx.reply(heading(called), {
      reply_markup: { inline_keyboard: kb },
      message_thread_id:
        ctx.msg && "is_topic_message" in ctx.msg && ctx.msg.is_topic_message
          ? ctx.msg.message_thread_id
          : undefined,
    }),
  )
}

/** Sends the pick list once the listed tokens are checked, then runs `after`. */
export function pickToken(
  ctx: Context,
  deps: BotDeps,
  query: string,
  hits: Match[],
  data: (token: string) => string,
  after?: () => Promise<unknown>,
): Promise<void> {
  return whenChecked(
    deps,
    hits.map((t) => t.token),
    async (dangerous) => {
      await sendPickList(ctx, deps.sql, query, hits, data, dangerous)
      await after?.()
    },
  )
}
