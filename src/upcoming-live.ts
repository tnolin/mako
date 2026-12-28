import type postgres from "postgres"
import type { Button, Payload } from "./cards/card"
import type { Sql } from "./db"
import { escapeHtml } from "./format"
import type { BotDeps } from "./menus/deps"
import { tradeUrl } from "./platforms/telegram/render"
import { PRIORITY } from "./settings"
import { type Upcoming, xHandle } from "./upcoming"
import type { Names } from "./verified"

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
      // Without a slug the redirect goes to the explorer, so the button says so.
      text: v.openseaSlug ? "OpenSea" : "Explorer",
      url: v.openseaSlug
        ? `${deps.linksBase}/n/c/${v.openseaSlug}`
        : `${deps.linksBase}/n/a/${u.nft}`,
    })
  if (u.token)
    first.push({ text: "Token", url: tradeUrl(deps.linksBase, u.token, undefined, true) })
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
): Promise<{
  image: { fileId?: string; url?: string } | null
  fallback: { fileId: string } | null
  openseaSlug: string | null
}> {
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
  const own = u.imageFileId ? { fileId: u.imageFileId } : null
  // The collection's image can be a format Telegram will not show as a photo, so the launch's image backs it up.
  return { image: url ? { url } : own, fallback: url ? own : null, openseaSlug: slug }
}

export async function recipientCounts(
  sql: Sql,
  slug: string,
): Promise<{ users: number; groups: number }> {
  const [r] = await sql<{ users: number; groups: number }[]>`
    select
      (select count(*) from (select slug, user_id from bot.upcoming_watches union select slug, user_id from bot.upcoming_followers) w
        join bot.users u on u.id = w.user_id where w.slug = ${slug} and u.blocked_at is null)::int as users,
      (select count(*) from (select slug, chat_id from bot.upcoming_watches union select slug, chat_id from bot.upcoming_followers) w
        join bot.chats c on c.chat_id = w.chat_id where w.slug = ${slug} and c.removed_at is null and (c.active or c.paused_reason is null))::int as groups`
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
 * address it replaces, but only through the watches Confirm made.
 */
export async function confirmLaunch(
  deps: Pick<BotDeps, "sql" | "items" | "nft" | "linksBase">,
  botUsername: string,
  l: {
    slug: string
    announcementUrl: string
    token: string | null
    nft: string | null
    /** The names of those addresses, saved with their verified rows. */
    names?: Record<string, Names>
  },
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
    const { image, fallback, openseaSlug } = await liveImage(deps, u)

    // The upcoming watches become followers of the launch, and the card goes to the followers. Whatever Confirm
    // creates below is recorded on the follower, so a correction can undo exactly that.
    await tx`
      insert into bot.upcoming_followers (slug, user_id, chat_id)
      select slug, user_id, chat_id from bot.upcoming_watches where slug = ${l.slug}
      on conflict do nothing`
    await tx`delete from bot.upcoming_watches where slug = ${l.slug}`

    for (const [kind, address] of [
      ["token", l.token],
      ["nft", l.nft],
    ] as const)
      if (address) {
        const { name = null, ticker = null } = l.names?.[address] ?? {}
        await tx`
          insert into bot.verified as v (kind, address, name, ticker)
          values (${kind}, ${address}, ${name}, ${ticker})
          on conflict (kind, address) do update set
            name = coalesce(excluded.name, v.name), ticker = coalesce(excluded.ticker, v.ticker)`
      }

    if (corrected) {
      const oldToken = cur.token && cur.token !== l.token ? cur.token : null
      const oldNft = cur.nft && cur.nft !== l.nft ? cur.nft : null
      // A replaced address was not the official one, so it loses the badge.
      if (oldToken)
        await tx`delete from bot.verified where kind = 'token' and address = ${oldToken}`
      if (oldNft) await tx`delete from bot.verified where kind = 'nft' and address = ${oldNft}`
      if (oldToken) {
        await tx`
          delete from bot.subscriptions s using bot.upcoming_followers f
          where f.slug = ${l.slug} and f.made_token and f.user_id = s.user_id
            and s.kind = 'watch' and s.target = ${oldToken}`
        await tx`
          delete from bot.chat_token_watches c using bot.upcoming_followers f
          where f.slug = ${l.slug} and f.made_token and f.chat_id = c.chat_id and c.target = ${oldToken}`
        await tx`update bot.upcoming_followers set made_token = false where slug = ${l.slug}`
      }
      if (oldNft) {
        await tx`
          delete from bot.nft_watches n using bot.upcoming_followers f
          where f.slug = ${l.slug} and f.made_nft and n.contract = ${oldNft}
            and ((f.user_id is not null and n.user_id = f.user_id) or (f.chat_id is not null and n.chat_id = f.chat_id))`
        await tx`update bot.upcoming_followers set made_nft = false where slug = ${l.slug}`
      }
    }
    if (l.token) {
      await tx`
        delete from bot.subscriptions s using bot.upcoming_followers f
        where f.slug = ${l.slug} and f.user_id = s.user_id and s.kind = 'mute' and s.target = ${l.token}`
      await tx`
        with ins as (
          insert into bot.subscriptions (user_id, kind, target)
          select user_id, 'watch', ${l.token} from bot.upcoming_followers where slug = ${l.slug} and user_id is not null
          on conflict do nothing returning user_id)
        update bot.upcoming_followers f set made_token = true from ins where f.slug = ${l.slug} and f.user_id = ins.user_id`
      await tx`
        with ins as (
          insert into bot.chat_token_watches (chat_id, target)
          select chat_id, ${l.token} from bot.upcoming_followers where slug = ${l.slug} and chat_id is not null
          on conflict do nothing returning chat_id)
        update bot.upcoming_followers f set made_token = true from ins where f.slug = ${l.slug} and f.chat_id = ins.chat_id`
    }
    if (l.nft) {
      await tx`
        delete from bot.collection_mutes m using bot.upcoming_followers f
        where f.slug = ${l.slug} and m.contract = ${l.nft}
          and ((f.user_id is not null and m.user_id = f.user_id) or (f.chat_id is not null and m.chat_id = f.chat_id))`
      await tx`
        with ins as (
          insert into bot.nft_watches (user_id, contract)
          select user_id, ${l.nft} from bot.upcoming_followers where slug = ${l.slug} and user_id is not null
          on conflict do nothing returning user_id)
        update bot.upcoming_followers f set made_nft = true from ins where f.slug = ${l.slug} and f.user_id = ins.user_id`
      await tx`
        with ins as (
          insert into bot.nft_watches (chat_id, contract)
          select chat_id, ${l.nft} from bot.upcoming_followers where slug = ${l.slug} and chat_id is not null
          on conflict do nothing returning chat_id)
        update bot.upcoming_followers f set made_nft = true from ins where f.slug = ${l.slug} and f.chat_id = ins.chat_id`
    }

    const html = liveHtml(u, corrected)
    const payload = (dm: boolean): Payload => {
      const buttons = liveButtons(deps, u, { dm, watching: true, botUsername, openseaSlug })
      return image
        ? { type: "photo", html, buttons, image, ...(fallback ? { fallback } : {}) }
        : { type: "text", html, buttons }
    }
    const key = `golive:${l.slug}:${l.nft ?? "-"}:${l.token ?? "-"}`
    const subject = l.nft ?? l.token
    const users = await tx`
      insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card)
      select us.platform_user_id, 'private', 'golive', ${subject}, ${key}, ${PRIORITY.golive}, now(), ${tx.json(json(payload(true)))}
      from bot.upcoming_followers w join bot.users us on us.id = w.user_id
      where w.slug = ${l.slug} and us.blocked_at is null
      on conflict (chat_id, dedupe_key) do nothing
      returning 1`
    const groups = await tx`
      insert into bot.deliveries (chat_id, chat_type, thread_id, alert, token, dedupe_key, priority, event_ts, card)
      select c.chat_id, c.kind, case when c.kind = 'supergroup' then (c.settings->>'thread')::int end,
        'golive', ${subject}, ${key}, ${PRIORITY.golive}, now(), ${tx.json(json(payload(false)))}
      from bot.upcoming_followers w join bot.chats c on c.chat_id = w.chat_id
      where w.slug = ${l.slug} and c.removed_at is null and (c.active or c.paused_reason is null)
      on conflict (chat_id, dedupe_key) do nothing
      returning 1`
    return { result: "queued", corrected, users: users.length, groups: groups.length }
  })
}
