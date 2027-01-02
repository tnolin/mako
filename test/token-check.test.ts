import { readFileSync } from "node:fs"
import type postgres from "postgres"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Payload } from "../src/cards/card"
import type { Sql } from "../src/db"
import type { Notify } from "../src/delivery/notices"
import { loadAudience } from "../src/delivery/recipients"
import { createSender } from "../src/delivery/sender"
import { type CheckToken, createTokenCheck, type TokenAnswer } from "../src/token-check"
import { addChat, addUser } from "./helpers/bot"
import { resetDb, testDatabaseUrl } from "./helpers/db"

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/hyperbloom/token-check.json", import.meta.url), "utf8"),
)
const OCTOCHAN: string = fixture.token.address
const OTHER = "0x00000000000000000000000000000000000000d1"

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const answer = (isDangerous: boolean | null, verdict: string) => ({ isDangerous, verdict })
const flush = () => new Promise((r) => setTimeout(r, 10))

type Reply = () => Response | Promise<Response>

function client(reply: Reply = () => json(fixture)) {
  const c = {
    t: 1_000_000,
    reply,
    urls: [] as string[],
    keys: [] as (string | undefined)[],
    report: vi.fn(),
    logs: [] as string[],
  }
  const check = createTokenCheck({
    key: "secret-key",
    fetch: (async (url: string, init: RequestInit) => {
      c.urls.push(url)
      c.keys.push((init.headers as Record<string, string>)["api-key"])
      return c.reply()
    }) as typeof fetch,
    now: () => c.t,
    log: (_l, msg, extra) => c.logs.push(JSON.stringify([msg, extra])),
    report: c.report,
  })
  /** The answer once the request the first call started has ended. */
  const ask = async (token = OCTOCHAN): Promise<TokenAnswer> => {
    check(token)
    await flush()
    return check(token) as TokenAnswer
  }
  return { c, check, ask }
}

describe("the token check client", () => {
  it("asks for one token with the key and reads the documented response", async () => {
    const { c, check, ask } = client()
    expect(check(OCTOCHAN)).toBe("waiting")
    expect(await ask()).toEqual({
      dangerous: true,
      verdict: "taken",
      testedAt: Date.parse("2026-12-24T20:33:46Z"),
    })
    expect(c.urls).toEqual([`https://api.hyb.ag/token/v1/check?token=${OCTOCHAN}`])
    expect(c.keys).toEqual(["secret-key"])
  })

  it("sends one request however often a token is asked for while it runs (synthetic)", () => {
    const { c, check } = client(() => new Promise<Response>(() => {}))
    for (let i = 0; i < 50; i++) expect(check(OCTOCHAN)).toBe("waiting")
    expect(c.urls).toHaveLength(1)
  })

  it("keeps an answer for 10 minutes and a null answer for 30 seconds (synthetic)", async () => {
    const { c, ask } = client(() => json(answer(false, "ok")))
    await ask()
    c.t += 599_000
    await ask()
    expect(c.urls).toHaveLength(1)
    c.t += 1_000
    await ask()
    expect(c.urls).toHaveLength(2)
    c.reply = () => json(answer(null, "unknown"))
    await ask(OTHER)
    c.t += 29_000
    await ask(OTHER)
    expect(c.urls).toHaveLength(3)
    c.t += 1_000
    await ask(OTHER)
    expect(c.urls).toHaveLength(4)
  })

  it.each([
    ["401", () => json(answer(false, "ok"), 401)],
    ["429", () => json(answer(false, "ok"), 429)],
    ["503", () => json(answer(false, "ok"), 503)],
    ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
    ["a body that is not JSON", () => new Response("<html>")],
    ["no isDangerous", () => json({ verdict: "ok" })],
    ["a string isDangerous", () => json({ isDangerous: "false", verdict: "ok" })],
    ["a null body", () => json(null)],
  ] as [string, Reply][])("gives no answer on %s (synthetic)", async (_name, reply) => {
    const { c, ask } = client(reply)
    expect(await ask()).toEqual({ dangerous: null, verdict: "no answer" })
    expect(c.logs.join()).not.toContain("secret-key")
  })

  it.each([
    ["no sellTest", {}],
    ["a null sellTest", { sellTest: null }],
    ["a null testedAt", { sellTest: { testedAt: null } }],
    ["a testedAt that is not a date", { sellTest: { testedAt: "soon" } }],
  ])("reads no test time from %s (synthetic)", async (_name, body) => {
    const { ask } = client(() => json({ ...answer(false, "launch"), ...body }))
    expect(await ask()).toStrictEqual({ dangerous: false, verdict: "launch" })
  })

  it("limits a request to 3 seconds (synthetic)", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout")
    await client().ask()
    expect(timeout).toHaveBeenCalledWith(3000)
    timeout.mockRestore()
  })

  it("keeps the last answer while requests fail (synthetic)", async () => {
    const { c, ask } = client()
    await ask()
    c.reply = () => json({}, 503)
    c.t += 600_000
    expect(await ask()).toMatchObject({ dangerous: true, verdict: "taken" })
    c.t += 29_000
    await ask()
    expect(c.urls).toHaveLength(2)
    c.t += 1_000
    await ask()
    expect(c.urls).toHaveLength(3)
  })

  it("sends at most 190 requests in a minute (synthetic)", () => {
    const { c, check } = client(() => new Promise<Response>(() => {}))
    const tokens = Array.from({ length: 250 }, (_, i) => `0x${String(i).padStart(40, "0")}`)
    const got = tokens.map(check)
    expect(c.urls).toHaveLength(190)
    expect(got[189]).toBe("waiting")
    expect(got[190]).toEqual({ dangerous: null, verdict: "no answer" })
    c.t += 60_000
    expect(check(tokens[190]!)).toBe("waiting")
  })

  it("reports an outage once after 30 minutes, and again after a recovery (synthetic)", async () => {
    const { c, ask } = client(() => json({}, 503))
    for (let i = 0; i <= 31; i++) {
      await ask()
      c.t += 60_000
    }
    expect(c.report).toHaveBeenCalledExactlyOnceWith(
      "HyperBloom token check unavailable for 30 minutes",
    )
    c.reply = () => json(answer(false, "ok"))
    await ask()
    c.reply = () => json({}, 503)
    for (let i = 0; i <= 41; i++) {
      c.t += 60_000
      await ask()
    }
    expect(c.report).toHaveBeenCalledTimes(2)
  })
})

describe("PUMPING in the sender", () => {
  let sql: Sql
  const sent: { chat: string; alert: string; token: string | null }[] = []
  let answers: Record<string, TokenAnswer | "waiting">
  const asked: string[] = []

  beforeEach(async () => {
    await sql?.end()
    sql = await resetDb(testDatabaseUrl())
    sent.length = 0
    asked.length = 0
    answers = {}
  })
  afterAll(() => sql.end())

  let clock = 1_000_000
  const fake: CheckToken = (t) => {
    asked.push(t)
    return answers[t] ?? "waiting"
  }
  const notify = vi.fn<Notify>(async () => {})
  const sender = (checkToken: CheckToken | null = fake) =>
    createSender({
      sql,
      send: async (r) => {
        sent.push({ chat: r.chat_id, alert: r.alert, token: r.token })
        return { ok: true }
      },
      notify,
      log: () => {},
      report: () => {},
      now: () => (clock += 10_000),
      ...(checkToken ? { checkToken } : {}),
    })

  const DANGEROUS: TokenAnswer = { dangerous: true, verdict: "honeypot" }
  const SAFE: TokenAnswer = { dangerous: false, verdict: "ok" }
  const UNTESTED: TokenAnswer = { dangerous: null, verdict: "unknown" }

  async function queue(
    chatId: number,
    o: {
      token?: string
      dex?: boolean
      alert?: string
      ageMin?: number
      chatType?: string
      priority?: number
    } = {},
  ) {
    const card = {
      type: "card",
      card: { launchpadKey: o.dex ? "dexscreener" : "inkypump" },
    } as unknown as Payload
    const age = `${o.ageMin ?? 0} minutes`
    const alert = o.alert ?? "pumping"
    await sql`
      insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, created_at, card)
      values (${chatId}, ${o.chatType ?? "private"}, ${alert}, ${o.token ?? OCTOCHAN},
              ${`${alert}:${Math.random()}`}, ${o.priority ?? 3}, now() - ${age}::interval, now() - ${age}::interval,
              ${sql.json(card as unknown as postgres.JSONValue)})`
  }
  const rows = () =>
    sql<{ status: string; error: string | null; summarized: boolean }[]>`
      select status, error, summarized from bot.deliveries where alert <> 'summary' order by created_at`

  describe.each([
    ["launchpad", false],
    ["DexScreener", true],
  ])("for a %s token", (_kind, dex) => {
    it("is not sent when the token is dangerous (synthetic)", async () => {
      await queue(1, { dex })
      answers[OCTOCHAN] = DANGEROUS
      await sender().tick()
      expect(sent).toEqual([])
      expect(await rows()).toEqual([
        { status: "skipped", error: "token check: honeypot", summarized: true },
      ])
    })

    it("is sent when the token is not dangerous (synthetic)", async () => {
      await queue(1, { dex })
      answers[OCTOCHAN] = SAFE
      await sender().tick()
      expect(sent).toHaveLength(1)
    })

    it("is dropped on an unknown verdict marked dangerous (synthetic)", async () => {
      await queue(1, { dex })
      answers[OCTOCHAN] = { dangerous: true, verdict: "unknown" }
      await sender().tick()
      expect(sent).toEqual([])
    })
  })

  it.each([
    ["null", UNTESTED],
    ["no answer", { dangerous: null, verdict: "no answer" }],
  ])("sends a launchpad token on %s (synthetic)", async (_name, a) => {
    await queue(1)
    answers[OCTOCHAN] = a
    await sender().tick()
    expect(sent).toHaveLength(1)
  })

  it.each([
    ["null", UNTESTED],
    ["no answer", { dangerous: null, verdict: "no answer" }],
    ["a request still running", "waiting" as const],
  ])("holds another token on %s, then sends it once it is safe (synthetic)", async (_name, a) => {
    await queue(1, { dex: true })
    answers[OCTOCHAN] = a
    const s = sender()
    await s.tick()
    expect(sent).toEqual([])
    expect((await rows())[0]!.status).toBe("pending")
    answers[OCTOCHAN] = SAFE
    await s.tick()
    expect(sent).toHaveLength(1)
  })

  it("drops a held PUMPING after 3 minutes, outside the high volume summary (synthetic)", async () => {
    await queue(1, { dex: true, ageMin: 4 })
    answers[OCTOCHAN] = UNTESTED
    await sender().tick()
    expect(await rows()).toEqual([
      { status: "skipped", error: "token check: unknown", summarized: true },
    ])
    expect(await sql`select 1 from bot.deliveries where alert = 'summary'`).toHaveLength(0)
  })

  it("leaves dropped PUMPING out of the admin's high volume notice (synthetic)", async () => {
    await addChat(sql, -100, "supergroup")
    await sql`
      insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, status, card)
      select -100, 'supergroup', 'summary', 'old:' || n, 6, now(), 'sent', '{}'
      from generate_series(1, 3) n`
    // Old enough that the sender queues a new summary for this chat.
    await sql`update bot.deliveries set created_at = now() - interval '20 minutes'`
    await queue(-100, { chatType: "supergroup", dex: true })
    await queue(-100, { chatType: "supergroup", alert: "new", token: OTHER, ageMin: 4 })
    await sql`update bot.deliveries set created_at = event_ts where status = 'pending'`
    await sql`update bot.deliveries set created_at = created_at - interval '1 second' where alert = 'new'`
    answers[OCTOCHAN] = DANGEROUS
    await sender().tick()
    expect(notify).toHaveBeenCalledExactlyOnceWith("-100", "throttled", {
      top: "new",
      topCount: 1,
      total: 1,
    })
  })

  it("keeps a held PUMPING out of the summary when its 3 minutes end during a tick (synthetic)", async () => {
    await queue(1, { dex: true })
    await sql`update bot.deliveries set event_ts = now() - interval '179.7 seconds', created_at = now() - interval '179.7 seconds'`
    // The check runs between the sender's two reads of the queue.
    const slow: CheckToken = () => {
      const end = Date.now() + 600
      while (Date.now() < end);
      return UNTESTED
    }
    const s = sender(slow)
    await s.tick()
    expect((await rows())[0]!.status).toBe("pending")
    await s.tick()
    expect(await rows()).toEqual([
      { status: "skipped", error: "token check: unknown", summarized: true },
    ])
  })

  it("does not count a dropped PUMPING toward the hourly limit (synthetic)", async () => {
    await queue(1, { dex: true })
    answers[OCTOCHAN] = DANGEROUS
    await sender().tick()
    const aud = await loadAudience(sql, [OCTOCHAN])
    expect(aud.lastPump.size).toBe(0)
  })

  it("always sends a verified token, without asking (synthetic)", async () => {
    await sql`insert into bot.verified (kind, address) values ('token', ${OCTOCHAN})`
    await queue(1, { dex: true })
    answers[OCTOCHAN] = DANGEROUS
    await sender().tick()
    expect(sent).toHaveLength(1)
    expect(asked).toEqual([])
  })

  it("always sends to a DM that watches the token, and drops the others (synthetic)", async () => {
    const id = await addUser(sql, 1)
    await addUser(sql, 2)
    await sql`insert into bot.subscriptions (user_id, kind, target) values (${id}, 'watch', ${OCTOCHAN})`
    await queue(1, { dex: true })
    await queue(2, { dex: true })
    answers[OCTOCHAN] = DANGEROUS
    await sender().tick()
    expect(sent.map((r) => r.chat)).toEqual(["1"])
  })

  it("always sends to a group that watches the token (synthetic)", async () => {
    await addChat(sql, -100, "supergroup")
    await sql`insert into bot.chat_token_watches (chat_id, target) values (-100, ${OCTOCHAN})`
    await queue(-100, { chatType: "supergroup" })
    await queue(-200, { chatType: "supergroup" })
    answers[OCTOCHAN] = DANGEROUS
    await sender().tick()
    expect(sent.map((r) => r.chat)).toEqual(["-100"])
  })

  it("asks nothing for NEW TOKEN (synthetic)", async () => {
    await queue(1, { alert: "new" })
    answers[OCTOCHAN] = DANGEROUS
    await sender().tick()
    expect(sent).toHaveLength(1)
    expect(asked).toEqual([])
  })

  it("delays no other alert while a check runs, in the same chat or another (synthetic)", async () => {
    await queue(1, { priority: 0 })
    await queue(1, { alert: "bonding", token: OTHER })
    await queue(2, { alert: "devsell", token: OTHER })
    answers[OTHER] = SAFE
    await sender().tick()
    expect(sent.map((r) => r.alert).sort()).toEqual(["bonding", "devsell"])
  })

  it("asks once per token for all its chats (synthetic)", async () => {
    for (const chat of [1, 2, 3]) await queue(chat, { dex: true })
    const { c, check } = client(() => json(answer(false, "ok")))
    const s = sender(check)
    await s.tick()
    await flush()
    await s.tick()
    expect(sent).toHaveLength(3)
    expect(c.urls).toHaveLength(1)
  })

  it("sends PUMPING unchecked without a key (synthetic)", async () => {
    await queue(1, { dex: true })
    await sender(null).tick()
    expect(sent).toHaveLength(1)
  })
})
