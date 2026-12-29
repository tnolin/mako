import { afterAll, beforeEach, describe, expect, inject, it } from "vitest"
import type { Sql } from "../src/db"
import { createNftState } from "../src/nft/state"
import { createBot } from "../src/platforms/telegram/bot"
import { type CheckToken, createTokenCheck, dangerousAmong } from "../src/token-check"
import { insertEvents, resetDb } from "./helpers/db"
import { addr, launch } from "./helpers/events"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness } from "./helpers/tg"

const HONEYPOT = addr(0x81)
const SAFE = addr(0x82)
const UNKNOWN = addr(0x83)

const bad = { dangerous: true, verdict: "honeypot" }
const ok = { dangerous: false, verdict: "ok" }
const unknown = { dangerous: null, verdict: "unknown" }

describe("dangerousAmong", () => {
  it("waits for answers that arrive within the wait (synthetic)", async () => {
    let calls = 0
    const check: CheckToken = () => (++calls < 3 ? "waiting" : bad)
    expect(await dangerousAmong(check, [HONEYPOT])).toEqual(new Set([HONEYPOT]))
  })

  it("stops waiting and leaves an unanswered token unmarked (synthetic)", async () => {
    const check: CheckToken = (t) => (t === HONEYPOT ? bad : "waiting")
    const start = Date.now()
    expect(await dangerousAmong(check, [UNKNOWN, HONEYPOT], 100)).toEqual(new Set([HONEYPOT]))
    expect(Date.now() - start).toBeLessThan(1000)
  })

  it("marks only a true answer, and nothing without a check (synthetic)", async () => {
    const check: CheckToken = (t) => (t === SAFE ? ok : unknown)
    expect(await dangerousAmong(check, [SAFE, UNKNOWN])).toEqual(new Set())
    expect(await dangerousAmong(undefined, [HONEYPOT])).toEqual(new Set())
  })
})

describe("/t with the token check", () => {
  let sql: Sql
  let h: ReturnType<typeof harness>
  let asked: string[]
  let listed: { address: string; volume24h: number }[]
  /** Replaces the stubbed answers for one test. */
  let real: CheckToken | undefined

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
    sql = await resetDb(inject("databaseUrl"))
    asked = []
    real = undefined
    listed = [
      { address: HONEYPOT, volume24h: 2_800_000 },
      { address: SAFE, volume24h: 900 },
      { address: UNKNOWN, volume24h: 500 },
    ]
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
        checkToken: (t) => {
          asked.push(t)
          if (real) return real(t)
          return t === HONEYPOT ? bad : t === SAFE ? ok : unknown
        },
      }),
    )
  })
  afterAll(() => sql.end())

  const buttons = () =>
    (h.last("sendMessage")!.reply_markup.inline_keyboard.flat() as { text: string }[]).map(
      (b) => b.text,
    )
  const verify = (address: string) =>
    sql`insert into bot.verified (kind, address, name, ticker) values ('token', ${address}, 'Mim', 'MIM')`

  it("lists a dangerous token last with a mark (synthetic)", async () => {
    await h.text("/t $MIM")
    expect(buttons()).toEqual([
      "Mim · 0x0000…0082 · $900 vol",
      "Mim · 0x0000…0083 · $500 vol",
      "⚠ Mim · 0x0000…0081 · $2.8M vol",
    ])
    expect(h.last("sendMessage")!.text).toContain("⚠ marks a token HyperBloom reports as dangerous")
  })

  it("does not check a verified token (synthetic)", async () => {
    await verify(HONEYPOT)
    await h.text("/t $MIM")
    expect(buttons()[0]).toBe("Mim · 0x0000…0081 · $2.8M vol")
    expect(asked).not.toContain(HONEYPOT)
    expect(h.last("sendMessage")!.text).not.toContain("⚠")
  })

  it("labels a launchpad token's card (synthetic)", async () => {
    await insertEvents(sql, [launch({ token: HONEYPOT, ticker: "MIM", name: "Mim" })])
    await h.text(`/t ${HONEYPOT}`)
    const card = h.last("sendPhoto")?.caption ?? h.last("sendMessage")?.text
    expect(card).toContain("⚠ DANGEROUS")
  })

  it("labels a card on the first lookup when the answer is slow (synthetic)", async () => {
    real = createTokenCheck({
      key: "k",
      log: () => {},
      report: () => {},
      fetch: (async () => {
        await new Promise((r) => setTimeout(r, 2000))
        return new Response(JSON.stringify({ isDangerous: true, verdict: "honeypot" }))
      }) as typeof fetch,
    })
    await h.text(`/t ${HONEYPOT}`)
    expect(h.last("sendMessage")!.text).toContain("⚠ DANGEROUS")
  })

  it("does not label a verified token's card (synthetic)", async () => {
    await verify(HONEYPOT)
    await h.text(`/t ${HONEYPOT}`)
    expect(h.last("sendMessage")!.text).not.toContain("⚠")
  })

  it("checks only the 8 listed tokens (synthetic)", async () => {
    listed = Array.from({ length: 12 }, (_, i) => ({ address: addr(0x90 + i), volume24h: 100 - i }))
    await h.text("/t $MIM")
    expect(new Set(asked).size).toBe(8)
  })

  it("labels a dangerous token's card (synthetic)", async () => {
    await h.text(`/t ${HONEYPOT}`)
    expect(h.last("sendMessage")!.text).toContain("⚠ DANGEROUS")
    await h.text(`/t ${SAFE}`)
    expect(h.last("sendMessage")!.text).not.toContain("⚠")
  })
})
