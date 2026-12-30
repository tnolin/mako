import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { NOT_ADMIN } from "../src/menus/alerts"
import { createBot } from "../src/platforms/telegram/bot"
import { setButtonColours } from "../src/platforms/telegram/ui"
import type { Prices } from "../src/prices"
import { basicPreset, type Settings } from "../src/settings"
import { addChat, addUser, feedsOn, subscribe } from "./helpers/bot"
import { resetDb, testDatabaseUrl } from "./helpers/db"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness, type Payload } from "./helpers/tg"

const prices: Prices = { usd: () => 2500, symbol: () => "ETH" }
const G = { id: -1001, type: "supergroup" as const, title: "Alpha" }
let sql: Sql
let h: ReturnType<typeof harness>

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
  h = harness(
    createBot({
      token: "1:t",
      botInfo: BOT_INFO,
      sql,
      prices,
      log: () => {},
      report: vi.fn(),
      linksBase: "https://go.makobot.xyz",
      images: testImages().images,
    }),
  )
})
afterEach(() => setButtonColours(true))
afterAll(() => sql.end())

type Btn = { text: string; callback_data?: string; url?: string; style?: string }
const rows = (p: Payload | undefined): Btn[][] => p?.reply_markup?.inline_keyboard ?? []
const labels = (p: Payload | undefined) => rows(p).map((r) => r.map((b) => b.text))
const screen = () => h.last("editMessageText")!
const find = (p: Payload | undefined, text: string): Btn =>
  rows(p)
    .flat()
    .find((b) => b.text === text)!
const userSettings = async () =>
  (await sql<{ settings: Settings }[]>`select settings from bot.users`)[0]!.settings
const chatSettings = async (id: number) =>
  (await sql<{ settings: Settings }[]>`select settings from bot.chats where chat_id = ${id}`)[0]!
    .settings
const nonAdmin = () =>
  h.on("getChatMember", (p) => ({
    status: "member",
    user: { id: p.user_id, is_bot: false, first_name: "A" },
  }))

const TOKEN_TEXT = [
  "<b>Token alerts</b>",
  "",
  "Customize what kind of alerts you receive for tokens.",
  "Tokens you watch use the settings under Watched Alerts.",
  "",
  "<b>Alert Types</b>",
  "NEW TOKEN - newly detected tokens created, except by creators with 10+ launches and none bonded.",
  "BONDING - When a token passes your set threshold.",
  "PUMPING - When a token jumps 15%+ on its curve, or 20%+ in its pool, in 10 min.",
  "BONDED - A token that has bonded/graduated.",
  "DEV SELL - When the creator sells any amount of their own token.",
  "BIG BUY/SELL - one trade worth 5%+ of the bond target or the pool's liquidity.",
].join("\n")

const ALL_BODY = [
  "When turned on: Every collection that passes MAKO's quality checks.",
  "When turned off: Only receive alerts on NFTs you watch.",
  "",
  "<b>Alert Types</b>",
  "UPCOMING MINT - When a new mint or NFTX auction is scheduled.",
  "MINT STARTING - When a mint's public stage opens, or an NFTX auction starts.",
  "MINTED - When a watched collection's total mints has passed your designated threshold (eg. 50% = 50/100 mints), or a watched auction's minimum bid rises 25%+.",
  "SOLD OUT - When a collection completely mints out, or an NFTX auction ends.",
  "NEW COLLECTION - A collection launching on Chimera or opening on NFTX.",
]
const WATCHED_BODY = [
  "UNDER FLOOR - an item lists 20%+ under floor.",
  "RARE LISTING - a top 10% item lists near floor.",
  "FLOOR MOVE - the floor moves 20%+ in 24h.",
  "SWEEP - one wallet buys 5+ items in 10 min.",
  "BIG SALE - an item sells for 0.1 ETH or more, and at least 2x its floor.",
  "SOLD - an item sells for 0.05 ETH or more.",
  "REMINDERS - a message 15 min before each mint stage, and 1 hour before an auction you follow ends.",
]

describe("My alerts", () => {
  it("shows the exact text and the counts", async () => {
    const me = await addUser(sql, 100)
    await subscribe(sql, me, "watch", "0xa1")
    await subscribe(sql, me, "watch", "0xa2")
    await subscribe(sql, me, "mute", "0xa3")
    await sql`insert into bot.nft_watches (user_id, contract) values (${me}, '0xc1')`
    await sql`insert into bot.collection_mutes (user_id, contract) values (${me}, '0xc2'), (${me}, '0xc3'), (${me}, '0xc4')`
    await h.tap("al:u")
    expect(screen().text).toBe(
      [
        "<b>My alerts</b>",
        "",
        "Choose which alerts you want me to send you.",
        "",
        "NFTs you watch send All collections NFT alerts even if they are turned off here. Watched token alerts and Watched NFT alerts send only while they are turned on.",
        "Muted tokens and NFTs never send alerts.",
      ].join("\n"),
    )
    expect(labels(screen())).toEqual([
      ["Token alerts", "NFT alerts"],
      ["Watched tokens (2)", "Watched NFTs (1)"],
      ["Muted tokens (1)", "Muted NFTs (3)"],
      ["Menu"],
    ])
    expect(
      rows(screen())
        .flat()
        .map((b) => b.callback_data),
    ).toEqual(["al:u:tk", "al:u:na", "wl", "nwl", "mu", "nml", "m"])
  })
})

describe("token alerts", () => {
  it("text is exact, and BIG BUY/SELL follows the chosen percentage", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:tk")
    expect(screen().text).toBe(TOKEN_TEXT)
    await h.tap("al:u:p:big")
    await h.tap("al:u:p:big:2")
    expect((await userSettings()).alerts.big.pctBps).toBe(1000)
    await h.tap("al:u:tk")
    expect(screen().text).toContain(
      "BIG BUY/SELL - one trade worth 10%+ of the bond target or the pool's liquidity.",
    )
    expect(labels(screen()).flat()).toContain("BIG BUY/SELL at: 10%")
  })

  it("has the expected rows", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:tk")
    expect(labels(screen())).toEqual([
      ["NEW TOKEN", "Show Image"],
      ["BONDING", "Show Image"],
      ["PUMPING", "Show Image"],
      ["BONDED", "Show Image"],
      ["DEV SELL", "Show Image"],
      ["BIG BUY/SELL", "Show Image"],
      ["BONDING at: 80%, 90%"],
      ["BIG BUY/SELL at: 5%"],
      ["PUMPING after bond: +20%"],
      ["PUMPING min mcap: $50K"],
      ["Links only: Off"],
      ["Watched Alerts"],
      ["Reset to default", "Back"],
    ])
    expect(find(screen(), "Back").callback_data).toBe("al:u")
  })

  const LINKS_ONLY_TEXT = [
    "<b>Links only</b>",
    "",
    "<b>What is a link?</b> An X, Telegram, or website link the dev set when the token was created. These links are shown at the bottom of each alert under the contract address. At least one link is required to bypass this filter.",
    "",
    "<b>New Tokens:</b> A NEW TOKEN alert without any links is skipped. Other alerts like BONDING, PUMPING, etc are still delivered.",
    "",
    "<b>All Tokens:</b> MAKO will not send any alerts for any token with no link.",
    "",
    "<b>Watched Tokens:</b> This filter never applies to them.",
    "",
    "<b>Please note:</b> Tokens launched on Sentry display links about 30 seconds after a new token is created. If this setting is enabled, new tokens may take up to 1 minute before being sent to you or your group.",
  ].join("\n")

  it.each([
    ["a DM", "u"],
    ["a group", String(G.id)],
  ])("Links only picker and row for %s", async (_, id) => {
    await addUser(sql, 100)
    await addChat(sql, G.id, "supergroup")
    const stored = async () =>
      (id === "u" ? await userSettings() : await chatSettings(G.id)).linksOnly
    await h.tap(`al:${id}:tk`)
    expect(find(screen(), "Links only: Off").callback_data).toBe(`al:${id}:p:linksOnly`)
    await h.tap(`al:${id}:p:linksOnly`)
    expect(screen().text).toBe(LINKS_ONLY_TEXT)
    expect(labels(screen())).toEqual([["Off", "New Tokens", "All Tokens"], ["Back"]])
    expect(rows(screen())[0]!.map((b) => b.style)).toEqual(["success", undefined, undefined])
    expect(find(screen(), "Back").callback_data).toBe(`al:${id}:tk`)
    for (const [i, value, label] of [
      [1, "new", "New Tokens"],
      [2, "all", "All Tokens"],
      [0, "off", "Off"],
    ] as const) {
      await h.tap(`al:${id}:p:linksOnly:${i}`)
      expect(await stored()).toBe(value)
      expect(find(screen(), label).style).toBe("success")
      const toasts = h.calls.flatMap((c) =>
        c.method === "answerCallbackQuery" ? [c.payload.text] : [],
      )
      expect(toasts).toContain(`Links only: ${label}`)
      await h.tap(`al:${id}:tk`)
      expect(labels(screen()).flat()).toContain(`Links only: ${label}`)
      await h.tap(`al:${id}:p:linksOnly`)
    }
    await h.tap(`al:${id}:p:linksOnly:2`)
    await h.tap(`al:${id}:reset:tk`)
    expect(await stored()).toBe("off")
  })

  it("the alert and Image buttons toggle independently, and show green when on", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:tk")
    const first = rows(screen())[0]!
    expect(first.map((b) => b.style)).toEqual(["success", "success"])
    await h.tap("al:u:pumping:on")
    let s = (await userSettings()).alerts.pumping
    expect(s).toMatchObject({ on: false, image: true })
    await h.tap("al:u:pumping:img")
    s = (await userSettings()).alerts.pumping
    expect(s).toMatchObject({ on: false, image: false })
    const pumping = rows(screen())[2]!
    expect(pumping.map((b) => b.style)).toEqual([undefined, undefined])
  })

  it("picker sets pumping threshold", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:p:pumpPct")
    expect(labels(screen())).toEqual([["+15%", "+20%", "+30%", "+50%"], ["Back"]])
    expect(rows(screen())[0]!.map((b) => b.style)).toEqual([
      undefined,
      "success",
      undefined,
      undefined,
    ])
    await h.tap("al:u:p:pumpPct:2")
    expect((await userSettings()).alerts.pumping.pctBps).toBe(3000)
    await h.tap("al:u:tk")
    expect(labels(screen()).flat()).toContain("PUMPING after bond: +30%")
    expect(screen().text).toContain("or 30%+ in its pool, in 10 min.")
  })

  it("picker sets feed floor", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:p:pumpFloor")
    expect(labels(screen())).toEqual([["$25K", "$50K", "$100K", "$250K"], ["Back"]])
    await h.tap("al:u:p:pumpFloor:3")
    expect((await userSettings()).alerts.pumping.floorUsd).toBe(250_000)
    await h.tap("al:u:tk")
    expect(labels(screen()).flat()).toContain("PUMPING min mcap: $250K")
  })

  it("Back from the PUMPING pickers returns to Token alerts", async () => {
    await addUser(sql, 100)
    for (const k of ["pumpPct", "pumpFloor"]) {
      await h.tap(`al:u:p:${k}`)
      expect(find(screen(), "Back").callback_data).toBe("al:u:tk")
    }
    await addChat(sql, G.id, "supergroup", feedsOn("supergroup"))
    await h.tap(`al:${G.id}:p:pumpPct`)
    expect(find(screen(), "Back").callback_data).toBe(`al:${G.id}:tk`)
  })

  it("the BONDING picker is multi-select with the chosen marks green", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:p:bonding")
    expect(labels(screen())).toEqual([["50%", "80%", "90%"], ["Back"]])
    expect(rows(screen())[0]!.map((b) => b.style)).toEqual([undefined, "success", "success"])
    await h.tap("al:u:p:bonding:0")
    expect((await userSettings()).alerts.bonding.marks).toEqual([5000, 8000, 9000])
    await h.tap("al:u:p:bonding:1")
    expect((await userSettings()).alerts.bonding.marks).toEqual([5000, 9000])
    expect(find(screen(), "Back").callback_data).toBe("al:u:tk")
  })
})

describe("NFT alerts", () => {
  it("All collections text is exact and the DM defaults are all on", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:na")
    expect(screen().text).toBe(["<b>NFT alerts · All collections</b>", "", ...ALL_BODY].join("\n"))
    expect(labels(screen())).toEqual([
      ["UPCOMING MINT", "Show Image"],
      ["MINT STARTING", "Show Image"],
      ["MINTED", "Show Image"],
      ["SOLD OUT", "Show Image"],
      ["NEW COLLECTION", "Show Image"],
      ["MINTED 50%"],
      ["Watched Alerts"],
      ["Reset to default", "Back"],
    ])
    expect(
      rows(screen())
        .slice(0, 5)
        .flat()
        .every((b) => b.style === "success"),
    ).toBe(true)
    expect(find(screen(), "Watched Alerts").callback_data).toBe("al:u:nw")
    expect(find(screen(), "Back").callback_data).toBe("al:u")
  })

  it("Watched only text is exact; BIG SALE is on at 0.1 ETH; REMINDERS has no image button; SOLD is off at 0.05 ETH", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:nw")
    expect(screen().text).toBe(
      [
        "<b>NFT alerts · Watched Alerts</b>",
        "",
        "These alerts are only for NFTs you added to your watchlist.",
        "",
        ...WATCHED_BODY,
      ].join("\n"),
    )
    expect(labels(screen())).toEqual([
      ["UNDER FLOOR", "Show Image"],
      ["RARE LISTING", "Show Image"],
      ["FLOOR MOVE", "Show Image"],
      ["SWEEP", "Show Image"],
      ["BIG SALE", "Show Image"],
      ["SOLD", "Show Image"],
      ["REMINDERS"],
      ["UNDER FLOOR: 20%", "RARE: top 10%"],
      ["FLOOR MOVE: 20%", "SWEEP: 5 items"],
      ["BIG SALE: 0.1 ETH", "SOLD at: 0.05 ETH"],
      ["Reset to default"],
      ["All collections", "Back"],
    ])
    expect(rows(screen())[4]!.map((b) => b.style)).toEqual(["success", "success"])
    expect(rows(screen())[5]!.map((b) => b.style)).toEqual([undefined, "success"])
    expect(rows(screen())[6]![0]!.style).toBe("success")
    expect(find(screen(), "All collections").callback_data).toBe("al:u:na")
  })

  it("the SOLD line reads at any price when the minimum is any", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:p:sale")
    expect(labels(screen())).toEqual([
      ["any", "0.01 ETH", "0.05 ETH"],
      ["0.1 ETH", "0.5 ETH", "1 ETH"],
      ["Back"],
    ])
    await h.tap("al:u:p:sale:0")
    await h.tap("al:u:nw")
    expect(screen().text).toContain("SOLD - an item sells at any price.")
    expect(labels(screen()).flat()).toContain("SOLD at: any")
  })

  it("threshold labels follow the settings", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:p:minted:2")
    await h.tap("al:u:p:bigsale:3")
    await h.tap("al:u:p:under:0")
    await h.tap("al:u:p:rare:0")
    await h.tap("al:u:p:floor:2")
    await h.tap("al:u:p:sweep:1")
    await h.tap("al:u:na")
    expect(labels(screen())).toContainEqual(["MINTED 50%, 75%"])
    await h.tap("al:u:nw")
    expect(labels(screen())).toContainEqual(["BIG SALE: 0.5 ETH", "SOLD at: 0.05 ETH"])
    expect(labels(screen())).toContainEqual(["UNDER FLOOR: 10%", "RARE: top 1%"])
    expect(labels(screen())).toContainEqual(["FLOOR MOVE: 30%", "SWEEP: 10 items"])
    expect(screen().text).toContain("UNDER FLOOR - an item lists 10%+ under floor.")
    expect(screen().text).toContain("RARE LISTING - a top 1% item lists near floor.")
  })

  it("MINTED marks are multi-select and BIG SALE single-select, with Back to the screen", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:p:minted")
    expect(labels(screen())).toEqual([["25%", "50%", "75%"], ["Back"]])
    expect(find(screen(), "Back").callback_data).toBe("al:u:na")
    await h.tap("al:u:p:bigsale")
    expect(find(screen(), "Back").callback_data).toBe("al:u:nw")
    expect(labels(screen())).toEqual([["0.05 ETH", "0.1 ETH", "0.25 ETH"], ["0.5 ETH"], ["Back"]])
    expect(find(screen(), "0.1 ETH").style).toBe("success")
  })
})

describe("picker screens", () => {
  it("each picker shows its own line", async () => {
    await addUser(sql, 100)
    const text: Record<string, string> = {
      big: "BIG BUY/SELL - Sends when a single trade is worth the designated % of the token's bond target, or of its pool's liquidity after bonding.",
      minted: "MINTED - Sends when a collection's mint progress crosses the following %:",
      bigsale: "BIG SALE - Sends when an item on your watchlist sells for at least:",
      under:
        "UNDER FLOOR - Sends when an NFT is listed at least this % under the current floor price:",
      rare: "RARE LISTING - Sends when an NFT is listed near floor price with a rarity in the designated % range:",
      floor: "FLOOR MOVE - Sends when the floor price moves this much in 24h:",
      sweep: "SWEEP - Sends when one wallet buys this many NFTs within 10 mins:",
      sale: "SOLD - Sends when an item on your watchlist sells for at least this amount:",
    }
    for (const [kind, line] of Object.entries(text)) {
      await h.tap(`al:u:p:${kind}`)
      expect(screen().text).toBe(line)
    }
    await h.tap("al:u:p:bonding")
    expect(screen().text).toBe("<b>BONDING marks</b>\n\nAlert when a curve passes:")
    await h.tap("al:u:p:pumpPct")
    expect(screen().text).toBe(
      "<b>PUMPING after bond</b>\n\nHow much a bonded token's market cap has to rise within 10 min before you get a PUMPING alert.",
    )
    await h.tap("al:u:p:pumpFloor")
    expect(screen().text).toBe(
      "<b>PUMPING min mcap</b>\n\nBonded tokens below this market cap don't send PUMPING. The floor doesn't apply to tokens you watch.",
    )
  })
})

describe("Reset to default", () => {
  it("restores one screen and leaves the others", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:new:on")
    await h.tap("al:u:upcoming:on")
    await h.tap("al:u:bigsale:on")
    await h.tap("al:u:p:under:0")
    await h.tap("al:u:reset:na")
    const s = await userSettings()
    expect(s.alerts.upcoming.on).toBe(false)
    expect(s.alerts.new.on).toBe(false)
    expect(s.alerts.under.pctBps).toBe(1000)
    expect(s.alerts.bigsale.on).toBe(false)
    await h.tap("al:u:reset:nw")
    expect((await userSettings()).alerts.under.pctBps).toBe(2000)
    expect((await userSettings()).alerts.bigsale.on).toBe(true)
    await h.tap("al:u:reset:tk")
    expect((await userSettings()).alerts.new.on).toBe(false)
    expect(await userSettings()).toEqual(basicPreset("private"))
  })

  it("Reset to default restores both PUMPING thresholds", async () => {
    await addUser(sql, 100)
    await h.tap("al:u:p:pumpPct:3")
    await h.tap("al:u:p:pumpFloor:0")
    expect((await userSettings()).alerts.pumping).toMatchObject({ pctBps: 5000, floorUsd: 25_000 })
    await h.tap("al:u:reset:tk")
    expect((await userSettings()).alerts.pumping).toMatchObject({ pctBps: 2000, floorUsd: 50_000 })
    expect(screen().text).toContain("Token alerts")
  })

  it("keeps a chat's topic routes", async () => {
    await addChat(sql, G.id, "supergroup", {
      ...feedsOn("supergroup"),
      thread: 5,
      routes: { new: 9 },
      pausedRoutes: ["bonded"],
    })
    await h.tap(`al:${G.id}:new:on`)
    await h.tap(`al:${G.id}:reset:tk`)
    const s = await chatSettings(G.id)
    expect(s.alerts.new.on).toBe(false)
    expect(s.thread).toBe(5)
    expect(s.routes).toEqual({ new: 9 })
    expect(s.pausedRoutes).toEqual(["bonded"])
  })
})

describe("a group's settings in the DM", () => {
  it("has Token alerts, NFT alerts, Watched tokens and Watched NFTs above Pause, Remove MAKO and Back", async () => {
    await addChat(sql, G.id, "supergroup")
    await h.tap(`gc:${G.id}`)
    expect(labels(screen())).toEqual([
      ["Token alerts", "NFT alerts"],
      ["Watched tokens", "Watched NFTs"],
      ["Pause", "Remove MAKO"],
      ["Announcements: On"],
      ["Back"],
    ])
    expect(
      rows(screen())
        .flat()
        .map((b) => b.callback_data),
    ).toEqual([
      `al:${G.id}:tk`,
      `al:${G.id}:na`,
      `gl:${G.id}:t`,
      `gl:${G.id}:n`,
      `gc:${G.id}:pause`,
      `gc:${G.id}:remove`,
      `as:${G.id}`,
      "gc",
    ])
  })

  it("titles the screens with the chat name and goes Back to the group's settings", async () => {
    await addChat(sql, G.id, "supergroup")
    await h.tap(`al:${G.id}:tk`)
    expect(screen().text.split("\n")[0]).toBe("<b>Token alerts for Test Group</b>")
    expect(find(screen(), "Back").callback_data).toBe(`al:${G.id}`)
    await h.tap(`al:${G.id}:na`)
    expect(screen().text.split("\n").slice(0, 3)).toEqual([
      "<b>NFT alerts for Test Group</b>",
      "",
      "All collections",
    ])
    await h.tap(`al:${G.id}:nw`)
    expect(screen().text.split("\n").slice(0, 3)).toEqual([
      "<b>NFT alerts for Test Group</b>",
      "",
      "Watched Alerts",
    ])
    expect(find(screen(), "All collections").callback_data).toBe(`al:${G.id}:na`)
  })

  it("NFT alerts default off in a group and need an admin", async () => {
    await addChat(sql, G.id, "supergroup")
    await h.tap(`al:${G.id}:na`)
    // The alert switch (first button of each row) is off; Show Image keeps its own default.
    expect(
      rows(screen())
        .slice(0, 5)
        .map((r) => r[0]!.style),
    ).toEqual(Array(5).fill(undefined))
    nonAdmin()
    for (const data of [
      `al:${G.id}:na`,
      `al:${G.id}:upcoming:on`,
      `al:${G.id}:p:minted:0`,
      `al:${G.id}:reset:nw`,
      `al:${G.id}`,
    ]) {
      await h.tap(data)
      expect(h.last("answerCallbackQuery")).toMatchObject({ text: NOT_ADMIN, show_alert: true })
    }
    expect((await chatSettings(G.id)).alerts.upcoming.on).toBe(false)
  })

  it("BIG SALE is on by default on a group's Watched Alerts screen", async () => {
    await addChat(sql, G.id, "supergroup")
    await h.tap(`al:${G.id}:nw`)
    const bigsale = rows(screen()).find((r) => r[0]!.text === "BIG SALE")!
    expect(bigsale[0]!.style).toBe("success")
  })
})

describe("colour fallback and label lengths", () => {
  it("BUTTON_COLOURS=0 adds on/off text and dots, and nothing else changes", async () => {
    setButtonColours(false)
    await addUser(sql, 100)
    await h.tap("al:u:tk")
    expect(labels(screen())[0]).toEqual(["NEW TOKEN: on", "Show Image: on"])
    await h.tap("al:u:p:bonding")
    expect(labels(screen())[0]).toEqual(["50%", "· 80%", "· 90%"])
  })

  it("every settings label fits", async () => {
    // About 20 characters with 2 buttons per row, 13 with 3, 30 full width.
    const limit = (n: number) => (n >= 3 ? 13 : n === 2 ? 20 : 30)
    await addUser(sql, 100)
    for (const data of [
      "al:u",
      "al:u:tk",
      "al:u:na",
      "al:u:nw",
      "al:u:p:bonding",
      "al:u:p:big",
      "al:u:p:pumpPct",
      "al:u:p:pumpFloor",
      "al:u:p:minted",
      "al:u:p:bigsale",
      "al:u:p:under",
      "al:u:p:rare",
      "al:u:p:floor",
      "al:u:p:sweep",
      "al:u:p:sale",
    ]) {
      await h.tap(data)
      for (const r of rows(screen()))
        for (const b of r)
          expect([...b.text].length, `${data}: ${b.text}`).toBeLessThanOrEqual(limit(r.length))
    }
  })
})
