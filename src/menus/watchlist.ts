import type { Bot, Context } from "grammy"
import type { InlineKeyboardButton } from "grammy/types"
import { logAction } from "../actions"
import { storeDexToken, type TokenName, tokenNames } from "../dex-tokens"
import type { DexToken } from "../dexscreener"
import { clean, escapeHtml, usd } from "../format"
import { launchOf } from "../history"
import { classify } from "../platforms/telegram/errors"
import { btn, findAddress, isAdmin, type Kb, show, stateBtn } from "../platforms/telegram/ui"
import { chatKind, chatTitle, NOT_ADMIN } from "./alerts"
import { chatCode } from "./chat-code"
import { dm, LOOKUP_UNAVAILABLE, NOT_FOUND, popup, WATCH_LIMIT, WATCH_USAGE } from "./copy"
import type { BotDeps } from "./deps"
import { ensureUser, findUser, NO_USER, type User } from "./users"
import { sendWelcome } from "./welcome"

export const WATCH_CAP = 50

const WATCHED_INTRO =
  "These are all the tokens you are currently watching. If you no longer wish to receive alerts for these, simply click Remove next to each token."
const WATCHED_EMPTY =
  "You're not watching anything yet. Tap Watch on any alert or card to add it here."
const MUTED_INTRO = "I won't send you any alerts about these. Tap Unmute to undo."
const MUTED_EMPTY = "You haven't muted anything."

type Kind = "watch" | "mute"

const cutName = (s: string) => {
  const c = [...s]
  return c.length > 18 ? `${c.slice(0, 17).join("")}…` : s
}
const tickerOf = async (deps: BotDeps, ca: string) =>
  `$${clean((await tokenNames(deps.sql, [ca])).get(ca)?.ticker, 32) || "?"}`

type Watchable = {
  /** `$TICKER`. */
  name: string
  /** On no supported launchpad. */
  dex: boolean
  /** The DexScreener token to store with the watch; absent when it needs no storing. */
  keep?: DexToken
}

/**
 * What a watch of `ca` is a watch of: a launch, a stored token, or one DexScreener knows. A collection's address
 * asks DexScreener nothing.
 */
async function resolveToken(deps: BotDeps, ca: string): Promise<Watchable | null | "unavailable"> {
  const l = await launchOf(deps.sql, ca)
  if (l) return { name: `$${clean(l.p.ticker, 32) || "?"}`, dex: false }
  if (!deps.dex || deps.nft?.()?.get(ca)) return null
  const [stored] = await deps.sql`select 1 from bot.dex_tokens where address = ${ca}`
  if (stored) return { name: await tickerOf(deps, ca), dex: true }
  const t = await deps.dex.lookup(ca)
  if (t === null || t === "unavailable") return t
  return { name: `$${t.ticker}`, dex: true, keep: t }
}

async function has(deps: BotDeps, user: User, kind: Kind, ca: string): Promise<boolean> {
  const r = await deps.sql`
    select 1 from bot.subscriptions where user_id = ${user.id} and kind = ${kind} and target = ${ca}`
  return r.length > 0
}

async function remove(deps: BotDeps, user: User, kind: Kind, ca: string): Promise<boolean> {
  const r = await deps.sql`
    delete from bot.subscriptions where user_id = ${user.id} and kind = ${kind} and target = ${ca} returning 1`
  return r.length > 0
}

/** Watches a token. A token is watched, muted or neither, so this removes the user's mute. */
export async function addWatch(
  deps: BotDeps,
  user: User,
  ca: string,
): Promise<"added" | "exists" | "limit"> {
  if (await has(deps, user, "watch", ca)) return "exists"
  const [n] = await deps.sql<{ n: number }[]>`
    select count(*)::int as n from bot.subscriptions where user_id = ${user.id} and kind = 'watch'`
  if ((n?.n ?? 0) >= WATCH_CAP) return "limit"
  await remove(deps, user, "mute", ca)
  await deps.sql`insert into bot.subscriptions (user_id, kind, target) values (${user.id}, 'watch', ${ca}) on conflict do nothing`
  await logAction(deps.sql, { chatType: "private", action: "watch", token: ca })
  return "added"
}

const dmKb = (ca: string): Kb => [
  [stateBtn({ on: true, off: "Watch", onText: "Watching" }, `w:${ca}`), btn("My alerts", "al:u")],
]

/** Watches a token from /watch or a w_ deep link. Replies with the DM message. */
export async function watchToken(ctx: Context, deps: BotDeps, raw: string): Promise<void> {
  const ca = findAddress(raw)
  if (!ca || !ctx.from) {
    await ctx.reply(WATCH_USAGE)
    return
  }
  const t = await resolveToken(deps, ca)
  if (!t || t === "unavailable") {
    await ctx.reply(t ? LOOKUP_UNAVAILABLE : NOT_FOUND)
    return
  }
  // A typed command or message is a fresh user action, so it may create the user.
  const { user, created } = await ensureUser(deps.sql, ctx.from.id)
  const r = await addWatch(deps, user, ca)
  if (r === "limit") {
    await ctx.reply(WATCH_LIMIT)
    return
  }
  if (t.keep) await storeDexToken(deps.sql, t.keep)
  const added = t.dex ? escapeHtml(dm.watchingDex(t.name)) : dm.watching(t.name, "token")
  await ctx.reply(r === "added" ? added : dm.alreadyWatching(t.name), {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: dmKb(ca) },
  })
  // Action first, then the welcome card, as /start does for deep links.
  if (created) await sendWelcome(ctx, user.settings)
}

/**
 * A group or channel watches a token, up to WATCH_CAP, counted apart from collections.
 * shortcut: the cap is checked before the insert without a lock, so two commands at once can pass 50 by one.
 */
export async function addChatWatch(
  deps: BotDeps,
  chatId: string,
  ca: string,
): Promise<"added" | "exists" | "limit"> {
  const [have] = await deps.sql`
    select 1 from bot.chat_token_watches where chat_id = ${chatId} and target = ${ca}`
  if (have) return "exists"
  const [n] = await deps.sql<{ n: number }[]>`
    select count(*)::int as n from bot.chat_token_watches where chat_id = ${chatId}`
  if ((n?.n ?? 0) >= WATCH_CAP) return "limit"
  await deps.sql`insert into bot.chat_token_watches (chat_id, target) values (${chatId}, ${ca}) on conflict do nothing`
  await logAction(deps.sql, {
    chatType: await chatKind(deps.sql, chatId),
    chatId,
    action: "watch",
    token: ca,
  })
  return "added"
}

/** Replies in the chat, in the topic of the message or tapped message when there is one. */
export const replyHere = (ctx: Context, text: string, html = true) =>
  ctx.reply(text, {
    ...(html ? { parse_mode: "HTML" as const } : {}),
    message_thread_id:
      ctx.msg && "is_topic_message" in ctx.msg && ctx.msg.is_topic_message
        ? ctx.msg.message_thread_id
        : undefined,
  })

/** An admin's /watch in a group: the chat watches the token. */
export async function watchTokenForChat(ctx: Context, deps: BotDeps, ca: string): Promise<void> {
  const t = await resolveToken(deps, ca)
  if (t === "unavailable") return void (await replyHere(ctx, LOOKUP_UNAVAILABLE, false))
  // Without a DexScreener client every address is taken for a launched token.
  if (!t && deps.dex) return void (await replyHere(ctx, NOT_FOUND, false))
  const name = t ? t.name : await tickerOf(deps, ca)
  const r = await addChatWatch(deps, String(ctx.chat!.id), ca)
  if (r === "limit") return void (await replyHere(ctx, WATCH_LIMIT))
  if (t?.keep) await storeDexToken(deps.sql, t.keep)
  const added = t?.dex ? escapeHtml(dm.groupWatchingDex(name)) : dm.groupWatching(name)
  await replyHere(ctx, r === "exists" ? dm.alreadyWatching(name) : added)
}

export type WatchOwner = { userId: string } | { chatId: string }

/**
 * Sets the market cap target on an existing watch row. The direction is fixed now: up when the target is at or
 * above the current market cap, so a target equal to it fires on the next trade at or above it. Returns the target it
 * replaced, or null.
 */
export async function setTarget(
  deps: BotDeps,
  owner: WatchOwner,
  ca: string,
  targetUsd: number,
  nowUsd: number,
): Promise<number | null> {
  const up = targetUsd >= nowUsd
  // One statement: the row lock makes it wait for a delivery that is clearing a fired target, and then read the
  // cleared value, so the reply never names a target that already fired as the one replaced.
  const [old] =
    "userId" in owner
      ? await deps.sql<{ usd: number | null }[]>`
          with old as (
            select user_id, kind, target, target_usd from bot.subscriptions
            where user_id = ${owner.userId} and kind = 'watch' and target = ${ca} for update)
          update bot.subscriptions s
          set target_usd = ${targetUsd}, target_up = ${up}, target_set_usd = ${nowUsd}, target_set_at = now()
          from old where s.user_id = old.user_id and s.kind = old.kind and s.target = old.target
          returning old.target_usd::float8 as usd`
      : await deps.sql<{ usd: number | null }[]>`
          with old as (
            select chat_id, target, target_usd from bot.chat_token_watches
            where chat_id = ${owner.chatId} and target = ${ca} for update)
          update bot.chat_token_watches w
          set target_usd = ${targetUsd}, target_up = ${up}, target_set_usd = ${nowUsd}, target_set_at = now()
          from old where w.chat_id = old.chat_id and w.target = old.target
          returning old.target_usd::float8 as usd`
  return old?.usd ?? null
}

/**
 * A watched list's button: the ticker, or with a market cap target set, the token's name (the ticker without one)
 * and the target.
 */
const watchLabel = (l: TokenName | undefined, target: string | null) => {
  const ticker = `$${clean(l?.ticker, 32) || "?"}`
  if (target === null) return cutName(ticker)
  return `${cutName(clean(l?.name, 64) || ticker)} · ${usd(Number(target))}`
}

/** A group's Watched tokens, shown in an admin's DM (never in the group). Live admin check on every tap. */
async function groupTokensScreen(
  ctx: Context,
  deps: BotDeps,
  chatId: string,
  remove?: string,
): Promise<void> {
  if (!(await isAdmin(ctx.api, chatId, ctx.from!.id))) {
    await ctx.answerCallbackQuery({ text: NOT_ADMIN, show_alert: true }).catch(() => {})
    return
  }
  if (remove) {
    const gone = await deps.sql`
      delete from bot.chat_token_watches where chat_id = ${chatId} and target = ${remove} returning 1`
    if (gone.length > 0)
      await logAction(deps.sql, {
        chatType: await chatKind(deps.sql, chatId),
        chatId,
        action: "unwatch",
        token: remove,
      })
    await ctx
      .answerCallbackQuery({ text: popup.stop(await tickerOf(deps, remove)) })
      .catch(() => {})
  }
  const rows = await deps.sql<{ target: string; usd: string | null }[]>`
    select target, target_usd::text as usd from bot.chat_token_watches
    where chat_id = ${chatId} order by created_at, target`
  const meta = await tokenNames(
    deps.sql,
    rows.map((r) => r.target),
  )
  const title = `<b>Watched tokens for ${escapeHtml(await chatTitle(ctx, chatId))}</b>`
  const back = [btn("Back", `al:${chatId}`)]
  const alerts = [btn("Watched token alerts", `al:${chatId}:tw`)]
  if (rows.length === 0) return show(ctx, `${title}\n${WATCHED_EMPTY}`, [alerts, back])
  await show(ctx, `${title}\n${WATCHED_INTRO}`, [
    ...rows.map((r) => [
      btn(watchLabel(meta.get(r.target), r.usd), `t:${r.target}:y${chatCode(chatId)}`),
      btn("Remove", `gl:${chatId}:t:${r.target}`),
    ]),
    alerts,
    back,
  ])
}

/** Redraws the Watch and Mute buttons of the tapped message from the user's state. */
async function restyle(ctx: Context, ca: string, watching: boolean, muted: boolean): Promise<void> {
  const kb = ctx.callbackQuery?.message?.reply_markup?.inline_keyboard
  if (!kb) return
  const next = kb.map((row) =>
    row.map((b): InlineKeyboardButton => {
      if (!("callback_data" in b)) return b
      if (b.callback_data === `w:${ca}`)
        return stateBtn({ on: watching, off: "Watch", onText: "Watching" }, b.callback_data)
      if (b.callback_data === `m:${ca}`)
        return stateBtn({ on: muted, off: "Mute", onText: "Muted" }, b.callback_data)
      return b
    }),
  )
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: next } }).catch((err) => {
    if (classify(err).kind !== "not_modified") throw err
  })
}

async function listScreen(ctx: Context, deps: BotDeps, user: User, kind: Kind): Promise<void> {
  const rows = await deps.sql<{ target: string; usd: string | null }[]>`
    select target, target_usd::text as usd from bot.subscriptions
    where user_id = ${user.id} and kind = ${kind} order by created_at`
  const meta = await tokenNames(
    deps.sql,
    rows.map((r) => r.target),
  )
  const [title, intro, empty] =
    kind === "watch"
      ? ["Watched tokens", WATCHED_INTRO, WATCHED_EMPTY]
      : ["Muted tokens", MUTED_INTRO, MUTED_EMPTY]
  const tail = [
    ...(kind === "watch" ? [[btn("Watched token alerts", "al:u:tw")]] : []),
    [btn("Back", "al:u")],
  ]
  if (rows.length === 0) return show(ctx, `<b>${title}</b>\n${empty}`, tail)
  await show(ctx, `<b>${title}</b>\n${intro}`, [
    ...rows.map((r) => [
      btn(watchLabel(meta.get(r.target), r.usd), `t:${r.target}:${kind === "watch" ? "wl" : "mu"}`),
      kind === "watch" ? btn("Remove", `wl:rm:${r.target}`) : btn("Unmute", `um:${r.target}`),
    ]),
    ...tail,
  ])
}

/**
 * Watches a token from a button tap. Returns the pop-up that answers it: the watch, or why there is none.
 */
export async function watchByTap(
  deps: BotDeps,
  user: User,
  ca: string,
): Promise<{ text: string; show_alert?: true }> {
  const t = await resolveToken(deps, ca)
  if (t === "unavailable" || (!t && deps.dex))
    return { text: t ? LOOKUP_UNAVAILABLE : NOT_FOUND, show_alert: true }
  const name = t ? t.name : await tickerOf(deps, ca)
  const r = await addWatch(deps, user, ca)
  if (r === "limit") return { text: WATCH_LIMIT }
  if (r === "exists") return { text: popup.alreadyWatching(name) }
  if (t?.keep) await storeDexToken(deps.sql, t.keep)
  return { text: t?.dex ? dm.watchingDex(name) : popup.watch(name) }
}

type Tap = Context & { match: string | RegExpMatchArray }
const addressOf = (ctx: Tap) => (ctx.match as RegExpMatchArray)[1]!

export function registerWatchlist(bot: Bot, deps: BotDeps): void {
  const pm = bot.chatType("private")
  // Taps on buttons never create a user: after Delete my data an old button must not bring the row back.
  const listTap =
    (kind: Kind, change?: (user: User, ca: string) => Promise<string>) => async (ctx: Tap) => {
      const user = await findUser(deps.sql, ctx.from!.id)
      if (!user) return show(ctx, NO_USER)
      if (change) {
        const text = await change(user, addressOf(ctx))
        await ctx.answerCallbackQuery({ text }).catch(() => {})
      }
      await listScreen(ctx, deps, user, kind)
    }
  pm.callbackQuery(/^gl:(-?\d+):t$/, (ctx) => groupTokensScreen(ctx, deps, ctx.match[1]!))
  pm.callbackQuery(/^gl:(-?\d+):t:(0x[0-9a-f]{40})$/, (ctx) =>
    groupTokensScreen(ctx, deps, ctx.match[1]!, ctx.match[2]),
  )
  pm.callbackQuery("wl", listTap("watch"))
  pm.callbackQuery("mu", listTap("mute"))
  pm.callbackQuery(
    /^wl:rm:(0x[0-9a-f]{40})$/,
    listTap("watch", async (user, ca) => {
      if (await remove(deps, user, "watch", ca))
        await logAction(deps.sql, { chatType: "private", action: "unwatch", token: ca })
      return popup.stop(await tickerOf(deps, ca))
    }),
  )
  pm.callbackQuery(
    /^um:(0x[0-9a-f]{40})$/,
    listTap("mute", async (user, ca) => {
      if (await remove(deps, user, "mute", ca))
        await logAction(deps.sql, { chatType: "private", action: "unmute", token: ca })
      return popup.unmute(await tickerOf(deps, ca))
    }),
  )
  // The tapped message is an alert or a card, so a missing user is answered without editing it.
  const flip = (kind: Kind) => async (ctx: Tap) => {
    const user = await findUser(deps.sql, ctx.from!.id)
    if (!user) return void (await ctx.answerCallbackQuery({ text: NO_USER, show_alert: true }))
    const ca = addressOf(ctx)
    let name = await tickerOf(deps, ca)
    let text: string
    if (kind === "watch") {
      if (await remove(deps, user, "watch", ca)) {
        await logAction(deps.sql, { chatType: "private", action: "unwatch", token: ca })
        text = popup.stop(name)
      } else {
        const answer = await watchByTap(deps, user, ca)
        // A refusal leaves the tapped buttons as they are.
        if (answer.show_alert || answer.text === WATCH_LIMIT)
          return void (await ctx.answerCallbackQuery(answer))
        text = answer.text
      }
    } else if (await remove(deps, user, "mute", ca)) {
      await logAction(deps.sql, { chatType: "private", action: "unmute", token: ca })
      text = popup.unmute(name)
    } else {
      // A mute doesn't depend on DexScreener: without an answer the list shows the token as `$?`.
      const t = await resolveToken(deps, ca)
      const wasWatching = await remove(deps, user, "watch", ca)
      await deps.sql`insert into bot.subscriptions (user_id, kind, target) values (${user.id}, 'mute', ${ca}) on conflict do nothing`
      if (t && t !== "unavailable") {
        if (t.keep) await storeDexToken(deps.sql, t.keep)
        name = t.name
      }
      await logAction(deps.sql, { chatType: "private", action: "mute", token: ca })
      text = wasWatching ? popup.muteUnwatched(name) : popup.mute(name)
    }
    await ctx.answerCallbackQuery({ text }).catch(() => {})
    await restyle(ctx, ca, await has(deps, user, "watch", ca), await has(deps, user, "mute", ca))
  }
  pm.callbackQuery(/^w:(0x[0-9a-f]{40})$/, flip("watch"))
  pm.callbackQuery(/^m:(0x[0-9a-f]{40})$/, flip("mute"))
}
