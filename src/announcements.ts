import type postgres from "postgres"
import type { Payload } from "./cards/card"
import type { Sql } from "./db"
import { escapeHtml } from "./format"
import { withReferral } from "./launchpads"
import { PRIORITY } from "./settings"
import { httpsUrl } from "./upcoming"

export const AUDIENCES = ["dm", "groups", "channels"] as const
export type Audience = (typeof AUDIENCES)[number]
export type LinkButton = { label: string; url: string }
export type Parsed = { audience: Audience[]; pin: boolean; html: string; buttons: LinkButton[] }

/** Telegram's limits on the visible text of a message and of a photo caption. */
export const TEXT_MAX = 4096
export const CAPTION_MAX = 1024
export const LABEL_MAX = 24
/** How long after it was sent an announcement can be deleted: Telegram's limit for a bot's messages. */
export const DELETE_WINDOW_S = 48 * 3600
export const USAGE =
  "Send /announce <dm|groups|channels|all> [pin], with the message on the lines after the first."

type Entity = { type: string; offset: number; length: number; url?: string }

const TAGS: Record<string, string> = { bold: "b", italic: "i", underline: "u" }

/**
 * `text` between `from` and `to` as HTML with its bold, italic, underline, code and link entities; everything else
 * is escaped. Every link, bare or inline, carries the referral code of its platform. Tags are closed and reopened at every entity boundary, so overlapping entities stay well formed.
 */
export function announcementHtml(
  text: string,
  entities: Entity[] | undefined,
  from: number,
  to: number,
): string {
  const kept = (entities ?? []).filter(
    (e) =>
      e.type in TAGS || e.type === "code" || e.type === "url" || (e.type === "text_link" && e.url),
  )
  const cuts = [...new Set([from, to, ...kept.flatMap((e) => [e.offset, e.offset + e.length])])]
    .filter((c) => c >= from && c <= to)
    .sort((a, b) => a - b)
  let html = ""
  for (let i = 0; i + 1 < cuts.length; i++) {
    const [a, b] = [cuts[i]!, cuts[i + 1]!]
    const on = kept.filter((e) => e.offset <= a && e.offset + e.length >= b)
    let part = escapeHtml(text.slice(a, b))
    // Telegram allows no other formatting inside code.
    if (on.some((e) => e.type === "code")) part = `<code>${part}</code>`
    else {
      for (const [type, tag] of Object.entries(TAGS).reverse())
        if (on.some((e) => e.type === type)) part = `<${tag}>${part}</${tag}>`
      const link = on.find((e) => e.type === "text_link" || e.type === "url")
      // A bare link is its own target, and may be typed without a scheme.
      let url = link?.url
      if (link?.type === "url") {
        url = text.slice(link.offset, link.offset + link.length)
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`
      }
      if (url)
        part = `<a href="${escapeHtml(withReferral(url)).replaceAll('"', "&quot;")}">${part}</a>`
    }
    html += part
  }
  return html
}

const BUTTON_LINE = /^button:/i

/** Reads `/announce`. A string is the reason for refusing. */
export function parseAnnouncement(
  text: string,
  entities: Entity[] | undefined,
  argsAt: number,
  photo: boolean,
): Parsed | string {
  const nl = text.indexOf("\n", argsAt)
  const words = text
    .slice(argsAt, nl < 0 ? text.length : nl)
    .trim()
    .toLowerCase()
    .split(/\s+/)
  const [list = "", option, ...more] = words
  const asked = list.split(",")
  if (!asked.every((w) => w === "all" || (AUDIENCES as readonly string[]).includes(w))) return USAGE
  if ((option !== undefined && option !== "pin") || more.length > 0) return USAGE
  const audience = AUDIENCES.filter((a) => asked.includes("all") || asked.includes(a))

  const body = nl < 0 ? "" : text.slice(nl + 1)
  const lines = body.trimEnd().split("\n")
  const buttons: LinkButton[] = []
  while (lines.length > 0) {
    const line = lines.at(-1)!.trim()
    if (line !== "" && !BUTTON_LINE.test(line)) break
    lines.pop()
    if (line === "") continue
    const m = /^button:([^|]*)\|\s*(\S+)$/i.exec(line)
    const label = m?.[1]?.trim()
    if (!m || !label) return "A button line reads: button: <label> | <https link>"
    if ([...label].length > LABEL_MAX) return `A button label is at most ${LABEL_MAX} characters.`
    const url = httpsUrl(m[2]!)
    if (!url) return "A button link must be an https link."
    buttons.unshift({ label, url })
  }
  if (buttons.length > 2) return "At most 2 buttons."

  const kept = lines.join("\n")
  const plain = kept.trim()
  if (plain === "" && !photo) return USAGE
  const max = photo ? CAPTION_MAX : TEXT_MAX
  if ([...plain].length > max)
    return `The message is at most ${max} characters${photo ? " with a photo" : ""}.`
  const from = nl + 1 + (kept.length - kept.trimStart().length)
  return {
    audience,
    pin: option === "pin",
    html: plain === "" ? "" : announcementHtml(text, entities, from, from + plain.length),
    buttons,
  }
}

export type Announcement = {
  id: string
  html: string
  imageFileId: string | null
  buttons: LinkButton[]
  audience: Audience[]
  pin: boolean
  sentAt: Date | null
  deletedAt: Date | null
}

type Row = {
  id: string
  html: string
  image_file_id: string | null
  buttons: LinkButton[]
  audience: Audience[]
  pin: boolean
  sent_at: Date | null
  deleted_at: Date | null
}
const toAnnouncement = (r: Row): Announcement => ({
  id: r.id,
  html: r.html,
  imageFileId: r.image_file_id,
  buttons: r.buttons,
  audience: r.audience,
  pin: r.pin,
  sentAt: r.sent_at,
  deletedAt: r.deleted_at,
})

/** Stores a preview. `nowS` starts the time in which it can be sent. */
export async function saveDraft(
  sql: Sql,
  a: Parsed & { imageFileId: string | null },
  nowS: number,
): Promise<Announcement> {
  const [r] = await sql<Row[]>`
    insert into bot.announcements (html, image_file_id, buttons, audience, pin, created_at)
    values (${a.html}, ${a.imageFileId}, ${sql.json(a.buttons)}, ${a.audience}, ${a.pin}, to_timestamp(${nowS}))
    returning *`
  return toAnnouncement(r!)
}

export async function getAnnouncement(sql: Sql, id: string): Promise<Announcement | null> {
  const [r] = await sql<Row[]>`select * from bot.announcements where id = ${id}`
  return r ? toAnnouncement(r) : null
}

export async function dropDraft(sql: Sql, id: string): Promise<void> {
  await sql`delete from bot.announcements where id = ${id} and sent_at is null`
}

/** The last announcements that were sent, newest first. */
export async function recentAnnouncements(sql: Sql, limit = 10): Promise<Announcement[]> {
  const rows = await sql<Row[]>`
    select * from bot.announcements where sent_at is not null order by id desc limit ${limit}`
  return rows.map(toAnnouncement)
}

/** The queued message. A button opens its short link, which counts the tap. */
export function announcementPayload(a: Announcement, linksBase: string): Payload {
  const buttons = a.buttons.length
    ? [a.buttons.map((b, i) => ({ text: b.label, url: `${linksBase}/a/${a.id}/${i + 1}` }))]
    : undefined
  const common = {
    html: a.html,
    announce: { pin: a.pin },
    ...(buttons ? { buttons } : {}),
  }
  return a.imageFileId
    ? { type: "photo", image: { fileId: a.imageFileId }, ...common }
    : { type: "text", ...common }
}

/**
 * Every chat an announcement reaches: users who haven't blocked MAKO, and groups and channels where alerts are on.
 * Chats that turned announcements off are left out.
 */
const recipients = (sql: Sql, audience: Audience[]) => sql`
  select platform_user_id as chat_id, 'private' as chat_type, 'dm' as audience
  from bot.users
  where platform = 'telegram' and blocked_at is null and 'dm' = any(${audience})
    and coalesce(settings->>'announcements', 'true') <> 'false'
  union all
  select chat_id, kind, case kind when 'channel' then 'channels' else 'groups' end
  from bot.chats
  where platform = 'telegram' and active and removed_at is null
    and case kind when 'channel' then 'channels' else 'groups' end = any(${audience})
    and coalesce(settings->>'announcements', 'true') <> 'false'`

export type Counts = Record<Audience, number>
const toCounts = (rows: { audience: Audience; n: number }[]): Counts => ({
  dm: 0,
  groups: 0,
  channels: 0,
  ...Object.fromEntries(rows.map((r) => [r.audience, r.n])),
})

export async function countRecipients(sql: Sql, audience: Audience[]): Promise<Counts> {
  return toCounts(
    await sql<{ audience: Audience; n: number }[]>`
      select audience, count(*)::int as n from (${recipients(sql, audience)}) r group by audience`,
  )
}

/**
 * Marks the preview sent and queues one message per chat, in one transaction, so a second tap or a restart queues
 * nothing more. Null when the preview is older than `ttlS`, was already sent or was cancelled.
 */
export async function queueAnnouncement(
  sql: Sql,
  id: string,
  linksBase: string,
  nowS: number,
  ttlS: number,
): Promise<Counts | null> {
  return sql.begin(async (tx) => {
    const [r] = await tx<Row[]>`
      update bot.announcements set sent_at = to_timestamp(${nowS})
      where id = ${id} and sent_at is null and created_at >= to_timestamp(${nowS - ttlS})
      returning *`
    if (!r) return null
    const a = toAnnouncement(r)
    const card = announcementPayload(a, linksBase) as unknown as postgres.JSONValue
    const t = tx as unknown as Sql
    const rows = await tx<{ audience: Audience; n: number }[]>`
      with r as (${recipients(t, a.audience)}), ins as (
        insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card)
        select chat_id, chat_type, 'announce', ${`announce:${a.id}`}, ${PRIORITY.announce}, now(), ${t.json(card)}
        from r
        on conflict (chat_id, dedupe_key) do nothing)
      select audience, count(*)::int as n from r group by audience`
    return toCounts(rows)
  })
}

export type Stats = {
  sent: number
  failed: number
  blocked: number
  queued: number
  taps: number[]
}

/** What happened to an announcement's messages, and the taps on each button. */
// shortcut: read from bot.deliveries and bot.user_actions, which keep 90 days. Past that an old announcement shows
// zeros; upgrade path: store the totals on bot.announcements before retention removes the rows.
export async function announcementStats(sql: Sql, a: Announcement): Promise<Stats> {
  const [d] = await sql<{ sent: number; failed: number; blocked: number; queued: number }[]>`
    select
      count(*) filter (where status = 'sent')::int as sent,
      count(*) filter (where status = 'failed' or error ~ '^(removed|rights|topic):')::int as failed,
      count(*) filter (where error ~ '^blocked:')::int as blocked,
      count(*) filter (where status = 'pending')::int as queued
    from bot.deliveries where alert = 'announce' and dedupe_key = ${`announce:${a.id}`}`
  const taps = await sql<{ b: number; n: number }[]>`
    select (params->>'b')::int as b, count(*)::int as n from bot.user_actions
    where action = 'announce_click' and token = ${a.id} group by 1`
  return { ...d!, taps: a.buttons.map((_, i) => taps.find((t) => t.b === i + 1)?.n ?? 0) }
}

/**
 * Where an announcement's button leads, or null. A button never changes, so a link once read stays in memory and the
 * database is read once per announcement.
 */
export function buttonTargets(
  sql: Sql,
  env: Record<string, string | undefined> = process.env,
): (id: string, n: number) => Promise<string | null> {
  const known = new Map<string, LinkButton[]>()
  return async (id, n) => {
    let buttons = known.get(id)
    if (!buttons) {
      buttons = (await getAnnouncement(sql, id))?.buttons
      if (!buttons) return null
      known.set(id, buttons)
    }
    const url = buttons[n - 1]?.url
    return url ? withReferral(url, env) : null
  }
}
