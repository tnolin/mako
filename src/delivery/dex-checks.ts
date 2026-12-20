import type { Sql } from "../db"
import { BATCH_SIZE, type DexScreener, type DexToken } from "../dexscreener"
import type { Logger } from "../log"
import { dexPumping, dexTarget, type History, readCheck } from "../rules/dex"
import { targetHits } from "../rules/mcap"
import { PumpArm } from "../rules/pump-arm"
import type { Candidate } from "../rules/types"
import { write } from "./poller"
import { loadAudience, route } from "./recipients"

const EVERY_MS = 60_000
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
    for (const t of tokens) {
      const { history, healthy, reading } = readCheck(histories.get(t.address), t, ts)
      histories.set(t.address, history)
      if (!healthy || !reading) continue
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

  async function tick(): Promise<void> {
    const watched = await watchedTokens(sql)
    // The tokens checked longest ago go first, so over the request limit every one is still reached in turn.
    const due = watched
      .sort((a, b) => (checkedAt.get(a) ?? 0) - (checkedAt.get(b) ?? 0))
      .slice(0, REQUESTS_PER_TICK * BATCH_SIZE)
    for (const k of [...histories.keys()])
      if (!watched.includes(k)) {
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
