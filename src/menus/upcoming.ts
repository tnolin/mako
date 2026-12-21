import type { Bot, Context } from "grammy"
import type { InlineKeyboardButton } from "grammy/types"
import { logAction } from "../actions"
import { escapeHtml } from "../format"
import { WATCH_CAP_NFT } from "../nft/policy"
import { unwatch, watch } from "../nft/watches"
import { classify, sendFirstPhoto } from "../platforms/telegram/errors"
import { toKeyboard } from "../platforms/telegram/render"
import { isAdmin, type Kb, link, stateBtn, threadOf } from "../platforms/telegram/ui"
import {
  commandOf,
  descriptionHtml,
  getUpcoming,
  type Owner,
  parseUpcomingLine,
  saveUpcoming,
  slugOf,
  type Upcoming,
  unwatchUpcoming,
  watchesLive,
  watchesUpcoming,
  watchUpcoming,
} from "../upcoming"
import { liveButtons, liveHtml, liveImage } from "../upcoming-live"
import { NOT_ADMIN } from "./alerts"
import { NOT_FOUND, popup, WATCH_LIMIT } from "./copy"
import type { BotDeps } from "./deps"
import { ensureUser, findUser, NO_USER, type User } from "./users"
import { addChatWatch, addWatch } from "./watchlist"
import { sendWelcome } from "./welcome"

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
  registerUpcomingTaps(bot, deps)
  bot.on(["message:text", "message:caption"], async (ctx, next) => {
    const text = ctx.msg.text ?? ctx.msg.caption
    const c = commandOf(text)
    if (!c || !isOperator(deps, ctx)) return next()
    if (c.cmd === "upcoming") return addUpcoming(ctx, deps, text!, c.argsAt)
    return next()
  })
}

const COMMUNITY =
  "Join the MAKO community to stay on top of NFTs and tokens moving on Ink: @MakoOnInk"

/** How the card reads: after a watch, as an offer to watch, or as the group's watch. */
type View = "watching" | "offer" | "group"

/** The card of a launch that has no address yet. `description` is stored as safe HTML. */
export function upcomingHtml(u: Upcoming, view: View): string {
  const title =
    view === "group"
      ? `This group is watching ${u.name}`
      : view === "watching"
        ? `Watching ${u.name}`
        : u.name
  const tip = view === "offer" ? " <b>Tap Watch so you don't miss it.</b>" : ""
  const who = view === "group" ? "post the contract address here" : "send you the contract address"
  return [
    `<b>${escapeHtml(title)}</b>`,
    ...(u.description ? [u.description] : []),
    `It hasn't launched yet.${tip} Once the official collection is live, I'll ${who} so you're among the first to get it. You can also follow their official X page below, where they'll announce the launch.`,
    COMMUNITY,
  ].join("\n\n")
}

/** Official X and Website, on a row of their own. */
export const linkRow = (u: Upcoming): InlineKeyboardButton[] => [
  link("Official X", u.xUrl),
  ...(u.website ? [link("Website", u.website)] : []),
]

const watchData = (slug: string) => `uw:${slug}`

/** The Watch button: a toggle in a DM, a link into the bot in a group. */
export function watchButton(
  deps: Pick<BotDeps, "linksBase">,
  u: Upcoming,
  o: { dm: boolean; watching: boolean; botUsername: string },
): InlineKeyboardButton {
  return o.dm
    ? stateBtn({ on: o.watching, off: "Watch", onText: "Watching" }, watchData(u.slug))
    : link("Watch in DM", watchLink(o.botUsername, u.slug))
}

type Out = {
  html: string
  kb: Kb
  fileId?: string | null
  imageUrl?: string | null
  fallbackFileId?: string | null
}

/** Sends a card as a photo with the card as caption when there is an image, else as text. Replies in the topic. */
export async function sendOut(ctx: Context, out: Out): Promise<void> {
  const thread = threadOf(ctx)
  const markup = { inline_keyboard: out.kb }
  const sent = await sendFirstPhoto(
    [out.fileId ?? out.imageUrl ?? undefined, out.fallbackFileId ?? undefined],
    (image) =>
      ctx.api.sendPhoto(ctx.chat!.id, image, {
        caption: out.html,
        parse_mode: "HTML",
        message_thread_id: thread,
        reply_markup: markup,
      }),
  )
  if (sent) return
  await ctx.api.sendMessage(ctx.chat!.id, out.html, {
    parse_mode: "HTML",
    message_thread_id: thread,
    link_preview_options: { is_disabled: true },
    reply_markup: markup,
  })
}

const log = (deps: BotDeps, ctx: Context, action: string, slug: string) =>
  logAction(deps.sql, {
    chatType: ctx.chat?.type === "private" ? "private" : (ctx.chat!.type as "group"),
    chatId: ctx.chat?.id ?? null,
    action,
    token: slug,
  })

/** The card for whoever asks: a Watch offer, or the state of their watch. */
async function cardFor(ctx: Context, deps: BotDeps, u: Upcoming, watching: boolean): Promise<Out> {
  const isDm = ctx.chat?.type === "private"
  if (u.liveAt) {
    const { image, fallback, openseaSlug } = await liveImage(deps, u)
    const kb = liveButtons(deps, u, {
      dm: isDm,
      watching,
      botUsername: ctx.me.username,
      openseaSlug,
    })
    return {
      html: liveHtml(u, false),
      kb: toKeyboard(kb).inline_keyboard,
      fileId: image?.fileId ?? null,
      imageUrl: image?.url ?? null,
      fallbackFileId: fallback?.fileId ?? null,
    }
  }
  const view: View = watching ? (isDm ? "watching" : "group") : "offer"
  return {
    html: upcomingHtml(u, view),
    kb: [[watchButton(deps, u, { dm: isDm, watching, botUsername: ctx.me.username })], linkRow(u)],
    fileId: u.imageFileId,
  }
}

/** The watch of a launch: the upcoming watch before its address is known, the normal watches after. */
const isWatching = (deps: BotDeps, owner: Owner, u: Upcoming) =>
  u.liveAt ? watchesLive(deps.sql, owner, u) : watchesUpcoming(deps.sql, owner, u.slug)

async function startWatch(
  deps: BotDeps,
  owner: Owner,
  u: Upcoming,
  user?: User,
): Promise<"added" | "exists" | "limit"> {
  if (!u.liveAt) return watchUpcoming(deps.sql, owner, u.slug, WATCH_CAP_NFT)
  let added = false
  if (u.nft) {
    const r = await watch(deps.sql, owner, u.nft)
    if (r === "limit") return "limit"
    added ||= r === "added"
  }
  if (u.token) {
    const r = user
      ? await addWatch(deps, user, u.token)
      : await addChatWatch(deps, (owner as { chatId: string }).chatId, u.token)
    if (r === "limit") return "limit"
    added ||= r === "added"
  }
  return added ? "added" : "exists"
}

async function stopWatch(deps: BotDeps, owner: Owner, u: Upcoming): Promise<void> {
  if (!u.liveAt) {
    await unwatchUpcoming(deps.sql, owner, u.slug)
    return
  }
  if (u.nft) await unwatch(deps.sql, owner, u.nft)
  if (u.token) {
    if ("userId" in owner)
      await deps.sql`delete from bot.subscriptions where user_id = ${owner.userId} and kind = 'watch' and target = ${u.token}`
    else
      await deps.sql`delete from bot.chat_token_watches where chat_id = ${owner.chatId} and target = ${u.token}`
  }
}

/** /t <name> and /nft <name>: the launch's card, as an offer or as the state of the viewer's watch. */
export async function showUpcoming(ctx: Context, deps: BotDeps, u: Upcoming): Promise<void> {
  let owner: Owner | null = null
  if (ctx.chat?.type === "private") {
    const user = ctx.from ? await findUser(deps.sql, ctx.from.id) : null
    owner = user ? { userId: user.id } : null
  } else if (ctx.chat) owner = { chatId: String(ctx.chat.id) }
  await sendOut(ctx, await cardFor(ctx, deps, u, owner ? await isWatching(deps, owner, u) : false))
}

/**
 * /watch <name> or the watch link: a DM watches for the user, a group (its admin) for the chat. `user` is the
 * sender's row when the caller already has it.
 */
export async function watchUpcomingCommand(
  ctx: Context,
  deps: BotDeps,
  u: Upcoming,
  user?: { user: User; created: boolean },
): Promise<void> {
  if (ctx.chat?.type === "private") {
    const found = user ?? (await ensureUser(deps.sql, ctx.from!.id))
    const r = await startWatch(deps, { userId: found.user.id }, u, found.user)
    if (r === "limit") return void (await ctx.reply(WATCH_LIMIT))
    if (r === "added") await log(deps, ctx, "watch_upcoming", u.slug)
    await sendOut(ctx, await cardFor(ctx, deps, u, true))
    // Action first, then the welcome card, as /start does for deep links.
    if (found.created) await sendWelcome(ctx, found.user.settings)
    return
  }
  if (!(await isAdmin(ctx.api, ctx.chat!.id, ctx.from!.id)))
    return void (await ctx.reply(NOT_ADMIN))
  const r = await startWatch(deps, { chatId: String(ctx.chat!.id) }, u)
  if (r === "limit") return void (await ctx.reply(WATCH_LIMIT))
  if (r === "added") await log(deps, ctx, "watch_upcoming", u.slug)
  await sendOut(ctx, await cardFor(ctx, deps, u, true))
}

/**
 * Redraws the Watch button of the tapped message. The text of a launch that is not live follows the button; a live
 * launch's card keeps its text.
 */
async function restyle(ctx: Context, u: Upcoming, watching: boolean): Promise<void> {
  const msg = ctx.callbackQuery?.message
  const kb = msg?.reply_markup?.inline_keyboard
  if (!msg || !kb) return
  const next = kb.map((row) =>
    row.map(
      (b): InlineKeyboardButton =>
        "callback_data" in b && b.callback_data === watchData(u.slug)
          ? stateBtn({ on: watching, off: "Watch", onText: "Watching" }, b.callback_data)
          : b,
    ),
  )
  const reply_markup = { inline_keyboard: next }
  const html = upcomingHtml(u, watching ? "watching" : "offer")
  const edit = u.liveAt
    ? ctx.editMessageReplyMarkup({ reply_markup })
    : "photo" in msg
      ? ctx.editMessageCaption({ caption: html, parse_mode: "HTML", reply_markup })
      : ctx.editMessageText(html, {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup,
        })
  await edit.catch((err) => {
    if (classify(err).kind !== "not_modified") throw err
  })
}

export function registerUpcomingTaps(bot: Bot, deps: BotDeps): void {
  const pm = bot.chatType("private")
  // Watch / Watching on a launch's card. A tap on an old button never creates a user.
  pm.callbackQuery(/^uw:([a-z0-9_]{1,40})$/, async (ctx) => {
    const user = await findUser(deps.sql, ctx.from.id)
    if (!user) return void (await ctx.answerCallbackQuery({ text: NO_USER, show_alert: true }))
    const u = await getUpcoming(deps.sql, ctx.match[1]!)
    if (!u) return void (await ctx.answerCallbackQuery({ text: NOT_FOUND, show_alert: true }))
    const owner = { userId: user.id }
    const on = !(await isWatching(deps, owner, u))
    if (on) {
      if ((await startWatch(deps, owner, u, user)) === "limit")
        return void (await ctx.answerCallbackQuery({ text: WATCH_LIMIT }))
      await log(deps, ctx, "watch_upcoming", u.slug)
    } else {
      await stopWatch(deps, owner, u)
      await log(deps, ctx, "unwatch_upcoming", u.slug)
    }
    await ctx
      .answerCallbackQuery({ text: on ? popup.watch(u.name) : popup.stop(u.name) })
      .catch(() => {})
    await restyle(ctx, u, on)
  })
  // A launch opened from a list of watches.
  bot.callbackQuery(/^ucd:([a-z0-9_]{1,40})$/, async (ctx) => {
    const u = await getUpcoming(deps.sql, ctx.match[1]!)
    await ctx.answerCallbackQuery().catch(() => {})
    if (!u) return void (await ctx.reply(NOT_FOUND))
    await showUpcoming(ctx, deps, u)
  })
}

export const upcomingLabel = (u: Upcoming) => {
  const c = [...`${u.name}`]
  const name = c.length > 18 ? `${c.slice(0, 17).join("")}…` : u.name
  return `${name} · upcoming`
}
