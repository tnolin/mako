import type postgres from "postgres"
import type { Payload } from "../cards/card"
import { moveChat } from "../chat-move"
import type { Sql } from "../db"
import { DEXSCREENER } from "../launchpads"
import type { Logger } from "../log"
import { checkLineAt } from "../menus/copy"
import type { PendingRow, SendResult } from "../platforms/telegram/send"
import { type AlertKind, LONG_WINDOW, PRIORITY, readSettings } from "../settings"
import { type CheckToken, type TokenAnswer, WAIT_MS } from "../token-check"
import { warningOf } from "../warnings"
import { createFailureLimiter } from "./limit"
import type { Notify } from "./notices"
import type { ChatType } from "./recipients"

export type SenderDeps = {
  sql: Sql
  send: (row: PendingRow) => Promise<SendResult>
  notify: Notify
  log: Logger
  report: (err: unknown) => void
  now?: () => number
  /** HyperBloom's answer for a token alert's token. Unset, alerts are sent unchecked. */
  checkToken?: CheckToken
  /** Shared by startSender so settle and tick failures are rate-limited together. */
  limiter?: ReturnType<typeof createFailureLimiter>
}

const MAX_IN_FLIGHT = 10
const PER_SECOND = 25
const MAX_ATTEMPTS = 5
const LONG = [...LONG_WINDOW] as string[]
const SUMMARY_EVERY_MS = 10_000
/** The token alerts that carry HyperBloom's answer (ADR 0051). NEW TOKEN goes out without one. */
const CHECKED: AlertKind[] = ["big", "devsell", "bonding", "bonded", "mcap", "pumping"]
/** An alert that waited for an answer is not dropped as late until this long after the wait started. */
const LATE_GRACE_MS = WAIT_MS + 3000

export function createSender(deps: SenderDeps) {
  const { sql, notify } = deps
  const now = deps.now ?? Date.now
  // shortcut: throttle state lives in memory, so a restart forgets pacing for a few seconds. Upgrade path: persist next-send times in bot.state.
  const limiter = deps.limiter ?? createFailureLimiter({ report: deps.report, log: deps.log })
  const nextAt = new Map<string, number>()
  /** When a chat's failed edit may be tried again. Its new alerts don't wait for that. */
  const editAt = new Map<string, number>()
  const recent: number[] = []
  let summarizedAt = Number.NEGATIVE_INFINITY

  /** Skips what is queued for a chat. A queued announcement keeps the reason, which /announcements counts. */
  const dropPending = (chatId: string, reason: string, thread?: number | null) => sql`
    update bot.deliveries set status = 'skipped', summarized = true,
      error = case when alert = 'announce' then ${reason} else error end
    where chat_id = ${chatId} and status = 'pending'
      ${thread === undefined ? sql`` : sql`and thread_id is not distinct from ${thread}`}`

  /** What the sender knows about the check of a queued alert: when it started, and the last answer. */
  const checks = new Map<string, { since: number; waited: boolean; answer?: TokenAnswer }>()

  /**
   * Decides which queued token alerts may be sent (ADR 0043, 0051). `passed` may be sent now; an alert waits at
   * most `WAIT_MS` for its answer. A PUMPING of a dangerous token is skipped, and one of a token with no launch
   * event and no true or false answer is `held` until it has one or the alert's 3 minutes end. Skipped ones are
   * marked summarized: they say nothing about volume. Verified tokens and tokens with a hand-kept warning are never
   * checked. A chat that watches the token is never refused its PUMPING.
   */
  async function gate(check: CheckToken, t: number) {
    const rows = await sql<
      {
        id: string
        token: string
        alert: string
        dex: boolean
        verified: boolean
        watched: boolean
        late: boolean
        expired: boolean
      }[]
    >`
      select d.id::text, d.token, d.alert,
             coalesce(d.card->'card'->>'launchpadKey' = ${DEXSCREENER}, false) as dex,
             d.event_ts < now() - case when d.alert = any(${LONG}) then interval '30 minutes'
                                       else interval '3 minutes' end as late,
             d.event_ts < now() - interval '3 minutes' as expired,
             exists (select 1 from bot.verified v where v.kind = 'token' and v.address = d.token) as verified,
             exists (select 1 from bot.subscriptions s join bot.users u on u.id = s.user_id
                     where s.kind = 'watch' and s.target = d.token and u.platform_user_id = d.chat_id)
             or exists (select 1 from bot.chat_token_watches w
                        where w.target = d.token and w.chat_id = d.chat_id) as watched
      from bot.deliveries d
      where d.status = 'pending' and d.alert = any(${CHECKED}) and d.token is not null
        and d.card->>'type' = 'card'
        -- The wait of a held alert starts when the hold ends.
        and (d.alert = 'pumping'
             or (not d.card ? 'needsLink' and (d.send_after is null or d.send_after <= now())))`
    const passed: string[] = []
    const held: string[] = []
    const drop = (id: string, verdict: string) => sql`
      update bot.deliveries set status = 'skipped', summarized = true, error = ${`token check: ${verdict}`}
      where id = ${id}`
    const pending = new Set(rows.map((r) => r.id))
    for (const id of checks.keys()) if (!pending.has(id)) checks.delete(id)
    for (const r of rows) {
      if (r.verified || warningOf(r.token)) {
        passed.push(r.id)
        continue
      }
      const e = checks.get(r.id) ?? { since: t, waited: false }
      checks.set(r.id, e)
      const a = check(r.token)
      if (a !== "waiting") e.answer = a
      // An alert that was already past its window is dropped as late, not waited for.
      else if (!r.late) e.waited = true
      const timedOut = t - e.since >= WAIT_MS
      const inGrace = e.waited && t - e.since < LATE_GRACE_MS
      if (r.alert === "pumping" && !r.watched) {
        if (a !== "waiting" && a.dangerous === true) {
          await drop(r.id, a.verdict)
          continue
        }
        if (r.dex && (a === "waiting" || a.dangerous === null)) {
          held.push(r.id)
          if (r.expired) await drop(r.id, a === "waiting" ? "no answer" : a.verdict)
          continue
        }
      }
      if (a !== "waiting" || timedOut) passed.push(r.id)
      if (inGrace) held.push(r.id)
    }
    return { passed, held }
  }

  /** Puts the answer's warning on the card before it is sent, so a later edit keeps it. */
  async function stamp(r: PendingRow) {
    if (r.card.type !== "card") return
    const { check: stored, ...card } = r.card.card
    // Without an answer, what an earlier attempt stored still applies.
    const answer = checks.get(r.id)?.answer ?? stored
    if (!answer) return
    const { verdict, testedAt } = answer
    const next: Payload = {
      ...r.card,
      card: checkLineAt(answer, now())
        ? {
            ...card,
            check: {
              dangerous: answer.dangerous === true,
              verdict,
              ...(testedAt === undefined ? {} : { testedAt }),
            },
          }
        : card,
    }
    if (next.type !== "card" || (!next.card.check && !stored)) return
    await sql`update bot.deliveries set card = ${sql.json(next as unknown as postgres.JSONValue)} where id = ${r.id}`
    r.card = next
  }

  /**
   * Skips alerts past their window. One that was queued in time and waited out its window was crowded out by
   * volume and counts toward the chat's summary. One that was already past its window when it was queued (the bot
   * or the indexer was behind) says nothing about volume, so it is marked summarized and never counted.
   */
  async function lateDrop(held: string[]) {
    const window = sql`case when alert = any(${LONG}) then interval '30 minutes' else interval '3 minutes' end`
    await sql`
      update bot.deliveries set status = 'skipped', summarized = (created_at >= event_ts + ${window})
      where status = 'pending' and alert <> 'announce' and event_ts < now() - ${window}
        and not id = any(${held}::uuid[])`
  }

  /** At a held card's deadline, what still waits for links has none: entries leave their card, empty cards go. */
  async function dropUnlinked() {
    await sql`
      update bot.deliveries
      set card = jsonb_set(card, '{entries}', coalesce((
        select jsonb_agg(e order by n)
        from jsonb_array_elements(card->'entries') with ordinality as x(e, n)
        where not e ? 'needsLink'), '[]'::jsonb))
      where status = 'pending' and send_after <= now()
        and jsonb_path_exists(card, '$.entries[*].needsLink')`
    // Marked summarized: a filtered alert says nothing about volume.
    await sql`
      update bot.deliveries set status = 'skipped', summarized = true
      where status = 'pending' and send_after <= now()
        and (card ? 'needsLink' or card->'entries' = '[]'::jsonb)`
  }

  async function throttledCheck(chatId: string) {
    const [s] = await sql<{ n: number }[]>`
      select count(*)::int as n from bot.deliveries
      where chat_id = ${chatId} and alert = 'summary' and created_at > now() - interval '1 hour'`
    if ((s?.n ?? 0) < 3) return
    const feeds = await sql<{ alert: AlertKind; n: number }[]>`
      select alert, count(*)::int as n from bot.deliveries
      where chat_id = ${chatId} and status = 'skipped' and alert not in ('summary', 'notice', 'announce')
        and created_at > now() - interval '1 hour'
        -- Dropped by the token check or by Links only, not by volume.
        and coalesce(error, '') not like 'token check:%'
        and not card ? 'needsLink' and card->'entries' is distinct from '[]'::jsonb
      group by alert order by n desc, alert`
    const total = feeds.reduce((a, f) => a + f.n, 0)
    if (feeds[0])
      await notify(chatId, "throttled", { top: feeds[0].alert, topCount: feeds[0].n, total })
  }

  async function summarize() {
    const rows = await sql<
      { chatId: string; chatType: ChatType; thread: number | null; n: number }[]
    >`
      select d.chat_id::text as "chatId", min(d.chat_type) as "chatType",
             max((c.settings->>'thread')::int) as thread, count(*)::int as n
      from bot.deliveries d left join bot.chats c on c.chat_id = d.chat_id
      where d.status = 'skipped' and not d.summarized and d.alert not in ('summary', 'notice')
        and (d.chat_type = 'private' or (c.active and c.removed_at is null))
        and not exists (
          select 1 from bot.deliveries s
          where s.chat_id = d.chat_id and s.alert = 'summary' and s.created_at > now() - interval '10 minutes')
      group by d.chat_id`
    for (const r of rows) {
      const html = `${r.n} alert${r.n === 1 ? "" : "s"} skipped in the last 10 min due to high volume.`
      const payload: Payload =
        r.chatType === "private"
          ? { type: "text", html, buttons: [[{ text: "My alerts", data: "al:u" }]] }
          : { type: "text", html }
      await sql.begin(async (tx) => {
        await tx`update bot.deliveries set summarized = true where chat_id = ${r.chatId} and status = 'skipped' and not summarized`
        await tx`
          insert into bot.deliveries (chat_id, chat_type, thread_id, alert, dedupe_key, priority, event_ts, card)
          values (${r.chatId}, ${r.chatType}, ${r.chatType === "supergroup" ? r.thread : null}, 'summary',
                  ${`summary:${Date.now()}:${r.chatId}`}, ${PRIORITY.summary}, now(), ${tx.json(payload as unknown as postgres.JSONValue)})`
      })
      if (r.chatType !== "private") await throttledCheck(r.chatId)
    }
  }

  async function topicBroken(r: PendingRow, reason: string) {
    const [c] = await sql<
      { kind: ChatType; settings: unknown }[]
    >`select kind, settings from bot.chats where chat_id = ${r.chat_id}`
    const s = readSettings(c?.settings, c?.kind ?? "supergroup")
    if ((r.thread_id ?? null) === (s.thread ?? null)) {
      await sql`update bot.chats set active = false, paused_reason = 'topic' where chat_id = ${r.chat_id}`
      await dropPending(r.chat_id, reason)
    } else {
      s.pausedRoutes = [...new Set([...(s.pausedRoutes ?? []), r.alert as AlertKind])]
      await sql`update bot.chats set settings = ${sql.json(s as unknown as postgres.JSONValue)} where chat_id = ${r.chat_id}`
      await dropPending(r.chat_id, reason, r.thread_id)
    }
    await notify(r.chat_id, `topic:${r.alert}`, { alert: r.alert as AlertKind })
  }

  /** A card that changed since this copy of it was read still needs an edit. */
  const changed = (r: PendingRow) =>
    sql`card <> ${sql.json(r.card as unknown as postgres.JSONValue)}`

  /** A failed edit is logged and given up; the message stays as it was. Chats are not paused for it. */
  async function settleEdit(r: PendingRow, res: SendResult) {
    const gap = r.chat_type === "private" ? 1000 : 3000
    if (res.ok || res.kind === "not_modified") {
      const photo = res.ok && res.photo !== undefined ? res.photo : (r.sent_photo ?? false)
      await sql`
        update bot.deliveries set edit_due = ${changed(r)}, sent_photo = ${photo}, attempts = 0
        where id = ${r.id}`
      nextAt.set(r.chat_id, now() + gap)
      return
    }
    if (res.kind === "retry_after") {
      nextAt.set(r.chat_id, now() + (res.retryAfter ?? 5) * 1000)
      return
    }
    const attempts = r.attempts + 1
    const retry = res.kind === "transient" && attempts < MAX_ATTEMPTS
    await sql`
      update bot.deliveries set edit_due = ${retry}, attempts = ${attempts}, error = ${res.description}
      where id = ${r.id}`
    if (!retry)
      deps.log("warn", "card edit failed", {
        chatId: r.chat_id,
        alert: r.alert,
        error: res.description,
      })
    if (retry) editAt.set(r.chat_id, now() + 5000)
    else nextAt.set(r.chat_id, now() + gap)
  }

  async function settle(r: PendingRow, res: SendResult) {
    if (r.message_id != null) return settleEdit(r, res)
    const gap = r.chat_type === "private" ? 1000 : 3000
    if (res.ok || res.kind === "not_modified") {
      const message = res.ok ? res.messageId : undefined
      // Only a token card can be edited. A NEW TOKENS card can gain entries while it is sent; it stays as sent.
      await sql`
        update bot.deliveries set status = 'sent', sent_at = now(), message_id = ${message ?? null},
          sent_photo = ${res.ok ? (res.photo ?? false) : false}, attempts = 0,
          edit_due = ${message !== undefined && r.card.type === "card"} and ${changed(r)}
        where id = ${r.id}`
      nextAt.set(r.chat_id, now() + gap)
      return
    }
    // A DM has no chat row, group rights or topics: any of these means the user can't be reached.
    const kind =
      r.chat_type === "private" && ["removed", "rights", "topic"].includes(res.kind)
        ? "blocked"
        : res.kind
    const reason = `${kind}: ${res.description}`
    if (r.alert === "announce" && ["blocked", "removed", "rights", "topic"].includes(kind)) {
      // Kept with its reason for /announcements, before the chat's queue is dropped below.
      await sql`
        update bot.deliveries set status = 'skipped', summarized = true, error = ${reason}
        where id = ${r.id}`
      // An announcement goes to the main thread. A closed main thread says nothing about the alerts' topics.
      if (kind === "topic") return
    }
    switch (kind) {
      case "retry_after":
        nextAt.set(r.chat_id, now() + (res.retryAfter ?? 5) * 1000)
        return
      case "transient": {
        const attempts = r.attempts + 1
        await sql`
          update bot.deliveries set attempts = ${attempts}, error = ${res.description},
            status = case when ${attempts}::int >= ${MAX_ATTEMPTS}::int then 'failed' else status end
          where id = ${r.id}`
        if (attempts >= MAX_ATTEMPTS) {
          deps.log("warn", "delivery failed after retries", {
            chatId: r.chat_id,
            alert: r.alert,
            attempts,
            error: res.description,
          })
        }
        nextAt.set(r.chat_id, now() + 5000)
        return
      }
      case "blocked":
        await sql`update bot.users set blocked_at = now() where platform_user_id = ${r.chat_id}`
        await dropPending(r.chat_id, reason)
        return
      case "removed":
        await sql`update bot.chats set removed_at = now(), active = false where chat_id = ${r.chat_id}`
        await dropPending(r.chat_id, reason)
        await notify(r.chat_id, "removed")
        return
      case "rights":
        await sql`update bot.chats set active = false, paused_reason = 'rights' where chat_id = ${r.chat_id}`
        await dropPending(r.chat_id, reason)
        await notify(r.chat_id, "rights")
        return
      case "topic":
        await topicBroken(r, reason)
        return
      case "migrated":
        if (res.migrateTo === undefined) {
          await failOther(r, res, gap)
          return
        }
        await migrate(r.chat_id, String(res.migrateTo))
        return
      default:
        await failOther(r, res, gap)
    }
  }

  async function failOther(r: PendingRow, res: { kind: string; description: string }, gap: number) {
    await sql`update bot.deliveries set status = 'failed', error = ${res.description} where id = ${r.id}`
    deps.report(new Error(`send failed (${res.kind}): ${res.description}`))
    nextAt.set(r.chat_id, now() + gap)
  }

  /** A group that became a supergroup gets a new chat id; its queue follows, in one transaction. */
  async function migrate(from: string, to: string) {
    await sql.begin(async (tx) => {
      await moveChat(tx, from, to)
      // Rows that already exist under the new id win; their old twins would collide on dedupe_key.
      await tx`
        delete from bot.deliveries d where d.chat_id = ${from} and d.status = 'pending'
          and exists (select 1 from bot.deliveries n where n.chat_id = ${to} and n.dedupe_key = d.dedupe_key)`
      await tx`
        update bot.deliveries set chat_id = ${to}, chat_type = 'supergroup'
        where chat_id = ${from} and status = 'pending'`
    })
  }

  return {
    async tick() {
      // Before the late drop, which would count a held PUMPING as skipped for volume.
      const t = now()
      const checked = deps.checkToken ? await gate(deps.checkToken, t) : null
      await lateDrop(checked?.held ?? [])
      await dropUnlinked()
      if (t - summarizedAt >= SUMMARY_EVERY_MS) {
        summarizedAt = t
        await summarize()
      }
      while (recent.length > 0 && recent[0]! <= t - 1000) recent.shift()
      const budget = Math.min(MAX_IN_FLIGHT, PER_SECOND - recent.length)
      if (budget <= 0) return
      // `w` is a marked alert waiting on the NEW TOKEN row `n`, single or grouped.
      const waits = sql`
        w.card ? 'released' and w.alert <> 'new' and w.status = 'pending'
        and n.alert = 'new' and n.status = 'pending' and n.chat_id = w.chat_id
        and (n.token = w.token or n.card->'entries' @> jsonb_build_array(jsonb_build_object('token', w.token)))`
      // A NEW TOKEN takes the priority of the most urgent alert waiting on it, so the wait can't make that one late.
      const heads = await sql<(PendingRow & { priority: number; created_at: Date })[]>`
        select distinct on (chat_id) id::text, chat_id::text, chat_type, thread_id, alert, token, card, attempts,
               least(priority, (select min(w.priority) from bot.deliveries w, bot.deliveries n
                                where n.id = d.id and ${waits})) as priority,
               created_at
        from bot.deliveries d
        where status = 'pending' and (send_after is null or send_after <= now())
          -- A deadline can pass between the drop above and this read.
          and not jsonb_path_exists(card, '$.**.needsLink')
          -- Only token alerts the check passed: one queued since that read waits for the next tick.
          ${checked ? sql`and (alert <> all(${CHECKED}) or token is null or card->>'type' <> 'card' or id = any(${checked.passed}::uuid[]))` : sql``}
          -- An alert released from a Links only hold, or queued beside one, follows its token's NEW TOKEN. Once
          -- that row is sent, skipped or failed, nothing holds it back.
          and not exists (select 1 from bot.deliveries w, bot.deliveries n where w.id = d.id and ${waits})
        order by chat_id, priority, created_at, event_ts`
      // Across chats, the most urgent heads go first when the global budget can't cover them all.
      const ready = heads
        .filter((r) => (nextAt.get(r.chat_id) ?? 0) <= t)
        .sort((a, b) => a.priority - b.priority || a.created_at.getTime() - b.created_at.getTime())
        .slice(0, budget)
      // Edits take what new alerts leave: none in a chat with an alert ready.
      if (ready.length < budget) {
        const busy = new Set(heads.map((r) => r.chat_id))
        const edits = await sql<(PendingRow & { priority: number; created_at: Date })[]>`
          select distinct on (chat_id) id::text, chat_id::text, chat_type, thread_id, alert, token, card,
                 attempts, priority, created_at, message_id::text, sent_photo
          from bot.deliveries where edit_due
          order by chat_id, sent_at`
        ready.push(
          ...edits
            .filter(
              (r) =>
                !busy.has(r.chat_id) &&
                Math.max(nextAt.get(r.chat_id) ?? 0, editAt.get(r.chat_id) ?? 0) <= t,
            )
            .slice(0, budget - ready.length),
        )
      }
      let settleFailed = false
      await Promise.all(
        ready.map(async (r) => {
          recent.push(now())
          // A new message only: an edit keeps what the sent card has.
          if (r.message_id == null)
            await stamp(r).catch((err) =>
              deps.log("warn", "token check not stored", { error: String(err) }),
            )
          const res = await deps.send(r)
          try {
            await settle(r, res)
          } catch (err) {
            // One chat's failed write must not stop the others, nor re-send this row on the next tick.
            settleFailed = true
            nextAt.set(r.chat_id, now() + 5000)
            try {
              limiter.fail("settle", err)
            } catch {
              // Reporting must never end the tick.
            }
          }
        }),
      )
      if (ready.length > 0 && !settleFailed) limiter.ok("settle")
    },
  }
}

/** Ticks every 250 ms, one tick at a time. Returns a stop function that resolves once the running tick ends. */
export function startSender(deps: SenderDeps): () => Promise<void> {
  const limiter = deps.limiter ?? createFailureLimiter({ report: deps.report, log: deps.log })
  const sender = createSender({ ...deps, limiter })
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void>
  const loop = async () => {
    try {
      await sender.tick()
      limiter.ok("sender")
    } catch (err) {
      try {
        limiter.fail("sender", err)
      } catch {
        // Reporting must never end the loop; the next tick retries.
      }
    }
    if (!stopped) timer = setTimeout(run, 250)
  }
  const run = () => {
    running = loop()
  }
  run()
  return () => {
    stopped = true
    clearTimeout(timer)
    return running
  }
}
