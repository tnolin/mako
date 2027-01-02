import { clean } from "./format"
import type { Logger } from "./log"
import { cappedJson } from "./prices"

const API = "https://api.hyb.ag/token/v1/check"
const MAX_BYTES = 64 * 1024
const TIMEOUT_MS = 3000
/** How long a true or false answer is used. */
const KEEP_MS = 10 * 60_000
/** A null answer or a failed request is asked again after this long. */
const RETRY_MS = 30_000
/** A key may ask 300 times a minute. */
const PER_MINUTE = 190
const OUTAGE_MS = 30 * 60_000
const FORGET_MS = 24 * 3600_000
/** How long a lookup waits for answers that are not in memory: until their requests have ended. */
export const WAIT_MS = TIMEOUT_MS + 500
const POLL_MS = 50

/** `dangerous` is null when HyperBloom does not know, or gave no answer: it never means safe. */
export type TokenAnswer = {
  dangerous: boolean | null
  verdict: string
  /** When HyperBloom ran its test buy and sale, in ms. */
  testedAt?: number
}

/**
 * The answer for a token without waiting for one: "waiting" while its request runs, started here when the stored
 * answer is missing or old.
 */
export type CheckToken = (token: string) => TokenAnswer | "waiting"

const NONE: TokenAnswer = { dangerous: null, verdict: "no answer" }

/** HyperBloom's token check (ADR 0043): one request per token at a time, answers kept in memory. */
export function createTokenCheck(deps: {
  key: string
  fetch?: typeof fetch
  now?: () => number
  log: Logger
  /** Told once when requests have failed for 30 minutes. */
  report: (message: string) => void
}): CheckToken {
  const { key, fetch: f = fetch, now = Date.now, log, report } = deps
  const cache = new Map<string, { at: number; until: number; answer: TokenAnswer }>()
  const running = new Set<string>()
  let asked: number[] = []
  const outage = { since: 0, reported: false }

  function failed(err: unknown) {
    log("warn", "token check failed", { error: String(err) })
    outage.since ||= now()
    if (!outage.reported && now() - outage.since >= OUTAGE_MS) {
      outage.reported = true
      report("HyperBloom token check unavailable for 30 minutes")
    }
  }

  async function request(token: string): Promise<TokenAnswer> {
    const res = await f(`${API}?token=${token}`, {
      headers: { "api-key": key },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    })
    if (!res.ok) throw new Error(`HyperBloom HTTP ${res.status}`)
    const body = (await cappedJson(res, MAX_BYTES)) as Record<string, unknown> | null
    const dangerous = body?.isDangerous
    if (dangerous !== null && typeof dangerous !== "boolean")
      throw new Error("HyperBloom response has no isDangerous")
    const verdict = typeof body?.verdict === "string" ? clean(body.verdict, 32) : ""
    const test = body?.sellTest as { testedAt?: unknown } | null | undefined
    const testedAt = typeof test?.testedAt === "string" ? Date.parse(test.testedAt) : Number.NaN
    return {
      dangerous,
      verdict: verdict || "unknown",
      ...(Number.isNaN(testedAt) ? {} : { testedAt }),
    }
  }

  function store(token: string, answer: TokenAnswer, keepMs: number) {
    for (const [k, v] of cache) if (now() - v.at >= FORGET_MS) cache.delete(k)
    cache.set(token, { at: now(), until: now() + keepMs, answer })
  }

  async function run(token: string) {
    try {
      const answer = await request(token)
      outage.since = 0
      outage.reported = false
      store(token, answer, answer.dangerous === null ? RETRY_MS : KEEP_MS)
    } catch (err) {
      failed(err)
      // The last true or false answer stands in during an outage.
      const last = cache.get(token)?.answer
      store(token, last && last.dangerous !== null ? last : NONE, RETRY_MS)
    } finally {
      running.delete(token)
    }
  }

  return (token) => {
    if (running.has(token)) return "waiting"
    const hit = cache.get(token)
    if (hit && now() < hit.until) return hit.answer
    asked = asked.filter((t) => now() - t < 60_000)
    if (asked.length >= PER_MINUTE) return hit?.answer ?? NONE
    asked.push(now())
    running.add(token)
    void run(token)
    return "waiting"
  }
}

/**
 * The verdicts of the tokens HyperBloom marks as dangerous (ADR 0046): at once when every answer is in memory, else
 * a promise that ends when they all are, or after `waitMs`. A token without an answer is left out. `seen` gets every
 * answer that arrived, dangerous or not.
 */
export function dangerVerdicts(
  check: CheckToken | undefined,
  tokens: string[],
  waitMs = WAIT_MS,
  seen?: Map<string, TokenAnswer>,
): Map<string, string> | Promise<Map<string, string>> {
  const found = new Map<string, string>()
  let waiting = check ? tokens : []
  const read = () => {
    waiting = waiting.filter((token) => {
      const a = check!(token)
      if (a === "waiting") return true
      seen?.set(token, a)
      if (a.dangerous === true) found.set(token, a.verdict)
      return false
    })
    return waiting.length === 0
  }
  if (read()) return found
  const end = Date.now() + waitMs
  return (async () => {
    do await new Promise((r) => setTimeout(r, POLL_MS))
    while (!read() && Date.now() < end)
    return found
  })()
}
