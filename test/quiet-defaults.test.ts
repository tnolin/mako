import { readFileSync } from "node:fs"
import type postgres from "postgres"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Card } from "../src/cards/card"
import type { Sql } from "../src/db"
import { type Audience, loadAudience, route } from "../src/delivery/recipients"
import { createBot } from "../src/platforms/telegram/bot"
import type { Prices } from "../src/prices"
import type { Candidate } from "../src/rules/index"
import {
  type AlertKind,
  basicPreset,
  type ChatType,
  NFT_ALL_ALERTS,
  type Settings,
  TOKEN_ALERTS,
} from "../src/settings"
import { addChat, addUser, subscribe, watchToken } from "./helpers/bot"
import { resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, T0 } from "./helpers/events"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness, type Payload } from "./helpers/tg"

const TOKEN = addr(0xc5)
const G = { id: -1001, type: "supergroup" as const, title: "Test Group" }
const prices: Prices = { usd: () => 2500, symbol: () => "ETH" }
let sql: Sql
let h: ReturnType<typeof harness>

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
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
    }),
  )
})
afterAll(() => sql.end())

let seq = 0
function cand(alert: AlertKind, o: Partial<Candidate> = {}): Candidate {
  const id = String(++seq)
  return {
    alert,
    eventId: id,
    target: TOKEN,
    dedupeKey: `${alert}:${id}`,
    priority: 3,
    eventTs: T0,
    card: { alert, title: alert, rows: [], links: [] } as unknown as Card,
    ...o,
  }
}
const pump = (gainBps: number) =>
  cand("pumping", { pump: { token: TOKEN, gainBps }, mcapUsd: 1_000_000 })
/** One candidate of each token alert, at values every default threshold passes. */
const everyToken = () => [
  cand("new"),
  cand("bonding", { mark: 8000 }),
  cand("pumping"),
  cand("bonded"),
  cand("devsell"),
  cand("big", { sizeBps: 1000 }),
]
type Kind = "private" | "supergroup" | "channel"
function audience(kind: Kind, settings: Settings, watching: boolean): Audience {
  const ids = new Set(watching ? ["1"] : [])
  return {
    users: kind === "private" ? [{ userId: "1", chatId: "1", settings }] : [],
    chats: kind === "private" ? [] : [{ chatId: "1", chatType: kind, settings }],
    watch: new Map([[TOKEN, ids]]),
    chatWatch: new Map([[TOKEN, ids]]),
    mute: new Map(),
    lastPump: new Map(),
    watches: new Map(),
    nftMutes: new Map(),
    listingSent: new Map(),
    underSent: new Map(),
    lastFloor: new Map(),
  }
}
const sent = (kind: Kind, s: Settings, cs: Candidate[], watching = false) =>
  route(cs, audience(kind, s, watching)).map((d) => d.alert)

describe("new chats", () => {
  it.each(["private", "supergroup", "channel"] as const)(
    "a new %s gets no feed alert and every alert of a watched token",
    (kind) => {
      const s = basicPreset(kind)
      for (const a of [...TOKEN_ALERTS, ...NFT_ALL_ALERTS]) expect(s.alerts[a].on).toBe(false)
      expect(sent(kind, s, [...everyToken(), pump(9000)])).toEqual([])
      expect(sent(kind, s, everyToken(), true)).toEqual([
        "bonding",
        "pumping",
        "bonded",
        "devsell",
        "big",
      ])
      expect(sent(kind, s, [pump(2000)], true)).toEqual(["pumping"])
    },
  )
})

describe("watched token alerts", () => {
  const only = (alert: AlertKind) =>
    [
      cand("bonding", { mark: 8000 }),
      cand("pumping"),
      pump(9000),
      cand("bonded"),
      cand("devsell"),
      cand("big", { sizeBps: 1000 }),
    ].filter((c) => c.alert === alert)

  it.each(["private", "supergroup"] as const)("each switch stops only its alert (%s)", (kind) => {
    for (const a of ["bonding", "pumping", "bonded", "devsell", "big"] as const) {
      const s = basicPreset(kind)
      s.watched[a].on = false
      expect(sent(kind, s, only(a), true)).toEqual([])
      const other = a === "devsell" ? "bonded" : "devsell"
      expect(sent(kind, s, only(other), true)).toEqual([other])
      // The feed switch still sends it.
      s.alerts[a].on = true
      expect(sent(kind, s, only(a), true)).not.toEqual([])
    }
  })

  it("applies its own marks, percentage and gain, not the feed's", () => {
    const s = basicPreset("supergroup")
    s.watched.bonding.marks = [9000]
    s.watched.big.pctBps = 1000
    s.watched.pumping.pctBps = 5000
    s.alerts.bonding.marks = [8000]
    s.alerts.big.pctBps = 250
    s.alerts.pumping.pctBps = 1500
    const low = () => [cand("bonding", { mark: 8000 }), cand("big", { sizeBps: 500 }), pump(2000)]
    expect(sent("supergroup", s, low(), true)).toEqual([])
    expect(sent("supergroup", s, [cand("bonding", { mark: 9000 })], true)).toEqual(["bonding"])
    expect(sent("supergroup", s, [cand("big", { sizeBps: 1000 })], true)).toEqual(["big"])
    expect(sent("supergroup", s, [pump(5000)], true)).toEqual(["pumping"])
  })

  it("a new DM watches every bonding mark", () => {
    expect(
      sent("private", basicPreset("private"), [cand("bonding", { mark: 5000 })], true),
    ).toEqual(["bonding"])
    expect(basicPreset("supergroup").watched.bonding.marks).toEqual([8000, 9000])
  })
})

describe("rows stored before the change", () => {
  /** The preset as it was stored while feed alerts defaulted to on: no `watched` block. */
  const oldRow = (kind: ChatType) => {
    const { watched: _, ...s } = basicPreset(kind)
    for (const a of TOKEN_ALERTS) s.alerts[a].on = true
    for (const a of NFT_ALL_ALERTS) s.alerts[a].on = kind === "private"
    return s as unknown as Record<string, unknown>
  }
  const json = (v: unknown) => sql.json(v as postgres.JSONValue)
  const migration = () =>
    sql.unsafe(
      readFileSync(new URL("../src/migrations/0016_quiet_defaults.sql", import.meta.url), "utf8"),
    )
  const load = async () => {
    const aud = await loadAudience(sql, [TOKEN])
    return { u: aud.users[0]!.settings, c: aud.chats[0]!.settings }
  }
  const insert = async (user: unknown, chat: unknown) => {
    await sql`insert into bot.users (platform_user_id, settings) values (100, ${json(user)})`
    await sql`insert into bot.chats (chat_id, kind, settings, active)
      values (${G.id}, 'supergroup', ${json(chat)}, true)`
  }

  it.each([
    ["a full row", oldRow("private"), oldRow("supergroup")],
    ["a row with no keys", {}, {}],
    [
      "a row with partial keys",
      { alerts: { new: { image: false }, upcoming: {} } },
      { alerts: { bonding: { marks: [5000] } } },
    ],
  ])("%s keeps the feeds it had", async (_name, user, chat) => {
    await insert(user, chat)
    await migration()
    const { u, c } = await load()
    for (const a of TOKEN_ALERTS) expect([u.alerts[a].on, c.alerts[a].on]).toEqual([true, true])
    for (const a of NFT_ALL_ALERTS) expect([u.alerts[a].on, c.alerts[a].on]).toEqual([true, false])
  })

  it("keeps switches that were off, and other stored values", async () => {
    const s = oldRow("private") as { alerts: Record<string, { on: boolean }> }
    s.alerts.new!.on = false
    s.alerts.upcoming!.on = false
    await insert(s, { alerts: { launch: { on: true } }, thread: 4 })
    await migration()
    const { u, c } = await load()
    expect([u.alerts.new.on, u.alerts.upcoming.on, c.alerts.launch.on]).toEqual([
      false,
      false,
      true,
    ])
    expect(c.thread).toBe(4)
  })

  it("derives watched settings from what the row sent to watchers", async () => {
    await insert(
      { alerts: { pumping: { pctBps: 3000 }, bonding: { marks: [9000] }, big: { pctBps: 1000 } } },
      { alerts: { pumping: { pctBps: 5000 }, bonding: { marks: [5000] }, big: { pctBps: 250 } } },
    )
    await migration()
    const { u, c } = await load()
    expect(u.watched).toMatchObject({
      bonding: { on: true, marks: [5000, 8000, 9000] },
      big: { on: true, pctBps: 500 },
      pumping: { on: true, pctBps: 3000 },
    })
    expect(c.watched).toMatchObject({
      bonding: { on: true, marks: [5000] },
      big: { on: true, pctBps: 250 },
      pumping: { on: true, pctBps: 5000 },
    })
  })
})

type B = { text: string; url?: string; callback_data?: string }
const kbOf = (p: Payload | undefined) => (p?.reply_markup?.inline_keyboard ?? []) as B[][]
const data = () => kbOf(h.last("editMessageText")).flatMap((r) => r.map((b) => b.callback_data))
const stored = async () => (await sql<{ s: Settings }[]>`select settings as s from bot.users`)[0]!.s
const nonAdmin = () =>
  h.on("getChatMember", (p) => ({
    status: "member",
    user: { id: p.user_id, is_bot: false, first_name: "A" },
  }))

describe("Watched token alerts screen", () => {
  beforeEach(() => addUser(sql, 100).then(() => {}))

  it("opens from Token alerts, and its switches and thresholds change only watched tokens", async () => {
    await h.tap("al:u:tk")
    expect(data()).toContain("al:u:tw")
    await h.tap("al:u:tw")
    expect(data()).toEqual([
      "al:u:w:bonding",
      "al:u:w:pumping",
      "al:u:w:bonded",
      "al:u:w:devsell",
      "al:u:w:big",
      "al:u:p:wbonding",
      "al:u:p:wbig",
      "al:u:p:wpumpPct",
      "al:u:reset:tw",
      "al:u:tk",
      "al:u",
    ])
    const feed = (await stored()).alerts
    await h.tap("al:u:w:big")
    await h.tap("al:u:p:wbonding:0")
    await h.tap("al:u:p:wbig:2")
    await h.tap("al:u:p:wpumpPct:3")
    const s = await stored()
    expect(s.watched).toMatchObject({
      big: { on: false, pctBps: 1000 },
      bonding: { marks: [8000, 9000] },
      pumping: { pctBps: 5000 },
    })
    expect(s.alerts).toEqual(feed)
    await h.tap("al:u:reset:tw")
    expect((await stored()).watched).toEqual(basicPreset("private").watched)
  })

  it("offers USD amounts beside the percentages for BIG BUY/SELL", async () => {
    await h.tap("al:u:p:wbig")
    expect(data()).toEqual(
      expect.arrayContaining([0, 1, 2, 3, 4, 5, 6].map((i) => `al:u:p:wbig:${i}`)),
    )
    await h.tap("al:u:p:wbig:3")
    expect((await stored()).watched.big).toMatchObject({ pctBps: 500, usd: 50 })
    await h.tap("al:u:p:wbig:2")
    expect((await stored()).watched.big).toEqual({ on: true, pctBps: 1000 })
    await h.tap("al:u:p:wbig:6")
    expect((await stored()).watched.big.usd).toBe(1000)
    await h.tap("al:u:reset:tw")
    expect((await stored()).watched.big.usd).toBeUndefined()
  })

  it("works for a group's settings", async () => {
    await addChat(sql, G.id, "supergroup")
    await h.tap(`al:${G.id}:tw`)
    await h.tap(`al:${G.id}:w:devsell`)
    const [c] = await sql<{ s: Settings }[]>`select settings as s from bot.chats`
    expect(c!.s.watched.devsell.on).toBe(false)
  })

  it("is linked from the watched lists, in a DM and in a group's settings", async () => {
    await addChat(sql, G.id, "supergroup")
    const user = (await sql<{ id: string }[]>`select id::text from bot.users`)[0]!.id
    await subscribe(sql, user, "watch", TOKEN)
    await watchToken(sql, G.id, TOKEN)
    for (const [list, screen] of [
      ["wl", "al:u:tw"],
      ["nwl", "al:u:nw"],
      [`gl:${G.id}:t`, `al:${G.id}:tw`],
      [`gl:${G.id}:n`, `al:${G.id}:nw`],
    ]) {
      await h.tap(list!)
      expect(data()).toContain(screen)
    }
  })
})

describe("Groups & channels", () => {
  const listed = async (from: number) => {
    await h.tap("gc", { from })
    return data().filter((d) => /^gc:-/.test(d ?? ""))
  }
  beforeEach(async () => {
    await addUser(sql, 100)
    await addUser(sql, 200)
  })

  it("lists a chat for an admin who didn't add or set it up", async () => {
    await addChat(sql, G.id, "supergroup")
    expect(await listed(200)).toEqual([`gc:${G.id}`])
  })

  it("leaves it out for a non-admin", async () => {
    await addChat(sql, G.id, "supergroup")
    nonAdmin()
    expect(await listed(200)).toEqual([])
  })

  it("lists a paused chat for any admin, and one never set up only for who added it", async () => {
    await addChat(sql, G.id, "supergroup", undefined, { active: false })
    await sql`update bot.chats set paused_reason = 'paused'`
    await addChat(sql, -1002, "supergroup", undefined, { active: false })
    expect(await listed(200)).toEqual([`gc:${G.id}`])
  })
})

describe("/setup", () => {
  const QUIET = "All alerts are off. Send /watch to get a token's or collection's alerts."

  it("says alerts are off in a new group, and not in one with a feed on", async () => {
    await addUser(sql, 100)
    await h.text("/setup", { chat: G })
    expect(h.last("sendMessage")!.text).toContain(QUIET)
    await sql`update bot.chats set settings = jsonb_set(settings, '{alerts,bonded,on}', 'true')`
    await h.text("/setup", { chat: G })
    expect(h.last("sendMessage")!.text).not.toContain(QUIET)
  })
})
