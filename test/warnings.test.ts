import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Payload as Delivery } from "../src/cards/card"
import type { Sql } from "../src/db"
import { createBot } from "../src/platforms/telegram/bot"
import { createSend } from "../src/platforms/telegram/send"
import { makeCard } from "../src/rules/card"
import { dexPumping } from "../src/rules/dex"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { dexFixture, fakeDex, type Raw } from "./helpers/dex"
import { launch } from "./helpers/events"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness, type Payload } from "./helpers/tg"

const WARNING =
  "🚨 <b>WARNING:</b> this contract has a hidden backdoor. The deployer can take tokens from any wallet without approval and has used it on holders."
const FLAGGED = "0x48041f42f403dbb5def3da39f03f444fdf89c3b2"
/** Another token with the same ticker. */
const SAME_TICKER = "0x2473fbb6c037948f3d02ca65d6308d97fad826a1"
/** The warning stands alone between the header lines and the first row. */
const expectWarning = (lines: string[], header: unknown[]) => {
  expect(lines.slice(0, header.length + 3)).toEqual([...header, "", WARNING, ""])
  expect(lines[header.length + 3]).toMatch(/^<code>/)
}
const POINTS = expect.stringContaining("Ink Points")
const mixed = (a: string) => `0x${a.slice(2).toUpperCase()}`

const [inku] = dexFixture("inku") as Raw[]
const flaggedPool = { ...inku!, baseToken: { ...inku!.baseToken, address: FLAGGED } }

let sql: Sql
let h: ReturnType<typeof harness>
let fake: ReturnType<typeof fakeDex>
let bot: ReturnType<typeof createBot>

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
  fake = fakeDex({ tokens: [flaggedPool, inku!] })
  bot = createBot({
    token: "1:test",
    botInfo: BOT_INFO,
    sql,
    prices: { usd: () => 2500, symbol: () => "ETH" },
    log: () => {},
    report: vi.fn(),
    linksBase: "https://go.makobot.xyz",
    images: testImages().images,
    dex: fake.dex,
  })
  h = harness(bot)
})
afterAll(() => sql.end())

type Button = { text: string }
const last = () => {
  const c = [...h.calls].reverse().find((c) => /^(send|edit)/.test(c.method))!
  const p = c.payload as Payload
  return {
    lines: String(p.caption ?? p.text).split("\n"),
    buttons: (p.reply_markup!.inline_keyboard as Button[][]).flat().map((b) => b.text),
  }
}

async function deliver(card: unknown, chatType: "private" | "supergroup" = "private") {
  const send = createSend(bot.api, {
    linksBase: "https://go.makobot.xyz",
    botUsername: "makoinkbot",
    images: testImages().images,
  })
  h.clear()
  const r = await send({
    id: "1",
    chat_id: "5",
    chat_type: chatType,
    thread_id: null,
    alert: "pumping",
    token: null,
    card: { type: "alert", image: false, card } as unknown as Delivery,
    attempts: 0,
  })
  expect(r.ok).toBe(true)
  return last()
}

const dexAlert = async (address: string) => {
  const t = await fake.dex.lookup(address)
  if (!t || t === "unavailable") throw new Error("no token")
  return dexPumping(t, { gainBps: 3000, fromTs: 0 }, 60, "1").card
}
const launchAlert = (token: string) =>
  makeCard(
    "new",
    "NEW TOKEN",
    launch({ token: token as never, ticker: "INKU", name: "Inku", launchpad: "hookit" }),
    [["mcap", "$1K"]],
  )

const t = async (address: string) => {
  h.clear()
  await h.text(`/t ${address}`)
  return last()
}

describe("a flagged token address", () => {
  for (const address of [FLAGGED, mixed(FLAGGED)]) {
    it(`warns above the rows and has no trade button on alerts (${address.slice(0, 6)})`, async () => {
      const dex = await deliver({ ...(await dexAlert(FLAGGED)), token: address })
      expectWarning(dex.lines, ["<b>PUMPING</b>", "$INKU", "Inku Le Cat · DexScreener"])
      expect(dex.buttons).toEqual(["Watch", "Mute"])

      const lp = await deliver(launchAlert(address))
      expectWarning(lp.lines, ["<b>NEW TOKEN</b>", "$INKU", "Inku · Hookit", POINTS])
      expect(lp.buttons).toEqual(["Watch", "Mute"])

      const group = await deliver(launchAlert(address), "supergroup")
      expectWarning(group.lines, ["<b>NEW TOKEN</b>", "$INKU", "Inku · Hookit", POINTS])
      expect(group.buttons).toEqual(["Watch"])
    })

    it(`warns above the rows and has no trade button on the DexScreener /t card (${address.slice(0, 6)})`, async () => {
      const card = await t(address)
      expectWarning(card.lines, ["<b>$INKU</b>", "Inku Le Cat · DexScreener"])
      expect(card.buttons).toEqual(["Watch", "Refresh", "Explorer"])
    })
  }

  it("warns below the points line and has no trade button on a launchpad /t card", async () => {
    await insertEvents(sql, [
      launch({ token: FLAGGED, ticker: "INKU", name: "Inku", launchpad: "hookit" }),
    ])
    const card = await t(FLAGGED)
    expectWarning(card.lines, ["<b>$INKU</b>", "Inku · Hookit", POINTS])
    expect(card.buttons).toEqual(["Watch", "Refresh", "Explorer"])
  })

  it("leaves another token with the same ticker unchanged", async () => {
    const alert = await deliver(await dexAlert(SAME_TICKER))
    expect(alert.lines[0]).toBe("<b>PUMPING</b>")
    expect(alert.lines).not.toContain(WARNING)
    expect(alert.buttons).toEqual(["Chart", "Watch", "Mute"])

    const card = await t(SAME_TICKER)
    expect(card.lines[0]).toBe("<b>$INKU</b>")
    expect(card.lines).not.toContain(WARNING)
    expect(card.buttons).toEqual(["Chart", "Watch", "Refresh", "Explorer"])
  })
})
