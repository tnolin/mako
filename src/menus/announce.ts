import type { Bot, Context } from "grammy"
import {
  type Announcement,
  type Audience,
  announcementPayload,
  announcementStats,
  type Counts,
  countRecipients,
  DELETE_WINDOW_S,
  dropDraft,
  getAnnouncement,
  parseAnnouncement,
  queueAnnouncement,
  recentAnnouncements,
  saveDraft,
} from "../announcements"
import { escapeHtml } from "../format"
import { classify } from "../platforms/telegram/errors"
import { createSend } from "../platforms/telegram/send"
import { btn, sleep } from "../platforms/telegram/ui"
import { commandOf } from "../upcoming"
import type { BotDeps } from "./deps"
import { CONFIRM_TTL_S } from "./live"
import { isOperator } from "./upcoming"

/** Between two deletes, which keeps the run under Telegram's overall limit. */
const DELETE_GAP_MS = 50

const nowS = (deps: Pick<BotDeps, "now">) => deps.now?.() ?? Math.floor(Date.now() / 1000)
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

const AUDIENCE_NOUN: Record<Audience, string> = { dm: "DM", groups: "group", channels: "channel" }
function reach(audience: Audience[], counts: Counts): string {
  const parts = audience.map((a) => count(counts[a], AUDIENCE_NOUN[a]))
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`
}

/** Sends the message as a recipient gets it, to the operator. */
async function sendPreview(ctx: Context, deps: BotDeps, a: Announcement): Promise<boolean> {
  const res = await createSend(ctx.api, {
    linksBase: deps.linksBase,
    botUsername: ctx.me.username,
    images: deps.images,
  })({
    id: "0",
    chat_id: String(ctx.chat!.id),
    chat_type: "private",
    thread_id: null,
    alert: "announce",
    token: null,
    card: announcementPayload(a, deps.linksBase),
    attempts: 0,
  })
  if (!res.ok) await ctx.reply(`Telegram refused the message: ${escapeHtml(res.description)}`)
  return res.ok
}

async function announce(ctx: Context, deps: BotDeps, text: string, argsAt: number) {
  const msg = ctx.msg!
  const photo = msg.photo?.at(-1)?.file_id ?? null
  if (msg.caption !== undefined && !photo)
    return void (await ctx.reply("Only a photo can be attached."))
  const parsed = parseAnnouncement(text, msg.entities ?? msg.caption_entities, argsAt, !!photo)
  if (typeof parsed === "string") return void (await ctx.reply(parsed))
  const a = await saveDraft(deps.sql, { ...parsed, imageFileId: photo }, nowS(deps))
  if (!(await sendPreview(ctx, deps, a))) return dropDraft(deps.sql, a.id)
  const counts = await countRecipients(deps.sql, a.audience)
  await ctx.reply(
    `Announcement #${a.id} goes to ${reach(a.audience, counts)}${a.pin ? ", pinned in groups" : ""}.`,
    {
      reply_markup: {
        inline_keyboard: [
          [btn("Send test to me", `ann:test:${a.id}`)],
          [btn("Send", `ann:send:${a.id}`), btn("Cancel", `ann:no:${a.id}`)],
        ],
      },
    },
  )
}

async function listAnnouncements(ctx: Context, deps: BotDeps) {
  const blocks: string[] = []
  for (const a of await recentAnnouncements(deps.sql)) {
    const s = await announcementStats(deps.sql, a)
    const date = a.sentAt!.toISOString().slice(0, 16).replace("T", " ")
    blocks.push(
      [
        `<b>#${a.id}</b> · ${date} UTC · ${a.audience.join(", ")}${a.deletedAt ? " · deleted" : ""}`,
        `${s.sent} sent · ${s.failed} failed · ${s.blocked} blocked${s.queued ? ` · ${s.queued} queued` : ""}`,
        ...(a.buttons.length
          ? [`Taps: ${a.buttons.map((b, i) => `${escapeHtml(b.label)} ${s.taps[i]}`).join(" · ")}`]
          : []),
      ].join("\n"),
    )
  }
  await ctx.reply(blocks.join("\n\n") || "No announcements yet.", { parse_mode: "HTML" })
}

type Sent = { id: string; chatId: string; chatType: string; messageId: string }

/** The messages of an announcement that are still in their chats. */
const delivered = (deps: BotDeps, id: string) => deps.sql<Sent[]>`
  select id::text, chat_id::text as "chatId", chat_type as "chatType", message_id::text as "messageId"
  from bot.deliveries
  where alert = 'announce' and dedupe_key = ${`announce:${id}`} and status = 'sent' and message_id is not null`

/** Why `/unannounce` can't run on this announcement, or null. */
async function undeletable(deps: BotDeps, a: Announcement | null): Promise<string | null> {
  if (!a?.sentAt) return "No sent announcement has that number."
  if (nowS(deps) - a.sentAt.getTime() / 1000 > DELETE_WINDOW_S)
    return `Announcement #${a.id} is too old to delete: Telegram allows it for 48 hours.`
  if (a.deletedAt) {
    const left = await delivered(deps, a.id)
    if (left.length === 0) return `Announcement #${a.id} is already deleted.`
  }
  return null
}

async function unannounce(ctx: Context, deps: BotDeps, args: string) {
  const id = /^\s*#?(\d{1,12})\s*$/.exec(args)?.[1]
  if (!id) return void (await ctx.reply("Send /unannounce <number>. /announcements lists them."))
  const refused = await undeletable(deps, await getAnnouncement(deps.sql, id))
  if (refused) return void (await ctx.reply(refused))
  const n = (await delivered(deps, id)).length
  await ctx.reply(`Delete announcement #${id} from ${count(n, "chat")}?`, {
    reply_markup: {
      inline_keyboard: [[btn("Confirm", `ann:del:${id}`), btn("Cancel", `ann:keep:${id}`)]],
    },
  })
}

/**
 * Deletes one message, unpinning it first. "unreachable" when no later try can reach it: the user blocked MAKO, or
 * the group removed it or moved to a new chat id. "failed" when it is still there and another try may work.
 */
async function remove(
  ctx: Context,
  pin: boolean,
  m: Sent,
): Promise<"deleted" | "unreachable" | "failed"> {
  const chat = Number(m.chatId)
  const message = Number(m.messageId)
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (pin && (m.chatType === "group" || m.chatType === "supergroup"))
        await ctx.api.unpinChatMessage(chat, message).catch(() => {})
      await ctx.api.deleteMessage(chat, message)
      return "deleted"
    } catch (err) {
      const f = classify(err)
      if (["blocked", "removed", "migrated"].includes(f.kind)) return "unreachable"
      if (f.kind !== "retry_after")
        return /message to delete not found/i.test(f.description) ? "deleted" : "failed"
      await sleep((f.retryAfter ?? 5) * 1000)
    }
  }
  return "failed"
}

/**
 * Deletes every delivered message. A message keeps its id until it is gone, so `/unannounce` again takes the ones
 * left over, after a failure or a restart.
 */
async function deleteEverywhere(ctx: Context, deps: BotDeps, a: Announcement) {
  const tried = new Set<string>()
  const n = { deleted: 0, unreachable: 0, failed: 0 }
  // Read again after each pass: a message that was being sent when the run started is found by the next one.
  for (;;) {
    const batch = (await delivered(deps, a.id)).filter((m) => !tried.has(m.id))
    if (batch.length === 0) break
    for (const m of batch) {
      tried.add(m.id)
      const outcome = await remove(ctx, a.pin, m)
      n[outcome]++
      if (outcome !== "failed")
        await deps.sql`update bot.deliveries set message_id = null where id = ${m.id}`
      await sleep(DELETE_GAP_MS)
    }
  }
  await ctx.reply(
    [
      `Deleted from ${count(n.deleted, "chat")}.`,
      n.unreachable ? `${count(n.unreachable, "chat")} can no longer be reached.` : "",
      n.failed ? `${n.failed} could not be deleted; send /unannounce ${a.id} to try again.` : "",
    ]
      .filter(Boolean)
      .join(" "),
  )
}

export function registerAnnounce(bot: Bot, deps: BotDeps): void {
  bot.on(["message:text", "message:caption"], async (ctx, next) => {
    const text = ctx.msg.text ?? ctx.msg.caption
    const c = commandOf(text)
    if (!c || !isOperator(deps, ctx)) return next()
    if (c.cmd === "announce") return announce(ctx, deps, text!, c.argsAt)
    if (c.cmd === "announcements") return listAnnouncements(ctx, deps)
    if (c.cmd === "unannounce") return unannounce(ctx, deps, c.args)
    return next()
  })

  /** Announcements being deleted, so a second Confirm does not start a second run. */
  const deleting = new Set<string>()
  bot.chatType("private").callbackQuery(/^ann:(test|send|no|del|keep):(\d{1,12})$/, async (ctx) => {
    // The operator check again: a forwarded or old button works for nobody else.
    if (!isOperator(deps, ctx)) return void (await ctx.answerCallbackQuery().catch(() => {}))
    const [, action, id] = ctx.match as unknown as [string, string, string]
    const answer = (text?: string) => ctx.answerCallbackQuery(text ? { text } : {}).catch(() => {})
    const clearButtons = () =>
      ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {})
    const a = await getAnnouncement(deps.sql, id)

    if (action === "test") {
      await answer()
      if (a) await sendPreview(ctx, deps, a)
      return
    }
    await clearButtons()
    if (action === "keep") return void (await answer("Kept."))
    if (action === "no") {
      await dropDraft(deps.sql, id)
      return void (await answer("Cancelled."))
    }
    if (action === "send") {
      const counts = await queueAnnouncement(
        deps.sql,
        id,
        deps.linksBase,
        nowS(deps),
        CONFIRM_TTL_S,
      )
      if (!counts || !a) {
        return void (await ctx.answerCallbackQuery({
          text: "This preview expired or was already sent. Send /announce again.",
          show_alert: true,
        }))
      }
      await answer("Sending.")
      await ctx.reply(`Sending announcement #${id} to ${reach(a.audience, counts)}.`)
      return
    }
    await answer()
    const refused = await undeletable(deps, a)
    if (refused) return void (await ctx.reply(refused))
    if (!a) return
    if (deleting.has(id)) return
    deleting.add(id)
    await deps.sql`
      update bot.announcements set deleted_at = coalesce(deleted_at, to_timestamp(${nowS(deps)})) where id = ${id}`
    await deps.sql`
      update bot.deliveries set status = 'skipped', summarized = true
      where alert = 'announce' and dedupe_key = ${`announce:${id}`} and status = 'pending'`
    // Not awaited: grammY handles one update at a time, and a large audience takes minutes.
    void deleteEverywhere(ctx, deps, a)
      .catch(deps.report)
      .finally(() => deleting.delete(id))
  })
}
