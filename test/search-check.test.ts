import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { createNftState } from "../src/nft/state"
import { createBot } from "../src/platforms/telegram/bot"
import { type CheckToken, createTokenCheck, dangerVerdicts } from "../src/token-check"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, launch } from "./helpers/events"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness, type Payload } from "./helpers/tg"

const BAD = addr(0x81)
const SAFE = addr(0x82)
const UNKNOWN = addr(0x83)
const BAD2 = addr(0x84)
const BACKDOOR = "0x48041f42f403dbb5def3da39f03f444fdf89c3b2"

const bad = (verdict = "honeypot") => ({ dangerous: true, verdict })
const ok = { dangerous: false, verdict: "ok" }
const unknown = { dangerous: null, verdict: "unknown" }
const line = (label = "Honeypot") =>
  `🚨 <b>WARNING:</b> This token was flagged as <b>${label}</b> by <a href="https://docs.hyb.ag/trading/token-check">HyperBloom</a>.`

/** The real client over a fetch that answers after `ms`. */
const slowCheck = (
  ms: number,
  reply = () => Response.json({ isDangerous: true, verdict: "trap" }),
) =>
  createTokenCheck({
    key: "k",
    log: () => {},
    report: () => {},
    fetch: (async () => {
      await new Promise((r) => setTimeout(r, ms))
      return reply()
    }) as typeof fetch,
  })

describe("dangerVerdicts", () => {
  it("answers at once from memory, with only the true answers (synthetic)", () => {
    const check: CheckToken = (t) => (t === BAD ? bad() : t === SAFE ? ok : unknown)
    expect(dangerVerdicts(check, [BAD, SAFE, UNKNOWN])).toEqual(new Map([[BAD, "honeypot"]]))
    expect(dangerVerdicts(undefined, [BAD])).toEqual(new Map())
  })

  it("stops waiting and leaves an unanswered token out (synthetic)", async () => {
    const check: CheckToken = (t) => (t === BAD ? bad() : "waiting")
    const start = Date.now()
    expect(await dangerVerdicts(check, [UNKNOWN, BAD], 100)).toEqual(new Map([[BAD, "honeypot"]]))
    expect(Date.now() - start).toBeLessThan(1000)
  })
})

describe("lookups with the token check", () => {
  let sql: Sql
  let h: ReturnType<typeof harness>
  let asked: string[]
  let listed: { address: string; volume24h: number }[]
  let answers: Record<string, ReturnType<CheckToken>>
  let check: CheckToken | undefined

  const token = (address: string) => ({
    address,
    name: "Mim",
    ticker: "MIM",
    liquidity: 5000,
    volume24h: listed.find((t) => t.address === address)?.volume24h ?? null,
    mcap: null,
    trades24h: null,
    poolCreatedAt: null,
    links: [],
    imageUrl: null,
  })

  beforeEach(async () => {
    await sql?.end()
    sql = await resetDb(testDatabaseUrl())
    asked = []
    answers = { [BAD]: bad(), [BAD2]: bad("taken"), [SAFE]: ok, [UNKNOWN]: unknown }
    check = (t) => {
      asked.push(t)
      return answers[t] ?? unknown
    }
    listed = [
      { address: BAD, volume24h: 2_800_000 },
      { address: SAFE, volume24h: 900 },
      { address: UNKNOWN, volume24h: 500 },
    ]
    boot()
  })
  afterAll(() => sql.end())

  function boot() {
    const nft = createNftState()
    h = harness(
      createBot({
        token: "1:test",
        botInfo: BOT_INFO,
        sql,
        prices: { usd: () => 2500, symbol: () => "ETH" },
        log: () => {},
        report: () => {},
        linksBase: "https://go.makobot.xyz",
        images: testImages().images,
        nft: () => nft,
        dex: {
          search: async () => listed.map((t) => token(t.address)),
          lookup: async (ca: string) => token(ca),
        } as never,
        checkToken: check && ((t) => check!(t)),
      }),
    )
  }

  const card = () => {
    const c = h.calls.findLast((c) => c.payload.reply_markup?.inline_keyboard)?.payload as Payload
    return {
      text: (c.caption ?? c.text) as string,
      buttons: (c.reply_markup.inline_keyboard.flat() as { text: string }[]).map((b) => b.text),
    }
  }
  const verify = (address: string) =>
    sql`insert into bot.verified (kind, address, name, ticker) values ('token', ${address}, 'Mim', 'MIM')`
  const later = (test: () => void) => vi.waitFor(test, { timeout: 6000 })

  it.each([
    ["honeypot", "Honeypot"],
    ["trap", "Honeypot"],
    ["taken", "Can be taken"],
    ["ring", "Rug ring"],
    ["staged", "Fake volume"],
    ["brandnew", "Dangerous"],
    ["unknown", "Dangerous"],
    ["constructor", "Dangerous"],
    ["fake", "Fake balance"],
    ["farm", "Volume farm"],
  ])("warns on a %s verdict as %s, with Chart (synthetic)", async (verdict, label) => {
    answers[BAD] = bad(verdict)
    await h.text(`/t ${BAD}`)
    expect(card().text).toContain(line(label))
    expect(card().buttons).toEqual(["Chart", "Watch", "Refresh", "Explorer"])
  })

  it("puts the warning above CA, after the stats (synthetic)", async () => {
    await h.text(`/t ${BAD}`)
    const lines = card().text.split("\n")
    const at = lines.indexOf(line())
    expect(lines.slice(at - 1, at + 3)).toEqual(["", line(), "", `CA   <code>${BAD}</code>`])
    expect(lines[at - 2]).toContain("volume")
  })

  it.each([
    ["launch", "Launch tax", "Buying is expensive for now."],
    ["early", "Early sell cost", "Selling right away costs a lot."],
    ["costly", "High trading cost", "A test trade lost over 15%."],
    ["pool", "Pool problem", "Some sales may pay nothing."],
  ])("adds the %s line to a card and keeps Trade (synthetic)", async (verdict, head, text) => {
    await insertEvents(sql, [launch({ token: SAFE, ticker: "MIM", name: "Mim" })])
    answers[SAFE] = { dangerous: false, verdict, testedAt: Date.now() }
    await h.text(`/t ${SAFE}`)
    expect(card().text).toContain(
      `⚠️ <b>${head}:</b> ${text} Checked by <a href="https://docs.hyb.ag/trading/token-check">HyperBloom</a>.\n\nCA`,
    )
    expect(card().buttons[0]).toBe("Trade")
  })

  const HOUR = 3_600_000
  it.each([
    ["launch", "under 1 hour", HOUR - 60_000, true],
    ["launch", "over 1 hour", HOUR + 1_000, false],
    ["launch", "no testedAt", undefined, false],
    ["early", "under 24 hours", 24 * HOUR - 60_000, true],
    ["early", "over 24 hours", 24 * HOUR + 1_000, false],
    ["early", "no testedAt", undefined, false],
  ] as [string, string, number | undefined, boolean][])(
    "shows the %s line of a test %s old only within its limit, also on Refresh (synthetic)",
    async (verdict, _age, age, shown) => {
      answers[SAFE] = {
        dangerous: false,
        verdict,
        ...(age === undefined ? {} : { testedAt: Date.now() - age }),
      }
      await h.text(`/t ${SAFE}`)
      expect(card().text.includes("HyperBloom")).toBe(shown)
      h.clear()
      await h.tap(`tr:${SAFE}`)
      expect(card().text.includes("HyperBloom")).toBe(shown)
    },
  )

  it("has a Chart button on a flagged launchpad token in a launchpad chat (synthetic)", async () => {
    await insertEvents(sql, [launch({ token: BAD, ticker: "MIM", name: "Mim" })])
    await sql`
      insert into bot.chats (chat_id, kind, settings)
      values (-100, 'supergroup', '{"links": "launchpad"}')`
    await h.text(`/t ${BAD}`, { chat: { id: -100, type: "supergroup", title: "g" } })
    const kb = h.calls.findLast((c) => c.payload.reply_markup)!.payload.reply_markup
    expect(kb.inline_keyboard[0][0]).toEqual({
      text: "Chart",
      url: `https://go.makobot.xyz/t/${BAD}`,
    })
  })

  it("warns on a launchpad token's card, with Chart (synthetic)", async () => {
    await insertEvents(sql, [launch({ token: BAD, ticker: "MIM", name: "Mim" })])
    await h.text(`/t ${BAD}`)
    expect(card().text).toContain(`${line()}\n\nCA   <code>${BAD}</code>`)
    expect(card().buttons).toEqual(["Chart", "Watch", "Refresh", "Explorer"])
  })

  it("puts the warning before the same-name warning (synthetic)", async () => {
    await verify(SAFE)
    await h.text(`/t ${BAD}`)
    expect(card().text).toContain(`${line()}\n\n<b>⚠ SAME`)
  })

  it("keeps only the backdoor warning on a token that has one (synthetic)", async () => {
    answers[BACKDOOR] = bad()
    await h.text(`/t ${BACKDOOR}`)
    expect(card().text.match(/WARNING/g)).toHaveLength(1)
    expect(card().text).toContain("hidden backdoor")
    expect(card().text).not.toContain("HyperBloom")
    expect(card().buttons).toEqual(["Watch", "Refresh", "Explorer"])
  })

  it.each([
    ["a safe token", ok],
    ["a null answer", unknown],
  ])("leaves the card as it is for %s (synthetic)", async (_name, answer) => {
    answers[BAD] = answer
    await h.text(`/t ${BAD}`)
    expect(card().text).not.toMatch(/WARNING|HyperBloom/)
    expect(card().buttons).toEqual(["Chart", "Watch", "Refresh", "Explorer"])
  })

  it("leaves the card as it is without a key (synthetic)", async () => {
    check = undefined
    boot()
    await h.text(`/t ${BAD}`)
    expect(card().buttons).toContain("Chart")
  })

  it("leaves the card as it is when the request times out (synthetic)", async () => {
    check = slowCheck(20, () => {
      throw new DOMException("timed out", "TimeoutError")
    })
    boot()
    await h.text(`/t ${BAD}`)
    await later(() => expect(card().buttons).toContain("Chart"))
    expect(card().text).not.toContain("WARNING")
  })

  it("warns on the first lookup without holding up other updates (synthetic)", async () => {
    check = slowCheck(2000)
    boot()
    await h.text(`/t ${BAD}`)
    expect(h.calls).toEqual([])
    await later(() => expect(card().text).toContain(line()))
  })

  it("warns on Refresh (synthetic)", async () => {
    await h.tap(`tr:${BAD}`)
    expect(card().text).toContain(line())
    expect(card().buttons).toEqual(["Chart", "Watch", "Refresh", "Explorer"])
  })

  it("sends a new user's card before the welcome (synthetic)", async () => {
    check = slowCheck(200)
    boot()
    await h.text(`/start t_${BAD}`)
    await later(() => expect(h.calls.filter((c) => c.method === "sendMessage")).toHaveLength(2))
    expect(h.calls.find((c) => c.method === "sendMessage")!.payload.text).toContain(line())
  })

  it("never warns about or checks a verified token (synthetic)", async () => {
    await verify(BAD)
    await h.text(`/t ${BAD}`)
    expect(card().text).not.toContain("WARNING")
    await h.text("/t $MIM")
    expect(card().buttons[0]).toBe("Mim · 0x0000…0081 · $2.8M vol")
    expect(asked).not.toContain(BAD)
  })

  describe("pick lists", () => {
    beforeEach(() => {
      listed = [
        { address: BAD2, volume24h: 3_000 },
        { address: BAD, volume24h: 2_800_000 },
        { address: SAFE, volume24h: 900 },
        { address: UNKNOWN, volume24h: 500 },
      ]
    })
    const expected = [
      "Mim · 0x0000…0082 · $900 vol",
      "Mim · 0x0000…0083 · $500 vol",
      "🚨 Mim · 0x0000…0081 · Honeypot",
      "🚨 Mim · 0x0000…0084 · Can be taken",
    ]

    it.each(["/t $MIM", "/watch $MIM"])(
      "%s lists dangerous tokens last, by volume, with the label (synthetic)",
      async (command) => {
        await h.text(command)
        const list = h.calls.find((c) => c.method === "sendMessage")!.payload
        expect(list.text).toBe(
          "More than one token is called $MIM, ranked by 24h volume. Which one?",
        )
        expect(
          (list.reply_markup.inline_keyboard.flat() as { text: string }[]).map((b) => b.text),
        ).toEqual(expected)
      },
    )

    it("sends a new user's /watch list before the welcome (synthetic)", async () => {
      check = slowCheck(200)
      boot()
      await h.text("/watch $MIM")
      const messages = () => h.calls.filter((c) => c.method === "sendMessage")
      await later(() => expect(messages()).toHaveLength(2))
      expect(messages()[0]!.payload.text).toContain("Which one?")
    })

    it("keeps volume order without a true answer (synthetic)", async () => {
      answers = {}
      await h.text("/t $MIM")
      expect(card().buttons[0]).toBe("Mim · 0x0000…0081 · $2.8M vol")
    })

    it("marks the first list without holding up other updates (synthetic)", async () => {
      check = slowCheck(2000)
      boot()
      await h.text("/t $MIM")
      expect(h.calls).toEqual([])
      await later(() => expect(card().buttons[0]).toContain("🚨"))
    })

    it("checks only the 8 listed tokens (synthetic)", async () => {
      listed = Array.from({ length: 12 }, (_, i) => ({
        address: addr(0x90 + i),
        volume24h: 100 - i,
      }))
      await h.text("/t $MIM")
      expect(new Set(asked).size).toBe(8)
    })
  })
})
