import type { Bot } from "grammy"
import { logAction } from "../actions"
import { show } from "../platforms/telegram/ui"
import { allOff, TOKEN_PATTERN, type TokenAlert } from "../settings"
import { getUpcoming } from "../upcoming"
import { openChatSettings } from "./alerts"
import { NOT_FOUND } from "./copy"
import type { BotDeps } from "./deps"
import { showMenu } from "./main"
import { nftCommand } from "./nft"
import { sendTokenCard } from "./token"
import { watchUpcomingCommand } from "./upcoming"
import { ensureUser, findUser, NO_USER, saveUserSettings } from "./users"
import { nftDeepLink } from "./watches"
import { watchToken } from "./watchlist"
import { sendWelcome, welcomeKb, welcomeText } from "./welcome"

/** Analytics source for /start: a kind letter for our own links, a plain campaign tag, never free text or ids. */
export function startSource(payload: string): string {
  if (!payload) return "none"
  const kind = /^(wn|rn|[wtsun])_/.exec(payload)?.[1]
  if (kind) return kind
  // A bare address or chat id is an identifier, not a campaign tag.
  if (/^0x[0-9a-fA-F]{40}$/.test(payload) || /^-?\d+$/.test(payload)) return "other"
  return /^[A-Za-z0-9_-]{1,64}$/.test(payload) ? payload : "other"
}

export function registerStart(bot: Bot, deps: BotDeps): void {
  const pm = bot.chatType("private")
  pm.command("start", async (ctx) => {
    const payload = ctx.match.trim()
    const { user, created } = await ensureUser(deps.sql, ctx.from.id)
    await logAction(deps.sql, {
      chatType: "private",
      action: "start",
      params: { source: startSource(payload) },
    })
    if (payload.startsWith("w_")) await watchToken(ctx, deps, payload.slice(2))
    else if (payload.startsWith("t_"))
      // The card can arrive after this handler returns, so the welcome is sent from it.
      return sendTokenCard(ctx, deps, payload.slice(2), async () => {
        if (created) await sendWelcome(ctx, user.settings)
      })
    else if (payload.startsWith("n_")) {
      if (/^n_0x[0-9a-fA-F]{40}$/.test(payload))
        await nftCommand(ctx, deps, payload.slice(2).toLowerCase())
      else await ctx.reply(NOT_FOUND)
    } else if (payload.startsWith("s_")) await openChatSettings(ctx, deps, payload.slice(2))
    else if (/^u_[a-z0-9_]{1,40}$/.test(payload)) {
      const u = await getUpcoming(deps.sql, payload.slice(2))
      if (u) await watchUpcomingCommand(ctx, deps, u, { user, created: false })
      else await ctx.reply(NOT_FOUND)
    } else if (/^(wn|rn)_0x[0-9a-fA-F]{40}$/.test(payload))
      await nftDeepLink(
        ctx,
        deps,
        user,
        payload.slice(0, 2) as "wn" | "rn",
        payload.slice(3).toLowerCase(),
      )
    const deepLink = /^(wn|rn|[wtsun])_/.test(payload)
    // A new user gets the menu, then the alert picker. A deep link already answered with its own screen.
    if (!deepLink) await showMenu(ctx)
    if (created) await sendWelcome(ctx, user.settings)
  })
  pm.callbackQuery(new RegExp(`^ob:(${TOKEN_PATTERN})$`), async (ctx) => {
    const user = await findUser(deps.sql, ctx.from.id)
    if (!user) return show(ctx, NO_USER)
    const a = ctx.match[1] as TokenAlert
    user.settings.alerts[a].on = !user.settings.alerts[a].on
    await saveUserSettings(deps.sql, user.id, user.settings)
    await show(ctx, welcomeText(), welcomeKb(user.settings))
  })
  pm.callbackQuery("ob:off", async (ctx) => {
    const user = await findUser(deps.sql, ctx.from.id)
    if (!user) return show(ctx, NO_USER)
    const s = allOff(user.settings)
    await saveUserSettings(deps.sql, user.id, s)
    await logAction(deps.sql, {
      chatType: "private",
      action: "preset",
      params: { choice: "all_off" },
    })
    await show(ctx, welcomeText(), welcomeKb(s))
  })
  pm.callbackQuery("ob:done", async (ctx) => {
    await logAction(deps.sql, { chatType: "private", action: "preset", params: { choice: "done" } })
    await showMenu(ctx)
  })
}
