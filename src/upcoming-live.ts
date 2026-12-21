import type postgres from "postgres"
import type { Button, Payload } from "./cards/card"
import type { Sql } from "./db"
import { escapeHtml } from "./format"
import type { BotDeps } from "./menus/deps"
import { PRIORITY } from "./settings"
import { type Upcoming, xHandle } from "./upcoming"

/** The longest the lookup of the collection's own image may delay a card. */
export const IMAGE_WAIT_MS = 3000

const WARNING = "⚠ Other contracts may use this name. Check the address before you buy."

/** The go-live card. A correction has its own title and says the address changed. */
export function liveHtml(u: Upcoming, corrected: boolean): string {
  const handle = u.announcementUrl ? xHandle(u.announcementUrl) : null
  const by = handle
    ? ` announced by <a href="${escapeHtml(u.announcementUrl!)}">@${escapeHtml(handle)}</a>`
    : ""
  const what = u.nft ? "collection" : "token"
  const lead = corrected
    ? `The contract address of ${escapeHtml(u.name)} was corrected${by ? `,${by}` : ""}. Use the one below.`
    : `The official ${what} just launched on Ink,${by}.`
  return [
    `<b>${corrected ? "ADDRESS CORRECTED" : `${escapeHtml(u.name.toUpperCase())} IS LIVE`}</b>`,
    lead,
    `<b>${WARNING}</b>`,
    ...(u.nft ? [`NFT\n<code>${u.nft}</code>`] : []),
    ...(u.token ? [`Token\n<code>${u.token}</code>`] : []),
  ].join("\n\n")
}

export type LiveView = {
  dm: boolean
  watching: boolean
  botUsername: string
  openseaSlug: string | null
}

/** The go-live card's buttons: Watch, OpenSea and Token, then Official X and Website. */
export function liveButtons(
  deps: Pick<BotDeps, "linksBase">,
  u: Upcoming,
  v: LiveView,
): Button[][] {
  const first: Button[] = [
    v.dm
      ? {
          text: v.watching ? "Watching" : "Watch",
          data: `uw:${u.slug}`,
          ...(v.watching ? { on: true as const } : {}),
        }
      : { text: "Watch", url: `https://t.me/${v.botUsername}?start=u_${u.slug}` },
  ]
  if (u.nft)
    first.push({
      text: "OpenSea",
      url: v.openseaSlug
        ? `${deps.linksBase}/n/c/${v.openseaSlug}`
        : `${deps.linksBase}/n/a/${u.nft}`,
    })
  if (u.token) first.push({ text: "Token", url: `${deps.linksBase}/t/${u.token}` })
  const second: Button[] = [{ text: "Official X", url: u.xUrl }]
  if (u.website) second.push({ text: "Website", url: u.website })
  return [first, second]
}

/**
 * The collection's own image and OpenSea slug when OpenSea has a page for it now, else the launch's image. The
 * lookup never delays the card by more than IMAGE_WAIT_MS.
 */
export async function liveImage(
  deps: Pick<BotDeps, "items" | "nft">,
  u: Upcoming,
): Promise<{ image: { fileId?: string; url?: string } | null; openseaSlug: string | null }> {
  let slug: string | null = (u.nft && deps.nft?.()?.get(u.nft)?.col?.slug) || null
  let url: string | null = null
  if (u.nft && deps.items) {
    const got = await Promise.race([
      deps.items.collection(u.nft).catch(() => "unavailable" as const),
      new Promise<"unavailable">((r) => setTimeout(() => r("unavailable"), IMAGE_WAIT_MS)),
    ])
    if (got !== "unavailable") {
      slug = got.slug || slug
      url = got.imageUrl
    }
  }
  const image = url ? { url } : u.imageFileId ? { fileId: u.imageFileId } : null
  return { image, openseaSlug: slug }
}

export async function recipientCounts(
  sql: Sql,
  slug: string,
): Promise<{ users: number; groups: number }> {
  const [r] = await sql<{ users: number; groups: number }[]>`
    select
      (select count(*) from bot.upcoming_watches w join bot.users u on u.id = w.user_id
        where w.slug = ${slug} and u.blocked_at is null)::int as users,
      (select count(*) from bot.upcoming_watches w join bot.chats c on c.chat_id = w.chat_id
        where w.slug = ${slug} and c.active and c.removed_at is null)::int as groups`
  return r!
}

export type Confirmed = {
  result: "queued" | "same" | "gone"
  corrected: boolean
  users: number
  groups: number
}

const json = (p: Payload) => p as unknown as postgres.JSONValue

/**
 * Stores the addresses, copies every watch to a normal token watch and NFT watch and queues one card per watcher, in
 * one transaction. The row lock makes a second confirmation wait and then find the addresses already stored, and the
 * delivery key makes a card that is already queued a no-op, so nothing is sent twice. A watcher's mute of either
 * address is removed: the watch is the last explicit choice. A correction also stops the watchers' watches of the
 * address it replaces.
 */
export async function confirmLaunch(
  deps: Pick<BotDeps, "sql" | "items" | "nft" | "linksBase">,
  botUsername: string,
  l: { slug: string; announcementUrl: string; token: string | null; nft: string | null },
): Promise<Confirmed> {
  const sql = deps.sql
  const [row] = await sql<{ slug: string }[]>`select slug from bot.upcoming where slug = ${l.slug}`
  if (!row) return { result: "gone", corrected: false, users: 0, groups: 0 }
  return sql.begin(async (tx) => {
    const [cur] = await tx<
      {
        name: string
        description: string | null
        image_file_id: string | null
        x_url: string
        website: string | null
        token: string | null
        nft: string | null
        live_at: Date | null
      }[]
    >`select name, description, image_file_id, x_url, website, token, nft, live_at
      from bot.upcoming where slug = ${l.slug} for update`
    if (!cur) return { result: "gone", corrected: false, users: 0, groups: 0 }
    const corrected = cur.live_at !== null
    if (corrected && cur.token === l.token && cur.nft === l.nft)
      return { result: "same", corrected, users: 0, groups: 0 }
    await tx`
      update bot.upcoming set token = ${l.token}, nft = ${l.nft}, announcement_url = ${l.announcementUrl},
        live_at = coalesce(live_at, now())
      where slug = ${l.slug}`
    const u: Upcoming = {
      slug: l.slug,
      name: cur.name,
      description: cur.description,
      imageFileId: cur.image_file_id,
      xUrl: cur.x_url,
      website: cur.website,
      announcementUrl: l.announcementUrl,
      token: l.token,
      nft: l.nft,
      liveAt: cur.live_at ?? new Date(),
    }
    const { image, openseaSlug } = await liveImage(deps, u)

    if (corrected) {
      const old = [cur.token, cur.nft].filter(
        (a): a is string => a !== null && a !== l.token && a !== l.nft,
      )
      if (old.length > 0) {
        await tx`
          delete from bot.subscriptions s using bot.upcoming_watches w
          where w.slug = ${l.slug} and w.user_id = s.user_id and s.kind = 'watch' and s.target in ${tx(old)}`
        await tx`
          delete from bot.nft_watches n using bot.upcoming_watches w
          where w.slug = ${l.slug} and n.contract in ${tx(old)}
            and ((w.user_id is not null and n.user_id = w.user_id) or (w.chat_id is not null and n.chat_id = w.chat_id))`
        await tx`
          delete from bot.chat_token_watches c using bot.upcoming_watches w
          where w.slug = ${l.slug} and w.chat_id = c.chat_id and c.target in ${tx(old)}`
      }
    }
    if (l.token) {
      await tx`
        delete from bot.subscriptions s using bot.upcoming_watches w
        where w.slug = ${l.slug} and w.user_id = s.user_id and s.kind = 'mute' and s.target = ${l.token}`
      await tx`
        insert into bot.subscriptions (user_id, kind, target)
        select user_id, 'watch', ${l.token} from bot.upcoming_watches where slug = ${l.slug} and user_id is not null
        on conflict do nothing`
      await tx`
        insert into bot.chat_token_watches (chat_id, target)
        select chat_id, ${l.token} from bot.upcoming_watches where slug = ${l.slug} and chat_id is not null
        on conflict do nothing`
    }
    if (l.nft) {
      await tx`
        delete from bot.collection_mutes m using bot.upcoming_watches w
        where w.slug = ${l.slug} and m.contract = ${l.nft}
          and ((w.user_id is not null and m.user_id = w.user_id) or (w.chat_id is not null and m.chat_id = w.chat_id))`
      await tx`
        insert into bot.nft_watches (user_id, contract)
        select user_id, ${l.nft} from bot.upcoming_watches where slug = ${l.slug} and user_id is not null
        on conflict do nothing`
      await tx`
        insert into bot.nft_watches (chat_id, contract)
        select chat_id, ${l.nft} from bot.upcoming_watches where slug = ${l.slug} and chat_id is not null
        on conflict do nothing`
    }

    const html = liveHtml(u, corrected)
    const payload = (dm: boolean): Payload => {
      const buttons = liveButtons(deps, u, { dm, watching: true, botUsername, openseaSlug })
      return image ? { type: "photo", html, buttons, image } : { type: "text", html, buttons }
    }
    const key = `golive:${l.slug}:${l.nft ?? "-"}:${l.token ?? "-"}`
    const subject = l.nft ?? l.token
    const users = await tx`
      insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card)
      select us.platform_user_id, 'private', 'golive', ${subject}, ${key}, ${PRIORITY.golive}, now(), ${tx.json(json(payload(true)))}
      from bot.upcoming_watches w join bot.users us on us.id = w.user_id
      where w.slug = ${l.slug} and us.blocked_at is null
      on conflict (chat_id, dedupe_key) do nothing
      returning 1`
    const groups = await tx`
      insert into bot.deliveries (chat_id, chat_type, thread_id, alert, token, dedupe_key, priority, event_ts, card)
      select c.chat_id, c.kind, case when c.kind = 'supergroup' then (c.settings->>'thread')::int end,
        'golive', ${subject}, ${key}, ${PRIORITY.golive}, now(), ${tx.json(json(payload(false)))}
      from bot.upcoming_watches w join bot.chats c on c.chat_id = w.chat_id
      where w.slug = ${l.slug} and c.active and c.removed_at is null
      on conflict (chat_id, dedupe_key) do nothing
      returning 1`
    return { result: "queued", corrected, users: users.length, groups: groups.length }
  })
}
