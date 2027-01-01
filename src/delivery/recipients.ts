import type { Payload } from "../cards/card"
import type { Sql } from "../db"
import {
  FLOOR_COOLDOWN_S,
  LISTING_REPEAT_S,
  UNDER_FLOOD_COUNT,
  UNDER_FLOOD_WINDOW_S,
} from "../nft/policy"
import type { Candidate } from "../rules/index"
import { PumpArm, type PumpDraft } from "../rules/pump-arm"
import {
  type AlertKind,
  BIG_MIN_USD,
  type BigBps,
  type ChatType,
  NFT_ALL_ALERTS,
  readSettings,
  type Settings,
  type WatchedTokenAlert,
  wantsImage,
} from "../settings"

export type { ChatType }

export type Delivery = {
  eventId: string
  chatId: string
  chatType: ChatType
  threadId: number | null
  alert: AlertKind
  token: string
  dedupeKey: string
  priority: number
  eventTs: number
  payload: Payload
  supersedesBonding: boolean
  /** Waiting for its token's links until this time (epoch seconds): sent once they arrive, else dropped. */
  needsLink?: number
  /** Sends after its token's pending NEW TOKEN. */
  released?: true
  /** A held pool PUMPING: it counts for its once-per-rise only when released. */
  rearm?: true
  holds?: Candidate["holds"]
  /** MCAP TARGET: the target to clear in the same transaction; the row is written only if it is still set. */
  clearTarget?: { owner: NonNullable<Candidate["recipient"]>; usd: number; setAt: string }
}

type UserT = { userId: string; chatId: string; settings: Settings }
type ChatT = { chatId: string; chatType: Exclude<ChatType, "private">; settings: Settings }

export type Audience = {
  users: UserT[]
  chats: ChatT[]
  /** token → user ids */
  watch: Map<string, Set<string>>
  /** token → the chats (Telegram chat ids) whose admins watch it. */
  chatWatch: Map<string, Set<string>>
  mute: Map<string, Set<string>>
  /** `${chatId}:${token}` → the PUMPING alerts queued there: event time and dedupe key. */
  lastPump: Map<string, { ts: number; key: string }[]>
  /** `${chatId}:${token}` with a PUMPING waiting for links: no second one is queued beside it. */
  heldPump?: Set<string>
  /** contract → the users (bot.users.id) and chats that watch it. */
  watches: Map<string, Owners>
  /** contract → the users and chats that muted it. */
  nftMutes: Map<string, Owners>
  /** `${chatId}:${contract}:${tokenId}` → the UNDER FLOOR and RARE LISTING alerts queued there. */
  listingSent: Map<string, { ts: number; key: string }[]>
  /** `${chatId}:${contract}` → the UNDER FLOOR alerts queued there. */
  underSent: Map<string, { ts: number; key: string }[]>
  /** `${chatId}:${contract}:${dir}` → the FLOOR alerts queued there. */
  lastFloor: Map<string, { ts: number; key: string }[]>
}

export type Owners = { users: Set<string>; chats: Set<string> }

/** Both listing alerts use the dedupe key `list:<contract>:<tokenId>:<priceWei>`. */
const listingKey = (chatId: string, contract: string, dedupeKey: string): string =>
  `${chatId}:${contract}:${dedupeKey.split(":")[2]}`
const listingPrice = (dedupeKey: string): bigint => BigInt(dedupeKey.split(":")[3]!)
const atLeast10PctBelow = (price: bigint, of: bigint): boolean => price * 10n <= of * 9n

/** Bonded PUMPING: the gain meets the recipient's own threshold. */
const pumpGainOk = (s: Settings, c: Candidate): boolean =>
  c.pump !== undefined && c.pump.gainBps >= s.alerts.pumping.pctBps

/** A BIG percentage threshold. A pool trade also has to be worth BIG_MIN_USD. */
const bigPctOk = (pctBps: BigBps, c: Candidate): boolean =>
  (c.sizeBps ?? 0) >= pctBps && (!c.pool || (c.quoteUsd ?? 0) >= BIG_MIN_USD)

export function feedAccepts(s: Settings, c: Candidate): boolean {
  // A custom hook can do anything with a trade, so only the people who watch the token receive it.
  if (c.customHook || c.feedBlocked) return false
  if (!s.alerts[c.alert].on) return false
  // Without a USD price the floor can't be checked, so the feed doesn't get it.
  if (c.pump)
    return (
      pumpGainOk(s, c) &&
      c.mcapUsd !== undefined &&
      c.mcapUsd !== null &&
      c.mcapUsd >= s.alerts.pumping.floorUsd
    )
  if (c.alert === "bonding") return c.mark !== undefined && s.alerts.bonding.marks.includes(c.mark)
  if (c.alert === "big") return bigPctOk(s.alerts.big.pctBps, c)
  return true
}

/**
 * What a user's, group's or channel's watch of a token sends, whatever the feed switches say: the alerts switched
 * on under Watched token alerts, at its thresholds. A watch never sends NEW TOKEN. Bonded PUMPING skips the
 * market cap floor.
 */
export function watchAccepts(s: Settings, c: Candidate): boolean {
  const w = s.watched
  if (c.alert === "new") return false
  if (c.pump) return w.pumping.on && c.pump.gainBps >= w.pumping.pctBps
  if (c.alert === "bonding")
    return w.bonding.on && c.mark !== undefined && w.bonding.marks.includes(c.mark)
  if (c.alert === "big") {
    const { on, pctBps, usd } = w.big
    return on && (usd === undefined ? bigPctOk(pctBps, c) : (c.quoteUsd ?? 0) >= usd)
  }
  return w[c.alert as WatchedTokenAlert]?.on ?? true
}

/** Whether a chat's Links only filter skips this alert of a token without links. */
const filtersOut = (s: Settings, alert: AlertKind): boolean =>
  s.linksOnly === "all" || (s.linksOnly === "new" && alert === "new")

/**
 * False when the Links only filter skips the candidate for good. A watched token passes, and so does an alert
 * whose token can still get links: it is queued held.
 */
const passesLinks = (s: Settings, c: Candidate, watching: boolean): boolean =>
  !c.unlinked || watching || !filtersOut(s, c.alert) || c.linkDeadline !== undefined

const isNft = (c: Candidate): boolean => "contract" in c.card

/** The chat's thresholds for an NFT candidate; kinds without one always pass. */
export function nftAccepts(s: Settings, c: Candidate): boolean {
  const a = s.alerts
  switch (c.alert) {
    case "minted":
      // A minimum bid rise has no mint percentage, so the chat's marks do not apply to it.
      return c.bidRaise === true || (c.markBps !== undefined && a.minted.marks.includes(c.markBps))
    case "under":
      return (c.discountBps ?? 0) >= a.under.pctBps
    case "rare":
      return c.rankBps !== undefined && c.rankBps <= a.rare.topBps
    case "floor":
      return (c.floorBps ?? 0) >= a.floor.pctBps
    case "sweep":
      return (c.sweepItems ?? 0) >= a.sweep.items
    case "bigsale":
      return c.salePriceWei !== undefined && c.salePriceWei >= BigInt(a.bigsale.minWei)
    case "sale":
      return c.salePriceWei !== undefined && c.salePriceWei >= BigInt(a.sale.minWei)
    default:
      return true
  }
}

const ALL_COLLECTIONS: readonly string[] = NFT_ALL_ALERTS

/**
 * Muted first. An All collections alert reaches an owner through the feed (the collection passes the checks
 * and the alert is on) or because the owner watches the collection (the switch and the verdict are
 * ignored, the thresholds are not). A Watched only alert needs the watch, the switch and the thresholds.
 */
function nftWants(s: Settings, c: Candidate, watching: boolean, dm: boolean): boolean {
  // MINT REMINDER is clock-driven: the reminder scheduler queues it. Only MINT UPDATED is routed here:
  // a DM gets it under its REMINDERS switch, a group or channel that watches always gets it.
  if (c.alert === "reminder")
    return c.mintUpdate === true && watching && (!dm || s.alerts.reminder.on)
  if (!nftAccepts(s, c)) return false
  if (ALL_COLLECTIONS.includes(c.alert))
    return watching || (c.feedEligible === true && s.alerts[c.alert].on)
  return watching && s.alerts[c.alert].on
}

/** One alert per event per chat: the lowest priority number, then the highest BONDING mark. */
function best(cs: Candidate[]): Candidate | undefined {
  return [...cs].sort((a, b) => a.priority - b.priority || (b.mark ?? 0) - (a.mark ?? 0))[0]
}

/** The best ordinary candidate, plus every separate one: those do not compete for the chat's one alert. */
const picks = (cs: Candidate[]): Candidate[] => {
  const one = best(cs.filter((c) => !c.separate))
  return [...(one ? [one] : []), ...cs.filter((c) => c.separate)]
}

/**
 * The deliveries for a batch's candidates. Events are walked in the order the rules produced them, which is event
 * order, so bonded PUMPING reads and writes `pumps` as the swaps happened.
 */
export function route(
  cands: Candidate[],
  aud: Audience,
  pumps: PumpDraft = new PumpArm().draft(),
): Delivery[] {
  const byEvent = new Map<string, Candidate[]>()
  for (const c of cands) byEvent.set(c.eventId, [...(byEvent.get(c.eventId) ?? []), c])
  const out: Delivery[] = []
  // Curve PUMPING waits an hour per chat and token. A candidate's own earlier row (crash re-run, reorg
  // re-insert) and later pumps never cool it. Bonded PUMPING re-arms instead: once per gain, per recipient.
  const sentThisHour = (chatId: string, c: Candidate) =>
    (aud.lastPump.get(`${chatId}:${c.target}`) ?? []).some(
      (p) => p.key !== c.dedupeKey && p.ts <= c.eventTs && p.ts > c.eventTs - 3600,
    )
  const cooling = (chatId: string, c: Candidate) =>
    c.pump
      ? pumps.fired(c.pump.token, chatId) ||
        aud.heldPump?.has(`${chatId}:${c.target}`) === true ||
        (c.hourlyPump === true && sentThisHour(chatId, c))
      : c.alert === "pumping" && sentThisHour(chatId, c)
  const push = (
    c: Candidate,
    chatId: string,
    chatType: ChatType,
    threadId: number | null,
    s: Settings,
    watching = true,
  ) => {
    const held = c.linkDeadline !== undefined && !watching && filtersOut(s, c.alert)
    // A held PUMPING may never be shown, so the re-arm state takes it only when it is released.
    if (c.pump && held) {
      aud.heldPump ??= new Set()
      aud.heldPump.add(`${chatId}:${c.target}`)
    } else if (c.pump) pumps.mark(c.pump.token, chatId, c.eventId)
    else if (c.alert === "pumping") {
      const k = `${chatId}:${c.target}`
      aud.lastPump.set(k, [...(aud.lastPump.get(k) ?? []), { ts: c.eventTs, key: c.dedupeKey }])
    }
    out.push({
      eventId: c.eventId,
      chatId,
      chatType,
      threadId,
      alert: c.alert,
      token: c.target,
      dedupeKey: c.dedupeKey,
      priority: c.priority,
      eventTs: c.eventTs,
      payload:
        "contract" in c.card
          ? { type: "nftalert", card: c.card, image: wantsImage(s, c.alert) }
          : { type: "card", card: c.card, image: wantsImage(s, c.alert) },
      supersedesBonding: c.supersedesBonding ?? false,
      holds: c.holds,
      ...(held ? { needsLink: c.linkDeadline } : {}),
      ...(held && c.pump ? { rearm: true as const } : {}),
      // A filtered chat's NEW TOKEN may be waiting for links, and this alert follows it.
      ...(c.linksLater && filtersOut(s, "new") ? { released: true as const } : {}),
      ...(c.recipient && c.mcapTarget
        ? { clearTarget: { owner: c.recipient, usd: c.mcapTarget.usd, setAt: c.mcapTarget.setAt } }
        : {}),
    })
  }
  // Earlier rows (a crash re-run) never count against their own candidate; the batch's choices do.
  const recent = (
    m: Map<string, { ts: number; key: string }[]>,
    k: string,
    c: Candidate,
    windowS: number,
  ) =>
    (m.get(k) ?? []).filter(
      (p) => p.key !== c.dedupeKey && p.ts <= c.eventTs && p.ts > c.eventTs - windowS,
    )
  const capped = (chatId: string, c: Candidate): boolean => {
    if (c.alert === "under" || c.alert === "rare") {
      const k = listingKey(chatId, c.target, c.dedupeKey)
      // The latest alert; of two at the same time, the lower price is the later one.
      const [last] = recent(aud.listingSent, k, c, LISTING_REPEAT_S).sort(
        (a, b) => b.ts - a.ts || (listingPrice(a.key) < listingPrice(b.key) ? -1 : 1),
      )
      const notFarBelow = (p: { key: string }) =>
        !atLeast10PctBelow(listingPrice(c.dedupeKey), listingPrice(p.key))
      // Repeats within the day need a price at least 10% below it.
      if (last !== undefined && notFarBelow(last)) return true
      if (c.alert === "rare") return false
      const flood = recent(aud.underSent, `${chatId}:${c.target}`, c, UNDER_FLOOD_WINDOW_S)
      return flood.length >= UNDER_FLOOD_COUNT && flood.some(notFarBelow)
    }
    if (c.alert === "floor") {
      return (
        recent(aud.lastFloor, `${chatId}:${c.target}:${c.floorDir}`, c, FLOOR_COOLDOWN_S).length > 0
      )
    }
    return false
  }
  const remember = (chatId: string, c: Candidate) => {
    const add = (m: Map<string, { ts: number; key: string }[]>, k: string) =>
      m.set(k, [...(m.get(k) ?? []), { ts: c.eventTs, key: c.dedupeKey }])
    if (c.alert === "floor") add(aud.lastFloor, `${chatId}:${c.target}:${c.floorDir}`)
    if (c.alert === "under") add(aud.underSent, `${chatId}:${c.target}`)
    if (c.alert === "under" || c.alert === "rare")
      add(aud.listingSent, listingKey(chatId, c.target, c.dedupeKey))
  }
  for (const all of byEvent.values()) {
    for (const c of all) if (c.pump) pumps.observe(c.pump.token, c.pump.gainBps, c.eventId)
    // MCAP TARGET reaches only the user or chat whose target fired, beside any other alert for the event.
    for (const c of all) {
      const r = c.recipient
      if (!r) continue
      if ("user" in r) {
        const u = aud.users.find((u) => u.userId === r.user)
        if (u && !aud.mute.get(c.target)?.has(u.userId))
          push(c, u.chatId, "private", null, u.settings)
        continue
      }
      // A paused route sends nothing, and the target stays set until a later event can reach the chat.
      const ch = aud.chats.find((ch) => ch.chatId === r.chat)
      if (!ch || ch.settings.pausedRoutes?.includes(c.alert)) continue
      const thread =
        ch.chatType === "channel"
          ? null
          : (ch.settings.routes?.[c.alert] ?? ch.settings.thread ?? null)
      push(c, ch.chatId, ch.chatType, thread, ch.settings)
    }
    const cs = all.filter((c) => !c.pump?.observeOnly && !c.recipient)
    if (cs.length === 0) continue
    if (isNft(cs[0]!)) {
      const target = cs[0]!.target
      const watched = aud.watches.get(target)
      const muted = aud.nftMutes.get(target)
      for (const u of aud.users) {
        if (muted?.users.has(u.userId)) continue
        const w = watched?.users.has(u.userId) ?? false
        for (const c of picks(
          cs.filter((c) => nftWants(u.settings, c, w, true) && !capped(u.chatId, c)),
        )) {
          remember(u.chatId, c)
          push(c, u.chatId, "private", null, u.settings)
        }
      }
      for (const ch of aud.chats) {
        if (muted?.chats.has(ch.chatId)) continue
        const w = watched?.chats.has(ch.chatId) ?? false
        for (const c of picks(
          cs.filter(
            (c) =>
              nftWants(ch.settings, c, w, false) &&
              !ch.settings.pausedRoutes?.includes(c.alert) &&
              !capped(ch.chatId, c),
          ),
        )) {
          remember(ch.chatId, c)
          const thread =
            ch.chatType === "channel"
              ? null
              : (ch.settings.routes?.[c.alert] ?? ch.settings.thread ?? null)
          push(c, ch.chatId, ch.chatType, thread, ch.settings)
        }
      }
      continue
    }
    const token = cs[0]!.target
    const watchers = aud.watch.get(token)
    const muters = aud.mute.get(token)
    const chatWatchers = aud.chatWatch.get(token)
    for (const u of aud.users) {
      if (muters?.has(u.userId)) continue
      const watching = watchers?.has(u.userId) ?? false
      for (const c of picks(
        cs.filter(
          (c) =>
            (feedAccepts(u.settings, c) || (watching && watchAccepts(u.settings, c))) &&
            passesLinks(u.settings, c, watching) &&
            !cooling(u.chatId, c),
        ),
      ))
        push(c, u.chatId, "private", null, u.settings, watching)
    }
    for (const ch of aud.chats) {
      const watching = chatWatchers?.has(ch.chatId) ?? false
      for (const c of picks(
        cs.filter(
          (c) =>
            (feedAccepts(ch.settings, c) || (watching && watchAccepts(ch.settings, c))) &&
            !ch.settings.pausedRoutes?.includes(c.alert) &&
            passesLinks(ch.settings, c, watching) &&
            !cooling(ch.chatId, c),
        ),
      )) {
        const thread =
          ch.chatType === "channel"
            ? null
            : (ch.settings.routes?.[c.alert] ?? ch.settings.thread ?? null)
        push(c, ch.chatId, ch.chatType, thread, ch.settings, watching)
      }
    }
  }
  return out
}

// shortcut: loads every active user and chat per batch; fine to tens of thousands of rows.
// Index subscriptions by alert type and filter in SQL when that stops being true.
export async function loadAudience(
  sql: Sql,
  tokens: string[],
  nowS: number = Math.floor(Date.now() / 1000),
): Promise<Audience> {
  const users = await sql<{ userId: string; chatId: string; settings: unknown }[]>`
    select id::text as "userId", platform_user_id::text as "chatId", settings
    from bot.users where blocked_at is null`
  const chats = await sql<{ chatId: string; chatType: ChatT["chatType"]; settings: unknown }[]>`
    select chat_id::text as "chatId", kind as "chatType", settings
    from bot.chats where active and removed_at is null`
  const subs = tokens.length
    ? await sql<{ userId: string; kind: "watch" | "mute"; target: string }[]>`
        select user_id::text as "userId", kind, target from bot.subscriptions where target = any(${tokens})`
    : []
  const chatSubs = tokens.length
    ? await sql<{ chatId: string; target: string }[]>`
        select chat_id::text as "chatId", target from bot.chat_token_watches where target = any(${tokens})`
    : []
  // Curve PUMPING's cooldown is an hour, and only a candidate within its queue window can still be sent, so two
  // hours of deliveries cover it. A row dropped for want of links or by the token check was never sent, so it cools
  // nothing. Bonded PUMPING re-arms in memory and reads only the rows still held.
  const pumps = tokens.length
    ? await sql<{ chatId: string; token: string; ts: number; key: string }[]>`
        select chat_id::text as "chatId", token, extract(epoch from event_ts)::int as ts, dedupe_key as key
        from bot.deliveries where alert = 'pumping' and token = any(${tokens}) and status <> 'superseded'
          and not (status = 'skipped' and (card ? 'needsLink' or coalesce(error, '') like 'token check:%'))
          and event_ts > to_timestamp(${nowS - 2 * 3600})`
    : []
  const held = tokens.length
    ? await sql<{ chatId: string; token: string }[]>`
        select chat_id::text as "chatId", token from bot.deliveries
        where alert = 'pumping' and token = any(${tokens}) and status = 'pending' and card ? 'needsLink'
          and card ? 'rearm'`
    : []
  type OwnerRow = { userId: string | null; chatId: string | null; contract: string }
  type SentRow = { chatId: string; token: string; ts: number; key: string }
  type ListingRow = SentRow & { alert: "under" | "rare" }
  const [nftWatches, nftMuteRows, listing, floors] = tokens.length
    ? await Promise.all([
        sql<OwnerRow[]>`
          select user_id::text as "userId", chat_id::text as "chatId", contract
          from bot.nft_watches where contract = any(${tokens})`,
        sql<OwnerRow[]>`
          select user_id::text as "userId", chat_id::text as "chatId", contract
          from bot.collection_mutes where contract = any(${tokens})`,
        // An hour beyond the repeat window covers a candidate up to its 30-minute late window.
        sql<ListingRow[]>`
          select chat_id::text as "chatId", token, extract(epoch from event_ts)::int as ts, dedupe_key as key, alert
          from bot.deliveries
          where alert in ('under', 'rare') and token = any(${tokens}) and status <> 'superseded'
            and event_ts > to_timestamp(${nowS - LISTING_REPEAT_S - 3600})`,
        sql<SentRow[]>`
          select chat_id::text as "chatId", token, extract(epoch from event_ts)::int as ts, dedupe_key as key
          from bot.deliveries
          where alert = 'floor' and token = any(${tokens}) and status <> 'superseded'
            and event_ts > to_timestamp(${nowS - 7 * 3600})`,
      ])
    : [[] as OwnerRow[], [] as OwnerRow[], [] as ListingRow[], [] as SentRow[]]
  const owners = (rows: OwnerRow[]) => {
    const m = new Map<string, Owners>()
    for (const r of rows) {
      const o = m.get(r.contract) ?? { users: new Set<string>(), chats: new Set<string>() }
      if (r.userId) o.users.add(r.userId)
      if (r.chatId) o.chats.add(r.chatId)
      m.set(r.contract, o)
    }
    return m
  }
  const listingSent = new Map<string, { ts: number; key: string }[]>()
  const underSent = new Map<string, { ts: number; key: string }[]>()
  for (const r of listing) {
    const k = listingKey(r.chatId, r.token, r.key)
    listingSent.set(k, [...(listingSent.get(k) ?? []), { ts: r.ts, key: r.key }])
    if (r.alert !== "under") continue
    const c = `${r.chatId}:${r.token}`
    underSent.set(c, [...(underSent.get(c) ?? []), { ts: r.ts, key: r.key }])
  }
  const lastFloor = new Map<string, { ts: number; key: string }[]>()
  for (const r of floors) {
    // The direction is in the dedupe key: floor:<contract>:<up|down>:<bucket>.
    const k = `${r.chatId}:${r.token}:${r.key.split(":")[2]}`
    lastFloor.set(k, [...(lastFloor.get(k) ?? []), { ts: r.ts, key: r.key }])
  }
  const watch = new Map<string, Set<string>>()
  const mute = new Map<string, Set<string>>()
  for (const s of subs) {
    const m = s.kind === "watch" ? watch : mute
    if (!m.has(s.target)) m.set(s.target, new Set())
    m.get(s.target)!.add(s.userId)
  }
  const chatWatch = new Map<string, Set<string>>()
  for (const s of chatSubs) {
    if (!chatWatch.has(s.target)) chatWatch.set(s.target, new Set())
    chatWatch.get(s.target)!.add(s.chatId)
  }
  const lastPump = new Map<string, { ts: number; key: string }[]>()
  for (const p of pumps) {
    const k = `${p.chatId}:${p.token}`
    lastPump.set(k, [...(lastPump.get(k) ?? []), { ts: p.ts, key: p.key }])
  }
  return {
    users: users.map((u) => ({ ...u, settings: readSettings(u.settings, "private") })),
    chats: chats.map((c) => ({ ...c, settings: readSettings(c.settings, c.chatType) })),
    watch,
    chatWatch,
    mute,
    lastPump,
    heldPump: new Set(held.map((r) => `${r.chatId}:${r.token}`)),
    watches: owners(nftWatches),
    nftMutes: owners(nftMuteRows),
    listingSent,
    underSent,
    lastFloor,
  }
}

/** A chat that gets NEW TOKEN. */
export type NewTokenChat = {
  chatId: string
  chatType: ChatType
  threadId: number | null
  /** Its Links only filter is on. */
  linksOnly?: boolean
  /** The tokens it watches: the filter never applies to them. */
  watches?: (token: string) => boolean
}

/** Chats that get NEW TOKEN: users and active chats with it on and its route not paused, with their topic. */
export function newTokenChats(aud: Audience): NewTokenChat[] {
  const out: NewTokenChat[] = []
  for (const u of aud.users) {
    if (u.settings.alerts.new.on)
      out.push({
        chatId: u.chatId,
        chatType: "private",
        threadId: null,
        linksOnly: filtersOut(u.settings, "new"),
        watches: (token) => aud.watch.get(token)?.has(u.userId) ?? false,
      })
  }
  for (const c of aud.chats) {
    if (!c.settings.alerts.new.on || c.settings.pausedRoutes?.includes("new")) continue
    const threadId =
      c.chatType === "channel" ? null : (c.settings.routes?.new ?? c.settings.thread ?? null)
    out.push({
      chatId: c.chatId,
      chatType: c.chatType,
      threadId,
      linksOnly: filtersOut(c.settings, "new"),
      watches: (token) => aud.chatWatch.get(token)?.has(c.chatId) ?? false,
    })
  }
  return out
}
