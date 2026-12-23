import type { Sql } from "../db"
import { BATCH_SIZE, type DexScreener, type DexToken } from "../dexscreener"
import type { Logger } from "../log"
import { NATIVE } from "../prices"
import { QUOTE_ASSETS } from "../quotes"
import { dexPumping, dexTarget, type History, readCheck } from "../rules/dex"
import { targetHits } from "../rules/mcap"
import { PumpArm } from "../rules/pump-arm"
import type { Candidate } from "../rules/types"
import { upcomingHold } from "../upcoming"
import { write } from "./poller"
import { loadAudience, route } from "./recipients"

const EVERY_MS = 60_000
/** The pool lists are read every other tick. */
const FIND_EVERY_S = 110
/** A token leaves the checks after this long off the pool lists, unless someone watches it. */
const LISTED_S = 3600
const WETH = "0x4200000000000000000000000000000000000006"
/** The pools holding these two cover Ink's busy tokens. */
const PAIRED_WITH = [WETH, NATIVE]
/** DexScreener allows 60 requests a minute; lookups people ask for take up to 20 of them. */
const REQUESTS_PER_TICK = 35
const OUTAGE_S = 30 * 60

export type DexCheckDeps = {
  sql: Sql
  dex: DexScreener
  log: Logger
  /** Told once when requests have failed for 30 minutes. */
  report: (message: string) => void
  /** Unix seconds; tests set it. */
  now?: () => number
}

/** Watched tokens with no launch event, which the event poller never alerts on. */
const watchedTokens = async (sql: Sql): Promise<string[]> =>
  (
    await sql<{ target: string }[]>`
      select w.target from (
        select target from bot.subscriptions where kind = 'watch'
        union select target from bot.chat_token_watches
      ) w
      where not exists (
        select 1 from indexer.events e where e.entity = w.target and e.type = 'launchpad.launch')`
  ).map((r) => r.target)

/** The tokens among `found` that have no launch event. */
const unlaunched = async (sql: Sql, found: string[]): Promise<string[]> => {
  if (found.length === 0) return []
  const launched = new Set(
    (
      await sql<{ entity: string }[]>`
        select entity from indexer.events
        where entity = any(${found}) and type = 'launchpad.launch'`
    ).map((r) => r.entity),
  )
  return found.filter((a) => !launched.has(a))
}

/**
 * PUMPING and MCAP TARGET for tokens with no launch event, from DexScreener. `tick` checks them once. The histories
 * and the re-arm state are in memory; the hourly limit is read from the sent alerts, so a restart repeats none.
 */
export function createDexChecks(deps: DexCheckDeps) {
  const { sql, dex, log, report } = deps
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000))
  const histories = new Map<string, History>()
  const checkedAt = new Map<string, number>()
  const pumps = new PumpArm()
  let seq = 0
  const outage = { since: 0, reported: false }
  /** Token → when it was last on a pool list. */
  const listed = new Map<string, number>()
  let foundAt = 0

  function health(ok: boolean) {
    if (ok) {
      outage.since = 0
      outage.reported = false
      return
    }
    outage.since ||= now()
    if (!outage.reported && now() - outage.since >= OUTAGE_S) {
      outage.reported = true
      report("DexScreener unavailable for 30 minutes")
    }
  }

  /** The alerts one batch of tokens owes, written as the poller writes its own. */
  async function alert(tokens: DexToken[]) {
    const ts = now()
    const armed = new Set(
      (
        await sql<{ target: string }[]>`
          select target from bot.subscriptions
          where target = any(${tokens.map((t) => t.address)}) and target_usd is not null
          union select target from bot.chat_token_watches
          where target = any(${tokens.map((t) => t.address)}) and target_usd is not null`
      ).map((r) => r.target),
    )
    const cands: Candidate[] = []
    const held = await upcomingHold(sql)
    for (const t of tokens) {
      const { history, healthy, reading } = readCheck(histories.get(t.address), t, ts)
      histories.set(t.address, history)
      if (!healthy || !reading || held(t.address, [t.name, t.ticker])) continue
      // Route takes one alert per event and chat, so every check of a token is its own event.
      const eventId = String(++seq)
      cands.push(dexPumping(t, reading, ts, eventId))
      if (!armed.has(t.address)) continue
      for (const r of await targetHits(sql, t.address, ts, t.mcap!))
        cands.push(dexTarget(t, r, ts, eventId))
    }
    if (cands.length === 0) return
    const aud = await loadAudience(sql, [...new Set(cands.map((c) => c.target))], ts)
    const draft = pumps.draft()
    await write(sql, route(cands, aud, draft), null)
    draft.commit()
  }

  /** Refreshes the tokens on the pool lists. A list that fails leaves its tokens until they are an hour old. */
  async function find() {
    if (now() - foundAt < FIND_EVERY_S) return
    foundAt = now()
    for (const paired of PAIRED_WITH) {
      try {
        for (const a of await dex.pairedWith(paired))
          if (a !== NATIVE && !QUOTE_ASSETS[a]) listed.set(a, now())
      } catch (err) {
        log("warn", "DexScreener pool list failed", { error: String(err) })
      }
    }
  }

  async function tick(): Promise<void> {
    await find()
    for (const [a, seen] of listed) if (now() - seen > LISTED_S) listed.delete(a)
    const watched = new Set(await watchedTokens(sql))
    const found = await unlaunched(
      sql,
      [...listed.keys()].filter((a) => !watched.has(a)),
    )
    // Watched tokens first; within each group the ones checked longest ago, so over the request limit every one
    // is still reached in turn.
    const oldest = (a: string, b: string) => (checkedAt.get(a) ?? 0) - (checkedAt.get(b) ?? 0)
    const all = [...[...watched].sort(oldest), ...found.sort(oldest)]
    const due = all.slice(0, REQUESTS_PER_TICK * BATCH_SIZE)
    const kept = new Set(all)
    for (const k of [...histories.keys()])
      if (!kept.has(k)) {
        histories.delete(k)
        checkedAt.delete(k)
      }
    for (let i = 0; i < due.length; i += BATCH_SIZE) {
      const batch = due.slice(i, i + BATCH_SIZE)
      for (const a of batch) checkedAt.set(a, now())
      let tokens: DexToken[]
      try {
        tokens = await dex.tokens(batch)
      } catch (err) {
        log("warn", "DexScreener request failed", { error: String(err) })
        health(false)
        continue
      }
      health(true)
      await alert(tokens.filter((t) => batch.includes(t.address)))
    }
  }

  return { tick }
}

/** Checks every 60 seconds, apart from the event poller and the sender. Returns a stop function. */
export function startDexChecks(deps: DexCheckDeps): () => void {
  const checks = createDexChecks(deps)
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const loop = async () => {
    const started = Date.now()
    try {
      await checks.tick()
    } catch (err) {
      deps.log("error", "DexScreener checks failed", { error: String(err) })
    }
    if (!stopped) timer = setTimeout(loop, Math.max(1000, EVERY_MS - (Date.now() - started)))
  }
  void loop()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
