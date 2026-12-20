import type { Context } from "grammy"
import { clean, usd } from "../format"
import { btn, type Kb } from "../platforms/telegram/ui"
import { shortAddress } from "../quotes"
import type { Match } from "../tokens"
import { TARGET_PICK, TARGET_PICK_RANKED } from "./copy"

/** Asks which of several tokens with one ticker or name is meant. `data` is a button's callback data. */
export async function pickToken(
  ctx: Context,
  query: string,
  hits: Match[],
  data: (token: string) => string,
): Promise<void> {
  const bare = query.replace(/^\$/, "").toLowerCase()
  const byTicker = hits.find((t) => t.ticker?.toLowerCase() === bare)
  const called = byTicker ? `$${clean(byTicker.ticker, 32)}` : query
  const kb: Kb = hits.map((t) => {
    const name = clean(t.name, 20) || `$${clean(t.ticker, 20) || "?"}`
    const volume = t.volume === null ? "" : ` · ${usd(t.volume)} vol`
    return [btn(`${name} · ${shortAddress(t.token)}${volume}`, data(t.token))]
  })
  const ranked = hits.some((t) => t.volume !== null)
  await ctx.reply(ranked ? TARGET_PICK_RANKED(called) : TARGET_PICK(called), {
    reply_markup: { inline_keyboard: kb },
    message_thread_id:
      ctx.msg && "is_topic_message" in ctx.msg && ctx.msg.is_topic_message
        ? ctx.msg.message_thread_id
        : undefined,
  })
}
