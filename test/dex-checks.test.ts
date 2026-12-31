import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { createDexChecks, startDexChecks } from "../src/delivery/dex-checks"
import { pollOnce } from "../src/delivery/poller"
import { QUOTE_ASSETS, TOKEN_QUOTES } from "../src/quotes"
import { addChat, addUser, feedsOn, listDeliveries, subscribe, watchToken } from "./helpers/bot"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { dexFixture, fakeDex, type Raw } from "./helpers/dex"
import { addr, launch } from "./helpers/events"

const WETH = "0x4200000000000000000000000000000000000006"
const NATIVE = "0x0000000000000000000000000000000000000000"
const off = () => {
  const s = feedsOn("supergroup")
  s.alerts.pumping.on = false
  return s
}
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
  sql = await resetDb(testDatabaseUrl())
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

  it("reaches a watching group, no muted user and no chat with PUMPING off", async () => {
    await addChat(sql, CHAT, "supergroup", off())
    await watchToken(sql, CHAT, INKU)
    await addChat(sql, -1002, "supergroup", off())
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
    fake.fetch.mock.calls
      .map((c) => new URL(String(c[0])).pathname)
      .filter((p) => p.startsWith("/tokens/"))
      .map((p) => p.split("/").at(-1)!.split(","))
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
    expect(tokensAsked()).toHaveLength(35)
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
    expect(tokensAsked()).toEqual([])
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

describe("the PUMPING feed", () => {
  const listed = () => {
    fake = fakeDex({ pairs: { [WETH]: "pairs-weth", [NATIVE]: "pairs-eth" } })
    checks = start()
  }
  const asked = () =>
    fake.fetch.mock.calls
      .map((c) => new URL(String(c[0])).pathname)
      .filter((p) => p.startsWith("/tokens/"))
      .flatMap((p) => p.split("/").at(-1)!.split(","))
  const pairLists = () =>
    fake.fetch.mock.calls.filter((c) => String(c[0]).includes("/token-pairs/")).length
  const rising = (o: Raw = {}) => at(600_000, { priceChange: { m5: 25 }, ...o })

  it("asks for both pool lists every 2 minutes and checks the other tokens", async () => {
    listed()
    await check()
    expect(pairLists()).toBe(2)
    expect(asked()).toContain(INKU)
    await check()
    expect(pairLists()).toBe(2)
    await check()
    expect(pairLists()).toBe(4)
  })

  it("never adds a quote asset or a supported token from the lists", async () => {
    await insertEvents(sql, [launch({ token: INKU })])
    listed()
    await check()
    const all = asked()
    expect(all).not.toContain(INKU)
    expect(all).not.toContain(NATIVE)
    for (const quote of Object.keys(QUOTE_ASSETS))
      if (!TOKEN_QUOTES.includes(quote)) expect(all).not.toContain(quote)
  })

  it("alerts on SENTRY, which other launches are paired with (synthetic)", async () => {
    const SENTRY = "0x33fff28d963ecd1af7bfcffd271b688a137d46b8"
    await addUser(sql, 100)
    await watcher(101, SENTRY)
    listed()
    await check(rising({ baseToken: { ...inku!.baseToken, address: SENTRY, symbol: "SENTRY" } }))
    expect((await sent()).sort()).toContain("101 pumping")
  })

  it("keeps SENTRY from the pool lists (synthetic)", async () => {
    const SENTRY = "0x33fff28d963ecd1af7bfcffd271b688a137d46b8"
    fake = fakeDex()
    const dex = { ...fake.dex, pairedWith: async () => [SENTRY, WETH] }
    checks = createDexChecks({ sql, dex, log: () => {}, report, now: () => clock })
    await check()
    expect(asked()).toEqual([SENTRY])
  })

  it("alerts feeds on a busy token's first check", async () => {
    await addChat(sql, CHAT, "supergroup")
    await addChat(sql, -1002, "supergroup", off())
    await addUser(sql, 100)
    listed()
    await check(rising())
    expect((await sent()).sort()).toEqual(["-1001 pumping", "100 pumping"])
    expect((await card()).rows[0]).toEqual(["pumped", "+25% (5m)"])
    checks = start()
    await check(rising())
    expect(await sent()).toHaveLength(2)
  })

  it.each([
    ["the feed's market cap minimum", { marketCap: 49_999 }],
    ["$25,000 of 24-hour volume", { volume: { h24: 24_999, h1: 9_000 } }],
    ["$5,000 of 1-hour volume", { volume: { h24: 90_000, h1: 4_999 } }],
    ["$10,000 of liquidity", { liquidity: { usd: 9_999 } }],
  ])("keeps a token under %s out of feeds, and still tells its watchers", async (_, under) => {
    await addUser(sql, 100)
    await watcher(101)
    listed()
    await check(rising(under))
    expect(await sent()).toEqual(["101 pumping"])
  })

  it("lets a token at each minimum into feeds", async () => {
    await addUser(sql, 100)
    listed()
    await check(
      rising({ marketCap: 50_000, volume: { h24: 25_000, h1: 5_000 }, liquidity: { usd: 10_000 } }),
    )
    expect(await sent()).toEqual(["100 pumping"])
  })

  it("keeps the last list for an hour when the pool lists fail, and still checks watched tokens", async () => {
    await watcher(100, addr(1))
    listed()
    await check()
    fake.state.pairsDown = true
    fake.fetch.mockClear()
    await check(undefined, 3600)
    expect(asked()).toContain(INKU)
    fake.fetch.mockClear()
    await check(undefined, 61)
    expect(asked()).toEqual([addr(1)])
  })
})

describe("Links only", () => {
  const X = { socials: [{ type: "twitter", url: "https://x.com/inku" }] }
  const chat = (linksOnly: "off" | "new" | "all", id = CHAT) =>
    addChat(sql, id, "supergroup", { ...feedsOn("supergroup"), linksOnly })
  /** INKU rising, listed on a pool list; its recorded entry has no links. */
  const rise = async (o: Raw = {}) => {
    fake = fakeDex({ pairs: { [WETH]: "pairs-weth", [NATIVE]: "pairs-eth" } })
    checks = start()
    await check(at(600_000, { priceChange: { m5: 25 }, ...o }))
  }

  it("All Tokens skips a token without links; the other values send it (synthetic)", async () => {
    await chat("off", -1001)
    await chat("new", -1002)
    await chat("all", -1003)
    await rise()
    expect((await sent()).sort()).toEqual(["-1001 pumping", "-1002 pumping"])
  })

  it("All Tokens sends a linked one at once, with its links on the card (synthetic)", async () => {
    await chat("all")
    await rise({ info: X })
    expect(await sent()).toEqual(["-1001 pumping"])
    expect((await card()).links).toEqual([{ label: "X", url: "https://x.com/inku" }])
    const [r] = await sql<{ after: Date | null }[]>`select send_after as after from bot.deliveries`
    expect(r!.after).toBeNull()
  })

  it("a watched token is sent without links (synthetic)", async () => {
    await chat("all")
    await watchToken(sql, CHAT, INKU)
    await rise()
    expect(await sent()).toEqual(["-1001 pumping"])
  })

  it("MCAP TARGET shows the links too (synthetic)", async () => {
    const id = await watcher()
    await sql`
      update bot.subscriptions set target_usd = 700000, target_up = true, target_set_usd = 500000,
        target_set_at = to_timestamp(${clock}) where user_id = ${id}`
    await rise({ info: X, marketCap: 800_000 })
    const i = (await listDeliveries(sql)).findIndex((d) => d.alert === "mcap")
    expect((await card(i)).links.map((l) => l.label)).toEqual(["X"])
  })
})

describe("with DexScreener not answering", () => {
  it("leaves the event poller's alerts on time", async () => {
    await addUser(sql, 101)
    const never = () => new Promise<never>(() => {})
    const dex = { ...fake.dex, tokens: never, pairedWith: never }
    const stop = startDexChecks({ sql, dex, log: () => {}, report })
    try {
      await insertEvents(sql, [launch()])
      await sql`insert into bot.state (key, value) values ('events_cursor', '0')`
      const started = Date.now()
      const deps = {
        sql,
        prices: { usd: () => 2500, symbol: () => "ETH" },
        log: () => {},
        report,
        readHolds: async () => ({ pct: 0, now: false }),
      }
      expect(await pollOnce(deps)).toBe(1)
      expect(Date.now() - started).toBeLessThan(2000)
      expect(await sent()).toEqual(["101 new"])
    } finally {
      stop()
    }
  })
})
