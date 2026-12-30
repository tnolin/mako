import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Card } from "../src/cards/card"
import { moveChat } from "../src/chat-move"
import type { Sql } from "../src/db"
import { opensLaunchpad } from "../src/delivery/viewer"
import { DEXSCREENER, TokenLaunchpads, tradeTarget } from "../src/launchpads"
import { createBot } from "../src/platforms/telegram/bot"
import { createSend, type PendingRow } from "../src/platforms/telegram/send"
import { basicPreset, readSettings, resetScreen, type Settings } from "../src/settings"
import { addChat, feedsOn } from "./helpers/bot"
import { insertEvents, resetDb, setCursorBlock, testDatabaseUrl } from "./helpers/db"
import { dexFixture, fakeDex, type Raw } from "./helpers/dex"
import { addr, launch } from "./helpers/events"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness, type Payload } from "./helpers/tg"

const BASE = "https://go.makobot.xyz"
const G = { id: -1001, type: "supergroup" as const, title: "G" }
const HOOKIT = addr(0xa7)
const INKU = "0x2473fbb6c037948f3d02ca65d6308d97fad826a1"
/** Flagged in src/warnings.ts. */
const FLAGGED = "0x48041f42f403dbb5def3da39f03f444fdf89c3b2"
const HOOKIT_PAGE = `https://www.hookit.fun/token/${HOOKIT}`
const hyperBloom = (ca: string) => `https://www.hyb.ag/token/${ca}`

let sql: Sql
let h: ReturnType<typeof harness>
const [inku] = dexFixture("inku") as Raw[]

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
  await insertEvents(sql, [
    launch({ token: HOOKIT, launchpad: "hookit", ticker: "HKL", blockNumber: "1000" }),
    launch({ token: FLAGGED, launchpad: "hookit", ticker: "BAD", blockNumber: "1001" }),
  ])
  await setCursorBlock(sql, 1001)
  h = harness(
    createBot({
      token: "1:test",
      botInfo: BOT_INFO,
      sql,
      prices: { usd: () => 2500, symbol: () => "ETH" },
      log: () => {},
      report: vi.fn(),
      linksBase: BASE,
      images: testImages().images,
      dex: fakeDex({ tokens: [inku!] }).dex,
    }),
  )
})
afterAll(() => sql.end())

const withLinks = (links: unknown) => ({ ...feedsOn("supergroup"), links }) as unknown as Settings
const group = (links?: unknown) =>
  addChat(sql, G.id, "supergroup", links === undefined ? feedsOn("supergroup") : withLinks(links))

/** Where the redirect sends the first button's link, or null without a Trade or Chart button. */
function opens(markup: Payload | undefined): string | null {
  const b = markup?.inline_keyboard[0][0] as { text: string; url?: string }
  if (b.text !== "Trade" && b.text !== "Chart") return null
  const url = new URL(b.url!)
  const launchpads = new TokenLaunchpads([
    [HOOKIT, "hookit"],
    [FLAGGED, "hookit"],
  ])
  return tradeTarget(launchpads, {})(url.pathname.slice("/t/".length), url.searchParams.has("new"))
}

async function bigBuy(
  token: string,
  key: Card["launchpadKey"] = "hookit",
  o: { chatType?: "private" | "supergroup"; read?: (chat: string) => Promise<boolean> } = {},
) {
  const api = {
    sendMessage: vi.fn(async (_c: unknown, _t: unknown, _o: Payload) => ({}) as never),
    sendPhoto: vi.fn(),
    editMessageText: vi.fn(),
    editMessageCaption: vi.fn(),
    editMessageMedia: vi.fn(),
  }
  const send = createSend(api, {
    linksBase: BASE,
    botUsername: BOT_INFO.username,
    images: testImages().images,
    opensLaunchpad: o.read ?? ((chat) => opensLaunchpad(sql, chat)),
  })
  const card: Card = {
    alert: "big",
    title: "BIG BUY",
    ticker: "HKL",
    name: "Hookling",
    launchpad: "Hookit",
    launchpadKey: key,
    rows: [],
    links: [],
    token,
    imageUrl: null,
  }
  const row: PendingRow = {
    id: "11111111-1111-1111-1111-111111111111",
    chat_id: o.chatType === "private" ? "100" : String(G.id),
    chat_type: o.chatType ?? "supergroup",
    thread_id: null,
    alert: "big",
    token,
    card: { type: "card", card, image: false },
    attempts: 0,
  }
  expect((await send(row)).ok).toBe(true)
  return api.sendMessage.mock.calls[0]![2].reply_markup as Payload
}

async function tCard(token: string, chat?: typeof G) {
  await h.text(`/t ${token}`, chat ? { chat } : {})
  return (h.last("sendPhoto") ?? h.last("sendMessage"))!.reply_markup as Payload
}

describe.each([
  ["set to launchpad", "launchpad", HOOKIT_PAGE],
  ["without the setting", undefined, hyperBloom(HOOKIT)],
  ["with an unknown value (synthetic)", "uniswap", hyperBloom(HOOKIT)],
])("a group %s", (_, links, page) => {
  beforeEach(() => group(links))

  it("opens the right page from a BIG BUY of a Hookit token (synthetic)", async () => {
    expect(opens(await bigBuy(HOOKIT))).toBe(page)
  })

  it("opens the right page from a /t card and after Refresh (synthetic)", async () => {
    expect(opens(await tCard(HOOKIT, G))).toBe(page)
    await h.tap(`tr:${HOOKIT}`, { chat: G, photo: true })
    expect(opens(h.last("editMessageCaption")!.reply_markup)).toBe(page)
  })

  it("opens HyperBloom for a token on no launchpad (synthetic)", async () => {
    expect(opens(await bigBuy(INKU, DEXSCREENER))).toBe(hyperBloom(INKU))
    expect(opens(await tCard(INKU, G))).toBe(hyperBloom(INKU))
  })

  it("has no Trade button for a flagged token (synthetic)", async () => {
    expect(opens(await bigBuy(FLAGGED))).toBeNull()
    expect(opens(await tCard(FLAGGED, G))).toBeNull()
  })
})

it("leaves a DM's buttons alone (synthetic)", async () => {
  await group("launchpad")
  const read = vi.fn(async () => true)
  expect(opens(await bigBuy(HOOKIT, "hookit", { chatType: "private", read }))).toBe(
    hyperBloom(HOOKIT),
  )
  expect(read).not.toHaveBeenCalled()
  expect(opens(await tCard(HOOKIT))).toBe(hyperBloom(HOOKIT))
})

it("sends the alert with the normal link when the setting can't be read (synthetic)", async () => {
  const read = () => Promise.reject(new Error("database down"))
  expect(opens(await bigBuy(HOOKIT, "hookit", { read }))).toBe(hyperBloom(HOOKIT))
})

describe("the links setting", () => {
  const stored = async (id: number = G.id) => {
    const [c] = await sql`select settings from bot.chats where chat_id = ${id}`
    return (c!.settings as Settings).links
  }

  it("reads any other value as hyperbloom", () => {
    expect(readSettings({ links: "launchpad" }, "supergroup").links).toBe("launchpad")
    for (const links of [undefined, "Launchpad", "", 1, null]) {
      expect(readSettings({ links }, "supergroup").links).toBe("hyperbloom")
    }
    expect(basicPreset("private").links).toBe("hyperbloom")
  })

  it("survives a screen reset", () => {
    const s = readSettings({ links: "launchpad" }, "supergroup")
    for (const screen of ["token", "token_watched", "nft_all", "nft_watched"] as const) {
      expect(resetScreen(s, screen, "supergroup").links).toBe("launchpad")
    }
  })

  it("survives /setup, routing an alert and a move to a new chat id", async () => {
    await group("launchpad")
    await h.text("/setup", { chat: G, thread: 5 })
    await h.tap("rt:big", { chat: G, thread: 5 })
    expect(await stored()).toBe("launchpad")
    await sql.begin((tx) => moveChat(tx, G.id, -1002))
    expect(await stored(-1002)).toBe("launchpad")
    // The new id's row can exist before the move, from the bot's own join event.
    await addChat(sql, -1003, "supergroup")
    await sql.begin((tx) => moveChat(tx, -1002, -1003))
    expect(await stored(-1003)).toBe("launchpad")
  })
})
