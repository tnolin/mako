import { randomBytes } from "node:crypto"
import type { Bot, Context } from "grammy"
import { logAction } from "../actions"
import type { ChainReader, Inspected } from "../chain"
import { clean, escapeHtml } from "../format"
import { btn } from "../platforms/telegram/ui"
import { commandOf, getUpcoming, slugOf, xHandle, xUrl } from "../upcoming"
import { confirmLaunch, recipientCounts } from "../upcoming-live"
import type { Names } from "../verified"
import type { BotDeps } from "./deps"
import { isOperator } from "./upcoming"

/** A preview waits this long for its tap. */
export const CONFIRM_TTL_S = 600
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const USAGE = "Send /live <name> <announcement link> <address> [second address]."
const CHAIN_DOWN = "I can't read the chain right now. Try again in a minute."

type Pending = {
  slug: string
  announcementUrl: string
  token: string | null
  nft: string | null
  names: Record<string, Names>
  at: number
}
type Found = { address: string; name: string; symbol: string }
type Resolved = { token: Found | null; nft: Found | null }

const nowS = (deps: Pick<BotDeps, "now">) => deps.now?.() ?? Math.floor(Date.now() / 1000)
const text = (s: string) => escapeHtml(clean(s, 40))

/**
 * The addresses the operator gave, as a token and an NFT, read over RPC. One address of a DN404 pair is enough:
 * it names the other half. A string is the reason for refusing.
 */
async function resolveAddresses(chain: ChainReader, given: string[]): Promise<string | Resolved> {
  const read: { address: string; i: Inspected }[] = []
  for (const address of given) {
    let i: Inspected
    try {
      i = await chain.inspect(address)
    } catch {
      return CHAIN_DOWN
    }
    if (i.kind === "none") return `${address} has no contract code.`
    if (i.kind === "other") return `${address} is neither a token nor an NFT.`
    read.push({ address, i })
  }
  const tokens = read.filter((r) => r.i.kind === "token")
  const nfts = read.filter((r) => r.i.kind === "nft")
  if (tokens.length > 1 || nfts.length > 1) return "Send one token and one NFT at most."
  let token = tokens[0] ?? null
  let nft = nfts[0] ?? null
  const otherHalf = (r: { i: Inspected } | null) =>
    r?.i.kind === "token" ? r.i.nft : r?.i.kind === "nft" ? r.i.token : null
  if (token && nft) {
    const a = otherHalf(token)
    const b = otherHalf(nft)
    if ((a && a !== nft.address) || (b && b !== token.address))
      return "Those two addresses are not a pair."
  } else {
    const other = otherHalf(token ?? nft)
    if (other) {
      let i: Inspected
      try {
        i = await chain.inspect(other)
      } catch {
        return CHAIN_DOWN
      }
      if (i.kind === "token" && !token) token = { address: other, i }
      else if (i.kind === "nft" && !nft) nft = { address: other, i }
    }
  }
  const found = (r: { address: string; i: Inspected } | null): Found | null =>
    r && (r.i.kind === "token" || r.i.kind === "nft")
      ? { address: r.address, name: r.i.name, symbol: r.i.symbol }
      : null
  return { token: found(token), nft: found(nft) }
}

async function liveCommand(
  ctx: Context,
  deps: BotDeps,
  args: string,
  pending: Map<string, Pending>,
): Promise<void> {
  const words = args.trim().split(/\s+/).filter(Boolean)
  const i = words.findIndex((w) => /^https?:\/\//i.test(w))
  if (i < 1) return void (await ctx.reply(USAGE))
  const u = await getUpcoming(deps.sql, slugOf(words.slice(0, i).join(" ")))
  if (!u) return void (await ctx.reply("No upcoming launch has that name."))
  const announcement = xUrl(words[i]!)
  if (!announcement)
    return void (await ctx.reply("The announcement link must be an https link on x.com."))
  const given = words.slice(i + 1)
  if (given.length < 1 || given.length > 2 || !given.every((a) => ADDRESS.test(a)))
    return void (await ctx.reply(USAGE))
  if (!deps.chain) return void (await ctx.reply(CHAIN_DOWN))
  const r = await resolveAddresses(deps.chain, [...new Set(given.map((a) => a.toLowerCase()))])
  if (typeof r === "string") return void (await ctx.reply(r))
  const { users, groups } = await recipientCounts(deps.sql, u.slug)
  const id = randomBytes(5).toString("hex")
  pending.set(id, {
    slug: u.slug,
    announcementUrl: announcement,
    token: r.token?.address ?? null,
    nft: r.nft?.address ?? null,
    names: Object.fromEntries(
      [r.token, r.nft]
        .filter((f) => f !== null)
        .map((f) => [
          f.address,
          { name: clean(f.name, 64) || null, ticker: clean(f.symbol, 32) || null },
        ]),
    ),
    at: nowS(deps),
  })
  const handle = xHandle(announcement)
  const html = [
    `<b>${u.liveAt ? "Correct" : "Confirm"} ${escapeHtml(u.name)}?</b>`,
    `Announcement: <a href="${escapeHtml(announcement)}">${handle ? `@${escapeHtml(handle)}'s post` : "post"}</a>`,
    "",
    ...(r.token
      ? [
          `Token · ${text(r.token.name)} · $${text(r.token.symbol)}\n<code>${r.token.address}</code>`,
        ]
      : []),
    ...(r.nft
      ? [`NFT · ${text(r.nft.name)} · ${text(r.nft.symbol)}\n<code>${r.nft.address}</code>`]
      : []),
    "",
    `This goes to ${users} user${users === 1 ? "" : "s"} and ${groups} group${groups === 1 ? "" : "s"}.`,
  ].join("\n")
  await ctx.reply(html, {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: {
      inline_keyboard: [[btn("Confirm", `ul:ok:${id}`), btn("Cancel", `ul:no:${id}`)]],
    },
  })
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

export function registerLive(bot: Bot, deps: BotDeps): void {
  // shortcut: a preview waiting for its tap is kept in memory, so a restart forgets it and the operator sends
  // /live again. Upgrade path: store it in bot.state.
  const pending = new Map<string, Pending>()
  bot.on(["message:text", "message:caption"], async (ctx, next) => {
    const c = commandOf(ctx.msg.text ?? ctx.msg.caption)
    if (c?.cmd !== "live" || !isOperator(deps, ctx)) return next()
    return liveCommand(ctx, deps, c.args, pending)
  })
  bot.chatType("private").callbackQuery(/^ul:(ok|no):([0-9a-f]{10})$/, async (ctx) => {
    // The operator check again: a forwarded or old button works for nobody else.
    if (!isOperator(deps, ctx)) return void (await ctx.answerCallbackQuery().catch(() => {}))
    const id = ctx.match[2]!
    const p = pending.get(id)
    if (!p || nowS(deps) - p.at > CONFIRM_TTL_S) {
      pending.delete(id)
      return void (await ctx.answerCallbackQuery({
        text: "This confirmation expired. Send /live again.",
        show_alert: true,
      }))
    }
    // Taken out before anything is sent, so a second tap finds nothing.
    pending.delete(id)
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {})
    if (ctx.match[1] === "no") return void (await ctx.answerCallbackQuery({ text: "Cancelled." }))
    const done = await confirmLaunch(deps, ctx.me.username, p)
    if (done.result === "queued")
      await logAction(deps.sql, { chatType: "private", action: "upcoming_live", token: p.slug })
    const reply =
      done.result === "queued"
        ? `${done.corrected ? "Corrected" : "Confirmed"}. Sent to ${count(done.users, "user")} and ${count(done.groups, "group")}.`
        : done.result === "same"
          ? "Nothing changed: those addresses are already stored."
          : "That launch is gone."
    await ctx.answerCallbackQuery({ text: reply }).catch(() => {})
    await ctx.reply(reply)
  })
}
