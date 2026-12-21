import type { Bot, Context } from "grammy"
import { logAction } from "../actions"
import { escapeHtml } from "../format"
import { commandOf, descriptionHtml, parseUpcomingLine, saveUpcoming, slugOf } from "../upcoming"
import type { BotDeps } from "./deps"

/** The operator, in a private chat with the bot. Anyone else, or no setting, is treated like any unknown command. */
export const isOperator = (deps: Pick<BotDeps, "operatorId">, ctx: Context): boolean =>
  deps.operatorId !== undefined && ctx.chat?.type === "private" && ctx.from?.id === deps.operatorId

export const shortLink = (deps: Pick<BotDeps, "linksBase">, slug: string) =>
  `${deps.linksBase}/${slug}`
export const watchLink = (botUsername: string, slug: string) =>
  `https://t.me/${botUsername}?start=u_${slug}`

async function addUpcoming(ctx: Context, deps: BotDeps, text: string, argsAt: number) {
  const msg = ctx.msg!
  const nl = text.indexOf("\n", argsAt)
  const first = nl < 0 ? text.slice(argsAt) : text.slice(argsAt, nl)
  const parsed = parseUpcomingLine(first)
  if (typeof parsed === "string") return void (await ctx.reply(parsed))
  const entities = msg.entities ?? msg.caption_entities
  const desc = nl < 0 ? { html: null } : descriptionHtml(text, entities, nl + 1)
  if (typeof desc === "string") return void (await ctx.reply(desc))
  const photo = msg.photo?.at(-1)?.file_id ?? null
  const slug = slugOf(parsed.name)
  const r = await saveUpcoming(deps.sql, {
    slug,
    name: parsed.name,
    description: desc.html,
    imageFileId: photo,
    x: parsed.x,
    website: parsed.website,
  })
  await logAction(deps.sql, { chatType: "private", action: "upcoming_set", token: slug })
  await ctx.reply(
    `${escapeHtml(parsed.name)} ${r}\nShare either link so people can watch it:\n${escapeHtml(shortLink(deps, slug))}\n${escapeHtml(watchLink(ctx.me.username, slug))}`,
    { parse_mode: "HTML", link_preview_options: { is_disabled: true } },
  )
}

export function registerUpcoming(bot: Bot, deps: BotDeps): void {
  bot.on(["message:text", "message:caption"], async (ctx, next) => {
    const text = ctx.msg.text ?? ctx.msg.caption
    const c = commandOf(text)
    if (!c || !isOperator(deps, ctx)) return next()
    if (c.cmd === "upcoming") return addUpcoming(ctx, deps, text!, c.argsAt)
    return next()
  })
}
