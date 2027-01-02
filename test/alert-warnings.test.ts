import type postgres from "postgres"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import type { Card, Payload } from "../src/cards/card"
import type { Sql } from "../src/db"
import { createSender } from "../src/delivery/sender"
import { opensLaunchpad } from "../src/delivery/viewer"
import { tradeTarget } from "../src/launchpads"
import { CAPTION_MAX, captionLength } from "../src/platforms/telegram/images"
import { createSend } from "../src/platforms/telegram/send"
import { type CheckToken, createTokenCheck, type TokenAnswer } from "../src/token-check"
import { addChat, addUser } from "./helpers/bot"
import { resetDb, testDatabaseUrl } from "./helpers/db"
import { testImages } from "./helpers/images"

const TOKEN = "0x00000000000000000000000000000000000000c1"
const OTHER = "0x00000000000000000000000000000000000000c2"
const BACKDOOR = "0x48041f42f403dbb5def3da39f03f444fdf89c3b2"
const HOUR = 3_600_000
const CHECKED = ["big", "devsell", "bonding", "bonded", "mcap", "pumping"]

const flagged = (label: string) =>
  `🚨 <b>WARNING:</b> This token was flagged as <b>${label}</b> by <a href="https://docs.hyb.ag/trading/token-check">HyperBloom</a>.`
const milder = (head: string, text: string) =>
  `⚠️ <b>${head}:</b> ${text} Checked by <a href="https://docs.hyb.ag/trading/token-check">HyperBloom</a>.`

const DANGEROUS: TokenAnswer = { dangerous: true, verdict: "honeypot" }
const VERDICTS: [string, TokenAnswer, string | null][] = [
  ["honeypot", DANGEROUS, flagged("Honeypot")],
  ["fake", { dangerous: true, verdict: "fake" }, flagged("Fake balance")],
  ["farm", { dangerous: true, verdict: "farm" }, flagged("Volume farm")],
  [
    "launch",
    { dangerous: false, verdict: "launch", testedAt: 1_000_000 },
    milder("Launch tax", "Buying is expensive for now."),
  ],
  [
    "early",
    { dangerous: false, verdict: "early", testedAt: 1_000_000 },
    milder("Early sell cost", "Selling right away costs a lot."),
  ],
  [
    "costly",
    { dangerous: false, verdict: "costly" },
    milder("High trading cost", "A test trade lost over 15%."),
  ],
  [
    "pool",
    { dangerous: false, verdict: "pool" },
    milder("Pool problem", "Some sales may pay nothing."),
  ],
  ["ok", { dangerous: false, verdict: "ok" }, null],
  ["unknown", { dangerous: null, verdict: "unknown" }, null],
  ["no answer", { dangerous: null, verdict: "no answer" }, null],
  ["launch without a false", { dangerous: null, verdict: "launch" }, null],
  ["constructor", { dangerous: false, verdict: "constructor" }, null],
]

type Sent = { chat: number; text: string; buttons: { text: string; url?: string }[] }

let sql: Sql
let sent: Sent[]
let answers: Record<string, TokenAnswer | "waiting">
let asked: string[]
let clock: number

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
  sent = []
  asked = []
  answers = {}
  clock = 1_000_000
})
afterAll(() => sql.end())

const fake: CheckToken = (t) => {
  asked.push(t)
  return answers[t] ?? "waiting"
}

const push = (chat: number, text: string, o: { reply_markup?: unknown }) => {
  const kb = o.reply_markup as { inline_keyboard: Sent["buttons"][] } | undefined
  sent.push({ chat, text, buttons: kb?.inline_keyboard.flat() ?? [] })
}

function sender(checkToken: CheckToken | null = fake) {
  const api = {
    sendMessage: async (chat: number, text: string, o: object) => {
      push(chat, text, o)
      return { message_id: sent.length }
    },
    editMessageText: async (chat: number, _id: number, text: string, o: object) => {
      push(chat, text, o)
      return true
    },
  }
  return createSender({
    sql,
    send: createSend(api as never, {
      linksBase: "https://go.makobot.xyz",
      botUsername: "makoinkbot",
      images: testImages().images,
      opensLaunchpad: (chat) => opensLaunchpad(sql, chat),
    }),
    notify: async () => {},
    log: () => {},
    report: () => {},
    now: () => clock,
    ...(checkToken ? { checkToken } : {}),
  })
}

/** One tick, then enough time for a chat's send gap. */
async function tick(s: ReturnType<typeof sender>, ms = 0) {
  clock += ms
  await s.tick()
}

async function queue(
  chat: number,
  o: {
    alert?: string
    token?: string
    dex?: boolean
    ageSec?: number
    card?: Partial<Card>
  } = {},
) {
  const alert = o.alert ?? "big"
  const token = o.token ?? TOKEN
  const card: Card = {
    alert: alert as Card["alert"],
    title: "ALERT",
    ticker: "EXAMPLE",
    name: "Example Token",
    launchpad: "Hookit",
    launchpadKey: o.dex ? "dexscreener" : "inkypump",
    rows: [["mcap", "$184K"]],
    links: [],
    token,
    imageUrl: null,
    ...o.card,
  }
  const payload: Payload = { type: "card", card, image: false }
  const age = `${o.ageSec ?? 0} seconds`
  await sql`
    insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, created_at, card)
    values (${chat}, ${chat > 0 ? "private" : "supergroup"}, ${alert}, ${token}, ${`${alert}:${Math.random()}`}, 3,
            now() - ${age}::interval, now() - ${age}::interval, ${sql.json(payload as unknown as postgres.JSONValue)})`
}

const rows = () =>
  sql<{ status: string; error: string | null }[]>`
    select status, error from bot.deliveries where alert <> 'summary' order by created_at`

const first = () => sent[0]!.buttons[0]!
const open = (url: string, launchpad = "hookit") => {
  const u = new URL(url)
  return tradeTarget(new Map([[TOKEN, launchpad]]), {})(TOKEN, u.searchParams.has("new"))
}
const HYPERBLOOM = `https://www.hyb.ag/token/${TOKEN}`

describe.each(CHECKED)("%s alerts", (alert) => {
  it.each(VERDICTS)("with a %s answer (synthetic)", async (_name, answer, line) => {
    answers[TOKEN] = answer
    await queue(1, { alert })
    await tick(sender())
    if (alert === "pumping" && answer.dangerous === true) {
      expect(sent).toEqual([])
      expect(await rows()).toEqual([{ status: "skipped", error: `token check: ${answer.verdict}` }])
      return
    }
    const lines = sent[0]!.text.split("\n")
    const ca = lines.indexOf(`CA   <code>${TOKEN}</code>`)
    if (line) expect(lines.slice(ca - 3, ca)).toEqual(["", line, ""])
    else expect(sent[0]!.text).not.toMatch(/WARNING|HyperBloom/)
    expect(first().text).toBe(answer.dangerous === true ? "Chart" : "Trade")
    expect(await open(first().url!)).toBe(HYPERBLOOM)
  })
})

describe("the line", () => {
  it("stands before the same-name warning (synthetic)", async () => {
    await sql`insert into bot.verified (kind, address, name, ticker) values ('token', ${OTHER}, 'Example Token', 'EXAMPLE')`
    answers[TOKEN] = DANGEROUS
    await queue(1)
    const api = { sendMessage: async (c: number, t: string, o: object) => push(c, t, o) }
    const send = createSend(api as never, {
      linksBase: "https://go.makobot.xyz",
      botUsername: "makoinkbot",
      images: testImages().images,
      sameName: async () => ({
        kind: "token",
        field: "TICKER",
        name: "Example Token",
        address: OTHER,
      }),
    })
    await createSender({
      sql,
      send,
      notify: async () => {},
      log: () => {},
      report: () => {},
      checkToken: fake,
    }).tick()
    expect(sent[0]!.text).toContain(`${flagged("Honeypot")}\n\n<b>⚠ SAME`)
  })

  it("is not asked for on NEW TOKEN (synthetic)", async () => {
    answers[TOKEN] = DANGEROUS
    await queue(1, { alert: "new" })
    await tick(sender())
    expect(asked).toEqual([])
    expect(sent[0]!.text).not.toContain("WARNING")
    expect(first().text).toBe("Trade")
  })

  it("is not added to a token with a hand-kept warning (synthetic)", async () => {
    answers[BACKDOOR] = DANGEROUS
    await queue(1, { token: BACKDOOR })
    await tick(sender())
    expect(asked).toEqual([])
    expect(sent[0]!.text).toContain("hidden backdoor")
    expect(sent[0]!.text).not.toContain("HyperBloom")
    expect(sent[0]!.buttons.map((b) => b.text)).toEqual(["Watch", "Mute"])
  })

  it.each(CHECKED)(
    "is never asked for on a verified token's %s alert (synthetic)",
    async (alert) => {
      await sql`insert into bot.verified (kind, address) values ('token', ${TOKEN})`
      answers[TOKEN] = DANGEROUS
      await queue(1, { alert })
      await tick(sender())
      expect(asked).toEqual([])
      expect(sent[0]!.text).not.toContain("WARNING")
      expect(first().text).toBe("Trade")
    },
  )

  it("is on a watched token's PUMPING, in a DM and a group (synthetic)", async () => {
    const id = await addUser(sql, 1)
    await sql`insert into bot.subscriptions (user_id, kind, target) values (${id}, 'watch', ${TOKEN})`
    await addChat(sql, -100, "supergroup")
    await sql`insert into bot.chat_token_watches (chat_id, target) values (-100, ${TOKEN})`
    answers[TOKEN] = DANGEROUS
    await queue(1, { alert: "pumping", dex: true })
    await queue(-100, { alert: "pumping", dex: true })
    await tick(sender())
    expect(sent.map((m) => m.chat).sort((a, b) => a - b)).toEqual([-100, 1])
    for (const m of sent) {
      expect(m.text).toContain(flagged("Honeypot"))
      expect(m.buttons[0]!.text).toBe("Chart")
    }
  })

  it("keeps a long card within the caption limit by sending it as text (synthetic)", async () => {
    answers[TOKEN] = DANGEROUS
    await queue(1, { card: { rows: [["mcap", "x".repeat(CAPTION_MAX)]], imageUrl: "https://i/x" } })
    await tick(sender())
    expect(captionLength(sent[0]!.text)).toBeGreaterThan(CAPTION_MAX)
    expect(sent[0]!.text).toContain(flagged("Honeypot"))
  })
})

describe("the Chart button", () => {
  it("opens HyperBloom in a chat whose links are set to launchpad (synthetic)", async () => {
    await addChat(sql, -100, "supergroup")
    await sql`update bot.chats set settings = settings || '{"links": "launchpad"}' where chat_id = -100`
    answers[TOKEN] = DANGEROUS
    answers[OTHER] = { dangerous: false, verdict: "costly" }
    await queue(-100)
    const s = sender()
    await tick(s)
    expect(first().text).toBe("Chart")
    expect(await open(first().url!)).toBe(HYPERBLOOM)
    await queue(-100, { token: OTHER })
    await tick(s, 5000)
    // HyperBloom can't trade an InkyPump token, so the redirect still opens InkyPump for it.
    expect(await open(first().url!, "inkypump")).toContain("inkypump.com")
    // A milder verdict keeps the chat's own link.
    expect(sent[1]!.buttons[0]!.text).toBe("Trade")
    expect(sent[1]!.buttons[0]!.url).toContain("new=1")
  })
})

describe("waiting for the answer", () => {
  it("sends the alert without a line after 3.5 seconds (synthetic)", async () => {
    await queue(1)
    const s = sender()
    await tick(s)
    await tick(s, 3499)
    expect(sent).toEqual([])
    await tick(s, 1)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).not.toContain("HyperBloom")
    expect(first().text).toBe("Trade")
  })

  it("adds the line when the answer arrives in time (synthetic)", async () => {
    await queue(1)
    const s = sender()
    await tick(s)
    answers[TOKEN] = DANGEROUS
    await tick(s, 1000)
    expect(sent[0]!.text).toContain(flagged("Honeypot"))
  })

  it("holds up no other alert (synthetic)", async () => {
    await queue(1)
    await queue(1, { token: OTHER, alert: "new" })
    await queue(2, { token: OTHER })
    answers[OTHER] = { dangerous: false, verdict: "ok" }
    await tick(sender())
    expect(sent.map((m) => m.chat).sort()).toEqual([1, 2])
  })

  it.each([
    ["big", 179],
    ["pumping", 179],
    ["mcap", 1799],
  ])(
    "never drops a %s alert whose window ends during the wait (synthetic)",
    async (alert, ageSec) => {
      await queue(1, { alert, ageSec })
      const s = sender()
      await tick(s)
      await sql`update bot.deliveries set event_ts = event_ts - interval '5 seconds'`
      await tick(s, 2000)
      expect((await rows())[0]!.status).toBe("pending")
      await tick(s, 1500)
      expect(sent).toHaveLength(1)
    },
  )

  it("does not wait for a token that was already past its window (synthetic)", async () => {
    await queue(1, { ageSec: 1900 })
    await tick(sender())
    expect(asked).toEqual([TOKEN])
    expect(sent.filter((m) => m.text.includes("ALERT"))).toEqual([])
    expect((await rows())[0]!.status).toBe("skipped")
  })

  it.each([
    ["slow", () => new Promise<Response>(() => {})],
    ["failed", async () => new Response("", { status: 503 })],
    ["rate-limited by HyperBloom", async () => new Response("", { status: 429 })],
    ["null", async () => Response.json({ isDangerous: null, verdict: "unknown" })],
  ])("sends the alert when the request is %s (synthetic)", async (_name, reply) => {
    const check = createTokenCheck({
      key: "k",
      fetch: reply as never,
      log: () => {},
      report: () => {},
    })
    await queue(1)
    const s = sender(check)
    await tick(s)
    await new Promise((r) => setTimeout(r, 20))
    await tick(s, 3500)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).not.toContain("HyperBloom")
  })

  it("sends at once past the request limit (synthetic)", async () => {
    const check = createTokenCheck({
      key: "k",
      fetch: (() => new Promise(() => {})) as never,
      log: () => {},
      report: () => {},
    })
    for (let i = 0; i < 190; i++) check(`0x${String(i).padStart(40, "0")}`)
    await queue(1)
    await tick(sender(check))
    expect(sent).toHaveLength(1)
  })

  it("sends as before without a key (synthetic)", async () => {
    await queue(1)
    await tick(sender(null))
    expect(sent).toHaveLength(1)
    expect(first().text).toBe("Trade")
  })
})

describe("the age limit of a line", () => {
  const early = milder("Early sell cost", "Selling right away costs a lot.")
  const launch = milder("Launch tax", "Buying is expensive for now.")
  const costly = milder("High trading cost", "A test trade lost over 15%.")
  const pool = milder("Pool problem", "Some sales may pay nothing.")
  const NOW = 10_000 * HOUR

  it.each([
    ["launch", "just under 1 hour", HOUR - 1, launch],
    ["launch", "1 hour", HOUR, null],
    ["launch", "no testedAt", undefined, null],
    ["early", "just under 24 hours", 24 * HOUR - 1, early],
    ["early", "24 hours", 24 * HOUR, null],
    ["early", "no testedAt", undefined, null],
    ["costly", "a year", 8760 * HOUR, costly],
    ["costly", "no testedAt", undefined, costly],
    ["pool", "a year", 8760 * HOUR, pool],
  ] as [string, string, number | undefined, string | null][])(
    "%s, tested %s before it is sent (synthetic)",
    async (verdict, _age, age, line) => {
      clock = NOW
      answers[TOKEN] = {
        dangerous: false,
        verdict,
        ...(age === undefined ? {} : { testedAt: NOW - age }),
      }
      await queue(1)
      await tick(sender())
      if (line) expect(sent[0]!.text).toContain(line)
      else expect(sent[0]!.text).not.toContain("HyperBloom")
    },
  )

  it("has none on a dangerous token (synthetic)", async () => {
    clock = NOW
    answers[TOKEN] = { dangerous: true, verdict: "honeypot" }
    await queue(1)
    await tick(sender())
    expect(sent[0]!.text).toContain(flagged("Honeypot"))
  })

  it("applies to a retried send whose answer is no longer in memory (synthetic)", async () => {
    clock = NOW
    await queue(1, {
      card: { check: { dangerous: false, verdict: "launch", testedAt: NOW - HOUR } },
    })
    const s = sender()
    await tick(s)
    await tick(s, 3500)
    expect(sent[0]!.text).not.toContain("HyperBloom")
  })
})

describe("a retried send", () => {
  it("keeps the stored line when no answer arrives after a restart (synthetic)", async () => {
    await queue(1, { card: { check: { dangerous: true, verdict: "honeypot" } } })
    const s = sender()
    await tick(s)
    await tick(s, 3500)
    expect(sent[0]!.text).toContain(flagged("Honeypot"))
    expect(first().text).toBe("Chart")
  })
})

describe("a sent card", () => {
  it.each([
    ["a dangerous", DANGEROUS, flagged("Honeypot"), "Chart"],
    [
      "a milder",
      { dangerous: false, verdict: "early", testedAt: 1_000_000 },
      milder("Early sell cost", "Selling right away costs a lot."),
      "Trade",
    ],
  ])(
    "keeps %s line and its button when edited after a restart (synthetic)",
    async (_n, a, line, button) => {
      answers[TOKEN] = a
      await queue(1)
      await tick(sender())
      const [row] = await sql<{ edit_due: boolean }[]>`select edit_due from bot.deliveries`
      expect(row!.edit_due).toBe(false)
      await sql`update bot.deliveries set edit_due = true`
      answers = {}
      // A new sender with no check stands for the restarted bot. The edit is past both age limits.
      await tick(sender(null), 25 * HOUR)
      expect(sent).toHaveLength(2)
      expect(sent[1]!.text).toContain(line)
      expect(sent[1]!.buttons[0]!.text).toBe(button)
    },
  )
})
