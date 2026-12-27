import type { Context } from "grammy"
import type { Sql } from "../db"
import { clean, usd } from "../format"
import { btn, type Kb } from "../platforms/telegram/ui"
import { shortAddress } from "../quotes"
import type { Match } from "../tokens"
import { verifiedAddresses } from "../verified"
import { TARGET_PICK, TARGET_PICK_RANKED, TARGET_PICK_VERIFIED } from "./copy"

/** Follows the name of a verified entry on a pick list's button. */
export const VERIFIED_MARK = " ✔️"

/** Asks which of several tokens with one ticker or name is meant. `data` is a button's callback data. */
export async function pickToken(
  ctx: Context,
  sql: Sql,
  query: string,
  hits: Match[],
  data: (token: string) => string,
): Promise<void> {
  const bare = query.replace(/^\$/, "").toLowerCase()
  const byTicker = hits.find((t) => t.ticker?.toLowerCase() === bare)
  const called = byTicker ? `$${clean(byTicker.ticker, 32)}` : query
  const verified = new Set(await verifiedAddresses(sql, "token"))
  const kb: Kb = hits.map((t) => {
    const name = clean(t.name, 20) || `$${clean(t.ticker, 20) || "?"}`
    const mark = verified.has(t.token) ? VERIFIED_MARK : ""
    const volume = t.volume === null ? "" : ` · ${usd(t.volume)} vol`
    return [btn(`${name}${mark} · ${shortAddress(t.token)}${volume}`, data(t.token))]
  })
  const heading = hits.some((t) => verified.has(t.token))
    ? TARGET_PICK_VERIFIED
    : hits.some((t) => t.volume !== null)
      ? TARGET_PICK_RANKED
      : TARGET_PICK
  await ctx.reply(heading(called), {
    reply_markup: { inline_keyboard: kb },
    message_thread_id:
      ctx.msg && "is_topic_message" in ctx.msg && ctx.msg.is_topic_message
        ? ctx.msg.message_thread_id
        : undefined,
  })
}
