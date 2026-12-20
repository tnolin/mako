import { afterAll, beforeEach, describe, expect, inject, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { createDexChecks } from "../src/delivery/dex-checks"
import { basicPreset } from "../src/settings"
import { addChat, addUser, listDeliveries, subscribe, watchToken } from "./helpers/bot"
import { insertEvents, resetDb } from "./helpers/db"
import { dexFixture, fakeDex, type Raw } from "./helpers/dex"
import { addr, launch } from "./helpers/events"

const INKU = "0x2473fbb6c037948f3d02ca65d6308d97fad826a1"
const [inku] = dexFixture("inku") as Raw[]
const CHAT = -1001

let sql: Sql
let fake: ReturnType<typeof fakeDex>
let checks: ReturnType<typeof createDexChecks>
let clock: number
const report = vi.fn()

/** INKU's recorded entry at another market cap, with no 5-minute move (synthetic). */
const at = (mcap: number, o: Raw = {}): Raw => ({
  ...inku,
  marketCap: mcap,
  priceChange: { m5: 0 },
  ...o,
})
const start = () => createDexChecks({ sql, dex: fake.dex, log: () => {}, report, now: () => clock })
/** Moves the clock a minute on and checks with the token at `entry`. */
async function check(entry?: Raw, seconds = 60) {
  clock += seconds
  if (entry) fake.state.tokens = [entry]
  await checks.tick()
}
const sent = async () => (await listDeliveries(sql)).map((d) => `${d.chat_id} ${d.alert}`)
const card = async (i = 0) => {
  const p = (await listDeliveries(sql))[i]!.card
  if (p.type !== "card") throw new Error("not a card")
  return p.card
}
const watcher = async (tg = 100, token = INKU) => {
  const id = await addUser(sql, tg)
  await subscribe(sql, id, "watch", token)
  return id
}

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(inject("databaseUrl"))
  clock = 1_797_800_000
  fake = fakeDex()
  report.mockReset()
  checks = start()
})
afterAll(() => sql.end())

describe("PUMPING for a watched token", () => {
  it("sends once on a 20% rise, then again only after re-arming and an hour", async () => {
    await watcher()
    await check(at(500_000))
    expect(await sent()).toEqual([])
    await check(at(600_000))
    expect(await sent()).toEqual(["100 pumping"])
    const c = await card()
    expect(c).toMatchObject({
      title: "PUMPING",
      ticker: "INKU",
      launchpad: "DexScreener",
      token: INKU,
    })
    expect(c.rows.slice(0, 5)).toEqual([
      ["pumped", "+20% (1m)"],
      ["mcap", "$600K"],
      ["liquidity", "$378K"],
      ["volume", "$80.6K (1h)"],
      ["trades", "434 buys | 377 sells (1h)"],
    ])
    expect(c.rows[5]![0]).toBe("pool age")
    await check(at(700_000))
    expect(await sent()).toHaveLength(1)
    // Back under +5% of the low re-arms it, but the hour has not passed.
    await check(at(500_000))
    await check(at(700_000))
    expect(await sent()).toHaveLength(1)
    await check(at(500_000), 3600)
    await check(at(600_000))
    expect(await sent()).toHaveLength(2)
  })

  it("stays quiet under the chat's threshold", async () => {
    await watcher()
    await check(at(500_000))
    await check(at(599_000))
    expect(await sent()).toEqual([])
  })

  it("uses the 5-minute price change on a token's first check", async () => {
    await watcher()
    await check(at(600_000, { priceChange: { m5: 25 } }))
    expect(await sent()).toEqual(["100 pumping"])
    expect((await card()).rows[0]).toEqual(["pumped", "+25% (5m)"])
    // The low it worked out stays, so the next check does not read the rise as over.
    await check(at(600_000))
    expect(await sent()).toHaveLength(1)
  })

  it("reaches a watching group and no muted or non-watching chat", async () => {
    await addChat(sql, CHAT, "supergroup")
    await watchToken(sql, CHAT, INKU)
    await addChat(sql, -1002, "supergroup", basicPreset("supergroup"))
    const muted = await addUser(sql, 101)
    await subscribe(sql, muted, "mute", INKU)
    await check(at(500_000))
    await check(at(600_000))
    expect(await sent()).toEqual([`${CHAT} pumping`])
  })

  it("sends nothing on a changed pool, and measures from there", async () => {
    await watcher()
    await check(at(500_000))
    const pairAddress = "0xbe5f0cdf57fc2f9186a3187e59dedb1b7a02476b"
    await check(at(700_000, { pairAddress }))
    await check(at(700_000, { pairAddress }))
    expect(await sent()).toEqual([])
    await check(at(900_000, { pairAddress }))
    expect(await sent()).toEqual(["100 pumping"])
  })

  it("sends nothing with liquidity missing or under $1,000", async () => {
    await watcher()
    await check(at(500_000))
    await check(at(700_000, { liquidity: { usd: 999 } }))
    await check(at(700_000, { liquidity: undefined }))
    expect(await sent()).toEqual([])
    await check(at(700_000, { liquidity: { usd: 1000 } }))
    expect(await sent()).toEqual(["100 pumping"])
  })

  it("is not repeated by a restart within the hour", async () => {
    await watcher()
    await check(at(500_000))
    await check(at(600_000))
    checks = start()
    await check(at(600_000, { priceChange: { m5: 25 } }))
    expect(await sent()).toHaveLength(1)
  })
})

describe("MCAP TARGET", () => {
  const target = (userId: string, usd: number, up = true) => sql`
    update bot.subscriptions set target_usd = ${usd}, target_up = ${up}, target_set_usd = 500000,
      target_set_at = to_timestamp(${clock}) where user_id = ${userId}`

  it("fires once for whoever set it, and clears the target", async () => {
    const id = await watcher()
    await watcher(101)
    await target(id, 550_000)
    await check(at(549_000))
    expect(await sent()).toEqual([])
    await check(at(560_000))
    expect(await sent()).toEqual(["100 mcap"])
    const c = await card()
    expect(c.title).toBe("MCAP TARGET")
    expect(c.rows.slice(0, 3)).toEqual([
      ["mcap", "$560K"],
      ["target", "$550K (set at $500K)"],
      ["volume", "$80.6K (1h)"],
    ])
    expect(c.rows[3]![0]).toBe("pool age")
    await check(at(570_000))
    expect(await sent()).toHaveLength(1)
    const [row] = await sql`select target_usd from bot.subscriptions where user_id = ${id}`
    expect(row!.target_usd).toBeNull()
  })

  it("fires downwards and for a group", async () => {
    await addChat(sql, CHAT, "supergroup")
    await watchToken(sql, CHAT, INKU)
    await sql`update bot.chat_token_watches set target_usd = 400000, target_up = false,
      target_set_usd = 500000, target_set_at = to_timestamp(${clock})`
    await check(at(390_000))
    expect(await sent()).toEqual([`${CHAT} mcap`])
  })

  it("waits out a thin pool", async () => {
    const id = await watcher()
    await target(id, 550_000)
    await check(at(560_000, { liquidity: { usd: 500 } }))
    expect(await sent()).toEqual([])
  })
})

describe("the check loop", () => {
  const tokensAsked = () =>
    fake.fetch.mock.calls.map((c) => new URL(String(c[0])).pathname.split("/").at(-1)!.split(","))
  const manyWatched = async (n: number) => {
    const id = await addUser(sql, 100)
    await sql`insert into bot.subscriptions (user_id, kind, target)
      select ${id}, 'watch', '0x' || lpad(to_hex(g), 40, '0') from generate_series(1, ${n}) g`
  }

  it("asks for 31 watched tokens in two requests, however many chats watch each", async () => {
    await manyWatched(31)
    await watcher(101, addr(1))
    await check()
    expect(tokensAsked().map((a) => a.length)).toEqual([30, 1])
  })

  it("makes at most 35 requests a minute, and reaches the rest next", async () => {
    await manyWatched(1060)
    await check()
    expect(fake.fetch).toHaveBeenCalledTimes(35)
    const first = new Set(tokensAsked().flat())
    fake.fetch.mockClear()
    await check()
    expect(
      tokensAsked()
        .flat()
        .filter((a) => !first.has(a)),
    ).toHaveLength(10)
  })

  it("leaves a token with a launch event to the event alerts", async () => {
    await watcher()
    await check(at(500_000))
    await insertEvents(sql, [launch({ token: INKU })])
    fake.fetch.mockClear()
    await check(at(900_000))
    expect(fake.fetch).not.toHaveBeenCalled()
    expect(await sent()).toEqual([])
  })

  it("leaves the event cursor alone", async () => {
    await sql`insert into bot.state (key, value) values ('events_cursor', '7')`
    await watcher()
    await check(at(500_000))
    await check(at(600_000))
    const [c] = await sql`select value from bot.state where key = 'events_cursor'`
    expect(c!.value).toBe("7")
  })

  it("skips a failed request and reports 30 minutes of failures once", async () => {
    await watcher()
    fake.state.down = true
    for (let i = 0; i < 30; i++) await check()
    expect(report).not.toHaveBeenCalled()
    await check()
    await check()
    expect(report).toHaveBeenCalledExactlyOnceWith("DexScreener unavailable for 30 minutes")
    fake.state.down = false
    await check(at(500_000))
    await check(at(600_000))
    expect(await sent()).toEqual(["100 pumping"])
  })
})
