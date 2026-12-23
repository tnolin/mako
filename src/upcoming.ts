import type { Sql } from "./db"
import { clean } from "./format"

/** First path parts the redirect server already serves; a launch whose slug is one of them is refused. */
export const RESERVED_SLUGS = ["t", "n", "p", "a", "inkypump"]
export const SLUG_MAX = 40
export const DESCRIPTION_MAX = 300
export const NAME_MAX = 60

/** Lowercase letters and digits of the name, groups joined with `_`, at most 40 characters. */
export function slugOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/_+$/, "")
}

/** The letters and digits of a typed name, for comparing it with a launch's slug: case, spaces and punctuation drop out. */
export const nameKey = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "")

/** Whether alerts of this token or collection are held: `names` are its name, ticker and symbols. */
export type UpcomingHold = (target: string, names: (string | null | undefined)[]) => boolean

/**
 * Holds every token and collection with a name that contains the name of a launch in bot.upcoming, so copies of an
 * announced launch are not alerted. The confirmed addresses of a live launch are never held. Read once per batch.
 */
export async function upcomingHold(sql: Sql): Promise<UpcomingHold> {
  const rows = await sql<{ name: string; token: string | null; nft: string | null }[]>`
    select name, token, nft from bot.upcoming`
  const keys = rows.map((r) => nameKey(r.name)).filter((k) => k !== "")
  const confirmed = new Set(rows.flatMap((r) => [r.token, r.nft]))
  return (target, names) =>
    !confirmed.has(target) &&
    names.some((n) => {
      const key = nameKey(n ?? "")
      return keys.some((k) => key.includes(k))
    })
}

/** An `https` URL on `x.com` or `www.x.com`, or null. */
export function xUrl(raw: string): string | null {
  const u = httpsUrl(raw)
  if (!u) return null
  const host = new URL(u).hostname
  return host === "x.com" || host === "www.x.com" ? u : null
}

/** An `https` URL without credentials, or null. */
export function httpsUrl(raw: string): string | null {
  try {
    const u = new URL(raw)
    if (u.protocol !== "https:" || u.username || u.password) return null
    return u.href.length <= 500 ? u.href : null
  } catch {
    return null
  }
}

/** The X account in a post or profile link: its first path part, when that is a valid handle. */
export function xHandle(url: string): string | null {
  const h = new URL(url).pathname.split("/")[1]
  return h && /^[A-Za-z0-9_]{1,15}$/.test(h) ? h : null
}

export type UpcomingInput = {
  name: string
  x: string
  website: string | null
  /** The lines after the first, as the operator wrote them. */
  rest: string
}

/** `<name words> <X link> [website]`; the name ends at the first link. A string is the reason for refusing. */
export function parseUpcomingLine(
  first: string,
): { name: string; x: string; website: string | null } | string {
  const words = first.trim().split(/\s+/).filter(Boolean)
  const i = words.findIndex((w) => /^https?:\/\//i.test(w))
  if (i < 0) return "Send /upcoming <name> <X link> [website]."
  const name = clean(words.slice(0, i).join(" "), NAME_MAX)
  if (!name) return "Send /upcoming <name> <X link> [website]."
  const slug = slugOf(name)
  if (!slug) return "The name needs letters or digits."
  if (RESERVED_SLUGS.includes(slug)) return "That name cannot be used. Pick another."
  const x = xUrl(words[i]!)
  if (!x) return "The X link must be an https link on x.com."
  const extra = words.slice(i + 1)
  if (extra.length > 1) return "Send at most one website after the X link."
  const website = extra[0] ? httpsUrl(extra[0]) : null
  if (extra[0] && !website) return "The website must be an https link."
  return { name, x, website }
}

export type Upcoming = {
  slug: string
  name: string
  description: string | null
  imageFileId: string | null
  xUrl: string
  website: string | null
  announcementUrl: string | null
  token: string | null
  nft: string | null
  liveAt: Date | null
}

type Row = {
  slug: string
  name: string
  description: string | null
  image_file_id: string | null
  x_url: string
  website: string | null
  announcement_url: string | null
  token: string | null
  nft: string | null
  live_at: Date | null
}
const COLS = `slug, name, description, image_file_id, x_url, website, announcement_url, token, nft, live_at`
const toUpcoming = (r: Row): Upcoming => ({
  slug: r.slug,
  name: r.name,
  description: r.description,
  imageFileId: r.image_file_id,
  xUrl: r.x_url,
  website: r.website,
  announcementUrl: r.announcement_url,
  token: r.token,
  nft: r.nft,
  liveAt: r.live_at,
})

/** Adds the launch or updates it. A new photo replaces the image; without one the stored image stays. */
export async function saveUpcoming(
  sql: Sql,
  u: {
    slug: string
    name: string
    description: string | null
    imageFileId: string | null
    x: string
    website: string | null
  },
): Promise<"added" | "updated"> {
  const [r] = await sql<{ added: boolean }[]>`
    insert into bot.upcoming (slug, name, description, image_file_id, x_url, website)
    values (${u.slug}, ${u.name}, ${u.description}, ${u.imageFileId}, ${u.x}, ${u.website})
    on conflict (slug) do update set name = excluded.name, description = excluded.description,
      image_file_id = coalesce(excluded.image_file_id, bot.upcoming.image_file_id),
      x_url = excluded.x_url, website = excluded.website
    returning (xmax = 0) as added`
  return r!.added ? "added" : "updated"
}

export async function getUpcoming(sql: Sql, slug: string): Promise<Upcoming | null> {
  const [r] = await sql<Row[]>`select ${sql.unsafe(COLS)} from bot.upcoming where slug = ${slug}`
  return r ? toUpcoming(r) : null
}

type Entity = { type: string; offset: number; length: number }

/**
 * The description: the text from `start`, trimmed, with Telegram's bold entities kept as `<b>` and everything else
 * escaped. Null when it is empty; a string when it is over the limit.
 */
export function descriptionHtml(
  text: string,
  entities: Entity[] | undefined,
  start: number,
): { html: string | null } | string {
  const from = start + (text.slice(start).length - text.slice(start).trimStart().length)
  const to = from + text.slice(from).trimEnd().length
  const plain = text.slice(from, to)
  if (plain === "") return { html: null }
  if ([...plain].length > DESCRIPTION_MAX)
    return `The description is at most ${DESCRIPTION_MAX} characters.`
  const esc = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  const bold = (entities ?? [])
    .filter((e) => e.type === "bold")
    .map((e) => [Math.max(e.offset, from), Math.min(e.offset + e.length, to)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0])
  let html = ""
  let at = from
  for (const [a, b] of bold) {
    if (a < at) continue
    html += esc(text.slice(at, a))
    html += `<b>${esc(text.slice(a, b))}</b>`
    at = b
  }
  return { html: html + esc(text.slice(at, to)) }
}

/** `/<command>` at the start of a text or caption, with the rest of the text. */
export function commandOf(
  text: string | undefined,
): { cmd: string; args: string; argsAt: number } | null {
  const m = text ? /^\/([a-z]+)(?:@\w+)?(?=\s|$)/i.exec(text) : null
  return m
    ? { cmd: m[1]!.toLowerCase(), args: text!.slice(m[0].length), argsAt: m[0].length }
    : null
}

/** Who watches: a user (bot.users.id) or a chat (Telegram chat id). */
export type Owner = { userId: string } | { chatId: string }
const ids = (o: Owner) => ({
  userId: "userId" in o ? o.userId : null,
  chatId: "chatId" in o ? o.chatId : null,
})
const whereOwner = (sql: Sql, o: Owner) =>
  "userId" in o ? sql`user_id = ${o.userId}` : sql`chat_id = ${o.chatId}`

/** The launch whose name is the typed text, ignoring case, spaces and punctuation. */
export async function findUpcomingByName(sql: Sql, text: string): Promise<Upcoming | null> {
  const key = nameKey(text)
  if (key === "" || text.trim().startsWith("$")) return null
  const [r] = await sql<Row[]>`
    select ${sql.unsafe(COLS)} from bot.upcoming where replace(slug, '_', '') = ${key}`
  return r ? toUpcoming(r) : null
}

/** Watches a launch that has no address yet. Counts toward the 50 watched NFTs. */
export async function watchUpcoming(
  sql: Sql,
  owner: Owner,
  slug: string,
  cap: number,
): Promise<"added" | "exists" | "limit"> {
  return sql.begin(async (tx) => {
    const [have] = await tx`
      select 1 from bot.upcoming_watches where slug = ${slug} and ${whereOwner(sql, owner)}`
    if (have) return "exists"
    const [n] = await tx<{ n: number }[]>`
      select (
        (select count(*) from bot.nft_watches where ${whereOwner(sql, owner)}) +
        (select count(*) from bot.upcoming_watches w join bot.upcoming u using (slug)
          where u.live_at is null and ${whereOwner(sql, owner)})
      )::int as n`
    if (n!.n >= cap) return "limit"
    const o = ids(owner)
    await tx`
      insert into bot.upcoming_watches (slug, user_id, chat_id) values (${slug}, ${o.userId}, ${o.chatId})`
    return "added"
  })
}

export async function unwatchUpcoming(sql: Sql, owner: Owner, slug: string): Promise<boolean> {
  const r = await sql`
    delete from bot.upcoming_watches where slug = ${slug} and ${whereOwner(sql, owner)} returning 1`
  return r.length > 0
}

export async function watchesUpcoming(sql: Sql, owner: Owner, slug: string): Promise<boolean> {
  const r = await sql`
    select 1 from bot.upcoming_watches where slug = ${slug} and ${whereOwner(sql, owner)}`
  return r.length > 0
}

/** The owner's watches of launches that have no address yet, newest first. */
export async function upcomingWatchesOf(sql: Sql, owner: Owner): Promise<Upcoming[]> {
  const rows = await sql<Row[]>`
    select ${sql.unsafe(COLS.replaceAll(/(\w+)/g, "u.$1"))}
    from bot.upcoming_watches w join bot.upcoming u using (slug)
    where u.live_at is null and ${whereOwner(sql, owner)} order by w.id desc`
  return rows.map(toUpcoming)
}

/** Whether the owner watches the launch's confirmed addresses (the normal watches the confirmation made). */
export async function watchesLive(sql: Sql, owner: Owner, u: Upcoming): Promise<boolean> {
  if (u.nft) {
    const [r] =
      await sql`select 1 from bot.nft_watches where ${whereOwner(sql, owner)} and contract = ${u.nft}`
    if (r) return true
  }
  if (u.token) {
    const [r] =
      "userId" in owner
        ? await sql`select 1 from bot.subscriptions where user_id = ${owner.userId} and kind = 'watch' and target = ${u.token}`
        : await sql`select 1 from bot.chat_token_watches where chat_id = ${owner.chatId} and target = ${u.token}`
    if (r) return true
  }
  return false
}
