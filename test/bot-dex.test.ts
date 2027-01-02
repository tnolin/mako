import { InputFile } from "grammy"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { runRetention } from "../src/delivery/retention"
import { LOOKUP_UNAVAILABLE, NOT_FOUND } from "../src/menus/copy"
import { createNftState } from "../src/nft/state"
import { createBot } from "../src/platforms/telegram/bot"
import type { Prices } from "../src/prices"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { dexFixture, fakeDex, type Raw } from "./helpers/dex"
import { addr, launch, nftCollection } from "./helpers/events"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness, type Payload } from "./helpers/tg"

const INKU = "0x2473fbb6c037948f3d02ca65d6308d97fad826a1"
const HOOKIT_INKU = "0xf828e4b6748b9ae6682a7ebb894f2659eecc7318"
const BERT = "0x62c99fac20b33b5423fdf9226179e973a8353e36"
const [inku] = dexFixture("inku") as Raw[]
const [bert] = dexFixture("bert") as Raw[]
const prices: Prices = { usd: () => 2500, symbol: () => "ETH" }
const group = { id: -1001, type: "supergroup" as const, title: "G" }

let sql: Sql
let h: ReturnType<typeof harness>
let fake: ReturnType<typeof fakeDex>

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
  fake = fakeDex({ tokens: [inku!, bert!], search: { inku: "search-inku" } })
  boot()
})
function boot() {
  const nft = createNftState()
  nft.apply({ id: "1", p: nftCollection({ contract: addr(0xc0) }) })
  h = harness(
    createBot({
      token: "1:test",
      botInfo: BOT_INFO,
      sql,
      prices,
      log: () => {},
      report: vi.fn(),
      linksBase: "https://go.makobot.xyz",
      images: testImages().images,
      nft: () => nft,
      dex: fake.dex,
    }),
  )
}
afterAll(() => sql.end())

const kbOf = (p: Payload | undefined) =>
  (p?.reply_markup?.inline_keyboard ?? []) as {
    text: string
    url?: string
    callback_data?: string
  }[][]
const hookitInku = () =>
  insertEvents(sql, [
    launch({ token: HOOKIT_INKU, ticker: "INKU", name: "Ink inu", launchpad: "hookit" }),
  ])

describe("card for a token outside the supported launchpads", () => {
  it("opens from /t with Chart where Trade stands", async () => {
    await h.text(`/t ${INKU}`)
    const m = h.last("sendMessage")!
    expect(m.text.split("\n")).toEqual([
      "<b>$INKU</b>",
      "Inku Le Cat · DexScreener",
      "",
      "<code>mcap      $608K</code>",
      "<code>liquidity $378K</code>",
      "<code>volume    $1.2M (24h)</code>",
      "<code>trades    3,599 buys | 2,597 sells (24h)</code>",
      expect.stringMatching(/^<code>pool age {2}\d+[dhm].*<\/code>$/),
      "",
      `CA   <code>${INKU}</code>`,
    ])
    expect(kbOf(m)).toEqual([
      [
        { text: "Chart", url: `https://go.makobot.xyz/t/${INKU}` },
        { text: "Watch", callback_data: `w:${INKU}` },
      ],
      [
        { text: "Refresh", callback_data: `tr:${INKU}` },
        { text: "Explorer", url: `https://explorer.inkonchain.com/token/${INKU}` },
      ],
    ])
  })

  it("shows the image and links, and leaves a missing value's row out", async () => {
    await h.text(`/t ${BERT}`)
    const m = h.last("sendPhoto")!
    expect(m.photo).toBeInstanceOf(InputFile)
    expect(m.caption).toContain(
      '<a href="https://x.com/BertOnInk">X</a> · <a href="https://t.me/BertOnInk">Telegram</a>',
    )
    const { liquidity: _, ...noLiquidity } = inku!
    fake.state.tokens = [noLiquidity]
    await h.text(`/t ${INKU}`)
    expect(h.last("sendMessage")!.text).not.toContain("liquidity")
  })

  it("opens from a pasted address, a t_ deep link and a group", async () => {
    await h.text(INKU)
    expect(h.last("sendMessage")!.text).toContain("Inku Le Cat · DexScreener")
    h.clear()
    await h.text(`/start t_${INKU}`)
    expect(h.calls.map((c) => c.payload.text).join()).toContain("Inku Le Cat · DexScreener")
    h.clear()
    await h.text(`/t ${INKU}`, { chat: group })
    expect(kbOf(h.last("sendMessage"))[0]![1]).toEqual({
      text: "Watch",
      callback_data: `g:w_${INKU}`,
    })
  })

  it("asks DexScreener nothing for a supported token or an NFT collection", async () => {
    await hookitInku()
    await h.text(`/t ${HOOKIT_INKU}`)
    await h.text(HOOKIT_INKU)
    await h.text(`/t ${addr(0xc0)}`)
    await h.text(addr(0xc0))
    expect(fake.fetch).not.toHaveBeenCalled()
  })

  it("asks for an address, ticker or name when /t has nothing after it", async () => {
    await h.text("/t")
    expect(h.last("sendMessage")!.text).toBe("Send a token address, $TICKER or name.")
  })

  it("says it couldn't find an address DexScreener doesn't know", async () => {
    await h.text(`/t ${addr(0x999)}`)
    expect(h.last("sendMessage")!.text).toBe(NOT_FOUND)
  })

  it("says to try again when DexScreener doesn't answer, keeping a tapped card", async () => {
    fake.state.down = true
    await h.text(`/t ${INKU}`)
    expect(h.last("sendMessage")!.text).toBe(LOOKUP_UNAVAILABLE)
    h.clear()
    await h.tap(`tr:${INKU}`)
    expect(h.last("editMessageText")).toBeUndefined()
    expect(h.last("answerCallbackQuery")).toMatchObject({ text: LOOKUP_UNAVAILABLE })
  })

  it("refreshes the card in place", async () => {
    await h.tap(`tr:${INKU}`, { from: 101 })
    expect(h.last("editMessageText")!.text).toContain("Inku Le Cat · DexScreener")
  })
})

describe("search by name", () => {
  it("ranks Ink tokens by 24h volume, supported ones included", async () => {
    await hookitInku()
    await h.text("/t $inku")
    const m = h.last("sendMessage")!
    expect(m.text).toBe("More than one token is called $INKU, ranked by 24h volume. Which one?")
    const buttons = kbOf(m).map((r) => r[0]!)
    expect(buttons[0]).toEqual({
      text: "Inku Le Cat · 0x2473…26a1 · $1.2M vol",
      callback_data: `t:${INKU}`,
    })
    expect(buttons[1]).toEqual({
      text: "Ink inu · 0xf828…7318 · $116K vol",
      callback_data: `t:${HOOKIT_INKU}`,
    })
    // Tokens with under $1,000 of liquidity and pools on other chains are left out.
    expect(buttons).toHaveLength(7)
  })

  it("opens the only token of that name directly (synthetic pool for its address)", async () => {
    const dog = "0x6d27c1a129ab99454fcd29aedd86a516501215f2"
    fake = fakeDex({
      tokens: [{ ...inku!, baseToken: { address: dog, name: "Inku le dog", symbol: "INKU" } }],
      search: { "inku le dog": "search-inku" },
    })
    boot()
    await h.text("/t Inku le dog")
    expect(h.last("sendMessage")!.text).toContain("Inku le dog · DexScreener")
  })

  it("leaves a partial match out", async () => {
    await h.text("/t ink")
    expect(h.last("sendMessage")!.text).toBe(NOT_FOUND)
  })

  it("opens a verified collection named exactly, without a DexScreener request", async () => {
    await sql`insert into bot.verified (kind, address) values ('nft', ${addr(0xc0)})`
    await h.text("/t Ink Hornet")
    expect(h.last("sendPhoto")!.caption).toContain("Ink Hornet")
    expect(fake.fetch).not.toHaveBeenCalled()
  })

  it("lists the supported matches when DexScreener is down", async () => {
    await hookitInku()
    await insertEvents(sql, [launch({ token: addr(0xaa), ticker: "INKU", name: "Other" })])
    fake.state.down = true
    await h.text("/t inku")
    const m = h.last("sendMessage")!
    expect(m.text).toBe("More than one token is called $INKU. Which one?")
    expect(kbOf(m)).toHaveLength(2)
  })

  it("says to try again when nothing matches and DexScreener is down", async () => {
    fake.state.down = true
    await h.text("/t zzz")
    expect(h.last("sendMessage")!.text).toBe(LOOKUP_UNAVAILABLE)
  })
})

const WATCHING =
  "Watching $INKU. I'll message you when it pumps or reaches a market cap you set with /watch."
const rows = () =>
  sql<{ address: string; ticker: string }[]>`select address, ticker from bot.dex_tokens`
const watched = async () =>
  (await sql<{ target: string }[]>`select target from bot.subscriptions where kind = 'watch'`).map(
    (r) => r.target,
  )

describe("watching a token outside the supported launchpads", () => {
  it("watches from /watch, keeping its name for lists", async () => {
    await h.text(`/watch ${INKU}`)
    expect(h.calls.map((c) => c.payload.text)).toContain(WATCHING)
    expect(await watched()).toEqual([INKU])
    expect(await rows()).toEqual([{ address: INKU, ticker: "INKU" }])
    fake.fetch.mockClear()
    await h.tap("wl")
    expect(kbOf(h.last("editMessageText"))[0]![0]!.text).toBe("$INKU")
    await h.tap(`wl:rm:${INKU}`)
    expect(
      h.calls.some(
        (c) => c.payload.text === "Stopped watching $INKU. It can still appear in your feeds.",
      ),
    ).toBe(true)
    expect(fake.fetch).not.toHaveBeenCalled()
  })

  it("watches from the Watch button and from a w_ link", async () => {
    await h.text("/start")
    await h.tap(`w:${INKU}`)
    expect(h.last("answerCallbackQuery")).toMatchObject({ text: WATCHING })
    await h.text(`/start w_${BERT}`)
    expect(await watched()).toEqual([INKU, BERT])
  })

  it("watches the token picked from a name", async () => {
    await h.text("/watch INKU")
    expect(h.last("sendMessage") ?? h.calls[0]!.payload).toBeDefined()
    const pick = h.calls.find((c) => c.payload.text?.startsWith("More than one"))!.payload
    expect(kbOf(pick)[0]![0]!.callback_data).toBe(`wt:${INKU}:0`)
    await h.tap(`wt:${INKU}:0`)
    expect(await watched()).toEqual([INKU])
  })

  it("watches for a group", async () => {
    await h.text(`/watch ${INKU}`, { chat: group })
    expect(h.last("sendMessage")!.text).toBe(
      "Watching $INKU. I'll post here when it pumps or reaches a market cap you set with /watch.",
    )
    await h.tap(`gl:${group.id}:t`)
    expect(kbOf(h.last("editMessageText"))[0]![0]!.text).toBe("$INKU")
  })

  it("sets a target from the looked-up market cap", async () => {
    await h.text(`/watch ${INKU} 700k`)
    expect(h.calls.map((c) => c.payload.text)).toContain(
      "Watching Inku Le Cat. I'll alert you when its market cap reaches $700K (now $608K).",
    )
    const [t] =
      await sql`select target_usd::float8 as usd, target_set_usd::float8 as at, target_up as up from bot.subscriptions`
    expect(t).toEqual({ usd: 700000, at: 608155, up: true })
  })

  it("refuses a target without a market cap", async () => {
    const { marketCap: _, fdv: __, ...noCap } = inku!
    fake.state.tokens = [noCap]
    await h.text(`/watch ${INKU} 700k`)
    expect(h.last("sendMessage")!.text).toContain("I don't have a current price for it")
    expect(await watched()).toEqual([])
  })

  it("mutes it and lists it under its ticker", async () => {
    await h.text("/start")
    await h.tap(`m:${INKU}`)
    await h.tap("mu")
    expect(kbOf(h.last("editMessageText"))[0]![0]!.text).toBe("$INKU")
  })

  it("says to try again when DexScreener is down, unless the token is already known", async () => {
    await h.text("/start")
    fake.state.down = true
    await h.text(`/watch ${INKU}`)
    expect(h.last("sendMessage")!.text).toBe(LOOKUP_UNAVAILABLE)
    await h.tap(`w:${INKU}`)
    expect(h.last("answerCallbackQuery")).toMatchObject({ text: LOOKUP_UNAVAILABLE })
    await h.text("/watch zzz")
    expect(h.last("sendMessage")!.text).toBe(LOOKUP_UNAVAILABLE)
    expect(await watched()).toEqual([])
    await sql`insert into bot.dex_tokens (address, name, ticker) values (${INKU}, 'Inku Le Cat', 'INKU')`
    await h.text(`/watch ${INKU}`)
    expect(await watched()).toEqual([INKU])
  })

  it("asks DexScreener nothing to watch a supported token or a collection", async () => {
    await hookitInku()
    await h.text(`/watch ${HOOKIT_INKU}`)
    await h.text(`/watch ${addr(0xc0)}`)
    expect(fake.fetch).not.toHaveBeenCalled()
  })

  it("the daily retention drops a token no watch or mute refers to", async () => {
    await h.text(`/watch ${INKU}`)
    await h.text(`/watch ${BERT}`, { chat: group })
    await sql`insert into bot.dex_tokens (address, name, ticker) values (${addr(0x5)}, 'x', 'X')`
    await runRetention(sql)
    expect((await rows()).map((r) => r.address).sort()).toEqual([INKU, BERT].sort())
  })
})
