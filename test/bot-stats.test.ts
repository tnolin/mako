import type { StoredEvent } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Sql } from "../src/db"
import type { DexScreener, DexToken } from "../src/dexscreener"
import { utcDate } from "../src/format"
import { BAD_TIME, failed, GATHERING, NOT_YOURS } from "../src/menus/stats"
import type { ItemReader } from "../src/nft/opensea"
import { loadNftState, type NftState } from "../src/nft/state"
import { createBot } from "../src/platforms/telegram/bot"
import type { Prices } from "../src/prices"
import { buildAnswer } from "../src/stats/build"
import { tokensChart } from "../src/stats/market"
import type { History } from "../src/stats/money"
import { nftChart } from "../src/stats/nft"
import { decodeButton, METRICS, STAT_WINDOWS, type Target } from "../src/stats/parse"
import {
  BLOCK_EPOCH,
  poolFlows,
  type Run,
  runner,
  traders,
  traderTotals,
} from "../src/stats/queries"
import { svgOf } from "../src/stats/render"
import { tokenChart } from "../src/stats/token"
import type { CheckToken } from "../src/token-check"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, ETH, launch, nftCollection, nftSale, nftStats, swap } from "./helpers/events"
import { testImages } from "./helpers/images"
import { connectAsBotRole } from "./helpers/roles"
import { BOT_INFO, harness, type Payload } from "./helpers/tg"

const DAY = 86_400
const NOW = 1_800_000_000
/** ETH/USD in every test. */
const RATE = 2000
const HKT = addr(0xa1)
const OTHER = addr(0xa2)
const MIM = addr(0xa3)
const BUNNIES = addr(0xc0)
const ZERO = addr(0)
const POOL = `0x${"11".repeat(32)}`
const MIM_POOL = `0x${"22".repeat(32)}`
const OTHER_POOL = `0x${"33".repeat(32)}`

const at = (daysAgo: number) => NOW - daysAgo * DAY
const block = (ts: number) => String(ts - BLOCK_EPOCH)

function hktSwap(o: {
  days: number
  side: "buy" | "sell"
  eth: number
  trader: number
  price: bigint
  token?: `0x${string}`
}) {
  const ts = at(o.days)
  const marketCap = String(o.price * 10n ** 9n)
  return swap({
    token: o.token ?? HKT,
    launchpad: "hookit",
    blockTimestamp: ts,
    blockNumber: block(ts),
    side: o.side,
    trader: addr(o.trader),
    quoteAmount: String(BigInt(o.eth) * ETH),
    price: String(o.price),
    marketCap,
    athMarketCap: marketCap,
  })
}

const sale = (days: number, eth: number, tokenId: string, buyer: number) => {
  const ts = at(days)
  return nftSale({
    contract: BUNNIES,
    blockTimestamp: ts,
    blockNumber: block(ts),
    priceWei: String(BigInt(eth * 1000) * 10n ** 15n),
    tokenId,
    buyer: addr(buyer),
  })
}

const events = (): StoredEvent[] => [
  launch({
    token: HKT,
    launchpad: "hookit",
    name: "HOOKIT",
    ticker: "HKT",
    startsInPool: true,
    blockTimestamp: at(40),
    blockNumber: block(at(40)),
  }),
  launch({
    token: OTHER,
    launchpad: "hookit",
    name: "<b>Evil & Co",
    ticker: "EVIL",
    startsInPool: true,
    blockTimestamp: at(3),
    blockNumber: block(at(3)),
  }),
  hktSwap({ days: 10, side: "buy", eth: 2, trader: 1, price: 10n ** 12n }),
  hktSwap({ days: 5, side: "sell", eth: 1, trader: 2, price: 2n * 10n ** 12n }),
  hktSwap({ days: 1, side: "buy", eth: 3, trader: 1, price: 4n * 10n ** 12n }),
  hktSwap({ days: 2, side: "buy", eth: 9, trader: 3, price: 10n ** 12n, token: OTHER }),
  nftCollection({
    contract: BUNNIES,
    slug: "ink-bunnies",
    name: "Ink Bunnies",
    blockTimestamp: at(60),
    blockNumber: block(at(60)),
  }),
  nftStats({
    contract: BUNNIES,
    floorWei: String(2n * 10n ** 17n),
    owners: 564,
    totalSupply: "3310",
    blockTimestamp: at(0),
  }),
  sale(9, 0.1, "1", 0xb1),
  sale(4, 0.3, "2", 0xb2),
  sale(2, 0.2, "3", 0xb1),
]

/** Pool hours for HKT (with the trades above) and MIM, which has no launch. */
async function seedPools(sql: Sql) {
  const pool = async (id: string, token: string) =>
    sql`insert into indexer.v4_pools values ('m', ${id}, ${ZERO}, ${token}, ${ZERO}, 1)`
  await pool(POOL, HKT)
  await pool(MIM_POOL, MIM)
  await pool(OTHER_POOL, OTHER)
  // ETH is currency0, so a buy is zero_for_one. sqrt(1e6) · 2^96: a million MIM per ETH.
  const sqrt = (perEth: number) =>
    String(BigInt(Math.round(Math.sqrt(perEth) * 2 ** 48)) * 2n ** 48n)
  const hour = async (id: string, daysAgo: number, price: number, buy: number, sell: number) => {
    const ts = new Date((at(daysAgo) - (at(daysAgo) % 3600)) * 1000)
    await sql`insert into indexer.v4_pool_hours values ('m', ${id}, ${ts}, ${sqrt(price)}, ${sqrt(price)},
      ${sqrt(price)}, ${sqrt(price)}, ${buy > 0 ? 1 : 0}, ${String(BigInt(buy) * ETH)}, 0,
      ${sell > 0 ? 1 : 0}, 0, ${String(BigInt(sell) * ETH)})`
  }
  await hour(OTHER_POOL, 2, 1e6, 90, 0)
  await hour(MIM_POOL, 8, 1e6, 4, 0)
  await hour(MIM_POOL, 2, 5e5, 6, 2)
  await hour(POOL, 10, 1e6, 2, 0)
  await hour(POOL, 5, 5e5, 0, 1)
  await hour(POOL, 1, 25e4, 3, 0)
}

const mim: DexToken = {
  address: MIM,
  name: "Magic Money",
  ticker: "MIM",
  pool: MIM_POOL,
  priceUsd: RATE / 5e5,
  mcap: null,
  liquidity: 5000,
  volume24h: 100,
  volume1h: null,
  trades24h: null,
  trades1h: null,
  change5m: null,
  poolCreatedAt: null,
  imageUrl: null,
  links: [],
}
const dex: DexScreener = {
  lookup: async (a) => (a === MIM ? mim : null),
  search: async (name) => (name.toLowerCase() === "mim" ? [mim] : []),
  tokens: async (all) => (all.includes(MIM) ? [mim] : []),
  pairedWith: async () => [],
}

let admin: Sql
let sql: Sql
let state: NftState
let h: ReturnType<typeof harness>
const report = vi.fn()
const log = vi.fn()
let floorHistory: ReturnType<typeof vi.fn<ItemReader["floorHistory"]>>
let dangerous = new Set<string>()
const checkToken: CheckToken = (t) => ({
  dangerous: dangerous.has(t),
  verdict: dangerous.has(t) ? "honeypot" : "ok",
})
const prices: Prices = { usd: () => RATE, symbol: () => "ETH" }
let clock = NOW

function deps() {
  const items = {
    floorHistory,
    holders: async () => [{ address: addr(0xf1), quantity: 40 }],
  } as unknown as ItemReader
  return {
    sql,
    prices,
    log,
    report,
    linksBase: "https://go.makobot.xyz",
    images: testImages().images,
    dex,
    items,
    checkToken,
    nft: () => state,
    ethHistory: async () => () => RATE,
    now: () => clock,
  }
}

beforeEach(async () => {
  await sql?.end()
  await admin?.end()
  admin = await resetDb(testDatabaseUrl())
  await insertEvents(admin, events())
  await seedPools(admin)
  await admin`insert into indexer.nft_days (contract, day, owners, mints)
    values (${BUNNIES}, ${new Date(at(3) * 1000)}, 560, 12)`
  sql = await connectAsBotRole(admin, testDatabaseUrl())
  state = await loadNftState(sql, "1000000")
  report.mockClear()
  dangerous = new Set()
  clock = NOW
  floorHistory = vi.fn(async () => [
    [at(8), 0.1],
    [at(1), 0.2],
  ])
  h = harness(createBot({ token: "1:test", botInfo: BOT_INFO, ...deps() }))
})
afterAll(async () => {
  await sql.end()
  await admin.end()
})

const edits = () => h.calls.filter((c) => c.method.startsWith("editMessage"))
/** The `n`th edit, once the background job has made it. */
async function edit(n = 1): Promise<Payload> {
  await vi.waitFor(() => expect(edits().length).toBeGreaterThanOrEqual(n), { timeout: 10_000 })
  return edits()[n - 1]!.payload
}
const caption = (p: Payload): string => p.media?.caption ?? p.text ?? p.caption
const buttons = (p: Payload) =>
  (p.reply_markup.inline_keyboard as { text: string; callback_data: string }[][]).flat()
const labels = (p: Payload) => buttons(p).map((b) => b.text)
const data = (p: Payload, label: string) => buttons(p).find((b) => b.text === label)!.callback_data

async function stats(text: string, o: Parameters<typeof h.text>[1] = {}): Promise<Payload> {
  const n = edits().length
  await h.text(`/stats ${text}`.trim(), o)
  return edit(n + 1)
}

describe("/stats for a token", () => {
  it("says it is gathering data, then puts the chart into that message (synthetic)", async () => {
    await h.text("/stats hkt price 30d")
    expect(h.calls[0]).toMatchObject({ method: "sendMessage", payload: { text: GATHERING } })
    const p = await edit()
    expect(p.message_id).toBe(77)
    expect(p.media.type).toBe("photo")
    // The figures equal a query of the events written another way.
    const [own] = await admin<{ eth: number; buys: number; sells: number; traders: number }[]>`
      select sum((payload->>'quoteAmount')::numeric / 1e18)::float8 as eth,
        count(*) filter (where payload->>'side' = 'buy')::int as buys,
        count(*) filter (where payload->>'side' = 'sell')::int as sells,
        count(distinct payload->>'trader')::int as traders
      from indexer.events where entity = ${HKT} and type = 'launchpad.swap'`
    expect(own).toEqual({ eth: 6, buys: 2, sells: 1, traders: 2 })
    expect(caption(p)).toContain("<b>HOOKIT ($HKT)</b>")
    expect(caption(p)).toContain("Earns Hookit Ink Points")
    expect(caption(p)).toContain("MCap: $8.00M")
    expect(caption(p)).toContain("From all-time high: +0%")
    expect(caption(p)).toContain("Volume: $12.0K")
    expect(caption(p)).toContain("Buys / Sells: 2 / 1")
    expect(caption(p)).toContain("Traders: 2")
    expect(labels(p)).toEqual([
      ...["Price", "MCap", "Volume", "Liquidity"],
      ...["Buys/Sells", "Flow", "Traders", "Whales"],
      ...STAT_WINDOWS,
    ])
  })

  it("shows buys and sells with their biggest trade (synthetic)", async () => {
    const p = await stats("hkt trades 30d")
    expect(caption(p)).toContain("Total: $10.0K from 1 wallet")
    expect(caption(p)).toContain("Biggest: $6.0K, Jan 14")
    expect(caption(p)).toContain("Net flow: +$8.0K")
  })

  it("has no wallet charts for a token with no launch (synthetic)", async () => {
    const p = await stats("mim volume 30d")
    expect(labels(p)).toEqual(["Price", "Volume", "Buys/Sells", "Flow", ...STAT_WINDOWS])
    expect(caption(p)).toContain("Total: $24.0K")
    const typed = await stats("mim traders")
    expect(typed.text).toBe("Stats for $MIM don't include traders.")
    const price = await stats("mim price")
    expect(price.media.type).toBe("photo")
  })

  it("warns on a dangerous token and leaves it out of the rankings (synthetic)", async () => {
    dangerous = new Set([OTHER])
    const own = await stats("evil price")
    expect(caption(own)).toContain("flagged as <b>Honeypot</b>")
    const chart = await tokenChart(ctx(), OTHER, "price", "30d")
    expect("chart" in chart && svgOf(chart.chart)).not.toContain("Warning")
    expect("chart" in chart && chart.caption).toContain("flagged as <b>Honeypot</b>")
    const top = await stats("tokens top 30d")
    expect(caption(top)).toContain("These 2:")
    const split = await stats("tokens volume 30d")
    expect(caption(top)).not.toContain("EVIL")
    // The flagged token has the most volume and is still not the named biggest.
    expect(caption(split)).toContain("Biggest: MIM")
  })

  it("escapes a name in the text (synthetic)", async () => {
    const p = await stats("evil price")
    expect(caption(p)).toContain("&lt;b&gt;Evil &amp; Co ($EVIL)")
    expect(caption(p)).not.toContain("<b>Evil")
  })
})

describe("/stats for a collection and the market", () => {
  it("reads a name with spaces and shows the floor (synthetic)", async () => {
    const p = await stats("Ink Bunnies price 30d")
    expect(caption(p)).toContain("<b>Ink Bunnies</b>")
    expect(caption(p)).toContain("Floor: 0.2 ETH ($400)")
    expect(caption(p)).toContain("Volume: 0.6 ETH")
    expect(caption(p)).toContain("Sales: 3")
    expect(caption(p)).toContain("Average sale: 0.2 ETH")
    expect(caption(p)).toContain("Holders: 564 of 3,310")
    expect(labels(p)).toContain("Top sales")
    expect(labels(p)).toContain("Holders")
    expect(labels(p)).not.toContain("Owners")
  })

  it("says holders, also when asked for owners (synthetic)", async () => {
    for (const word of ["holders", "owners"]) {
      const p = await stats(`ink bunnies ${word}`)
      expect(caption(p)).toContain("Holders: 564 of 3,310")
      expect(caption(p)).not.toContain("Owners")
      // Buttons already sent carry the metric's place in the list, which does not change.
      expect(data(p, "Holders")).toContain(":13:")
    }
    expect((await stats("mim owners")).text).toBe("Stats for $MIM don't include holders.")
  })

  it("heads the holders chart with the holder count alone (synthetic)", async () => {
    const built = await nftChart(ctx(), BUNNIES, "owners", "30d")
    if (!("chart" in built)) throw new Error(built.text)
    expect(built.chart.head.big).toBe("564 holders")
  })

  it("lists the sale spread (synthetic)", async () => {
    const p = await stats("ink bunnies spread")
    expect(caption(p)).toContain("Buyers / Sellers: 2 / 1")
    expect(caption(p)).toContain("Median: 0.2 ETH")
    expect(caption(p)).toContain("Highest: 0.3 ETH, #2")
  })

  it("says what it could not load when OpenSea fails (synthetic)", async () => {
    floorHistory.mockResolvedValue("unavailable")
    const p = await stats("ink bunnies floor")
    expect(p.text).toBe(failed("floor history"))
    expect(report).not.toHaveBeenCalled()
  })

  it("answers the overview with both totals (synthetic)", async () => {
    const p = await stats("")
    expect(caption(p)).toContain("<b>Ink stats, 30d</b>")
    expect(caption(p)).toContain("Volume: $1.2K")
    expect(labels(p)).toEqual(["Tokens", "NFTs", ...STAT_WINDOWS])
  })

  it("builds every chart of every target and window, or says why not (synthetic)", async () => {
    const ctx = { deps: deps(), history: deps().ethHistory, run: runner(sql), now: NOW }
    const targets: Target[] = [
      { kind: "overview" },
      { kind: "tokens" },
      { kind: "nfts" },
      { kind: "platform", key: "hookit" },
      { kind: "platform", key: "inkypump" },
      { kind: "token", address: HKT },
      { kind: "token", address: MIM },
      { kind: "token", address: addr(0xdead) },
      { kind: "nft", address: BUNNIES },
      { kind: "nft", address: addr(0xdd) },
    ]
    for (const target of targets) {
      for (const window of STAT_WINDOWS) {
        const metrics = target.kind === "overview" ? (["volume"] as const) : METRICS[target.kind]
        for (const metric of metrics) {
          const where = `${JSON.stringify(target)} ${metric} ${window}`
          const answer = await buildAnswer(ctx, target, metric, window).catch((e) => {
            // A collection OpenSea knows no slug for, and a token nothing prices, fail as a source does.
            if (e.constructor.name === "SourceError") return { text: e.message }
            throw new Error(`${where}: ${e.message}`)
          })
          if ("png" in answer) {
            expect(answer.caption.length, where).toBeLessThan(1500)
            expect(answer.caption, where).not.toMatch(/NaN|Infinity|undefined/)
          }
        }
      }
    }
  }, 120_000)
})

describe("names and words", () => {
  it("asks which is meant when a name is a launchpad and a token (synthetic)", async () => {
    const p = await stats("hookit")
    expect(p.text).toBe("Which hookit?")
    expect(labels(p)).toEqual(["Hookit · platform", expect.stringContaining("$HKT · 0x0000…00a1")])
  })

  it("says so for an unknown name, chart or time (synthetic)", async () => {
    expect((await stats("nobody")).text).toBe("Nothing on Ink is called nobody.")
    expect((await stats("hkt candles")).text).toContain("There is no candles chart. Try: price,")
    h.clear()
    await h.text("/stats hkt price 45d")
    expect(h.calls.map((c) => c.payload.text)).toEqual([BAD_TIME])
  })
})

describe("buttons", () => {
  const group = { id: -100, type: "supergroup" as const, title: "G" }

  it("answers only the person who asked, in a group (synthetic)", async () => {
    const p = await stats("hkt price", { chat: group, from: 100 })
    h.clear()
    await h.tap(data(p, "7d"), { chat: group, from: 101, photo: true })
    expect(h.calls).toEqual([
      expect.objectContaining({
        method: "answerCallbackQuery",
        payload: expect.objectContaining({ text: NOT_YOURS, show_alert: true }),
      }),
    ])
    await h.tap(data(p, "7d"), { chat: group, from: 100, photo: true })
    const next = await edit()
    expect(next.message_id).toBe(50)
    expect(decodeButton(data(next, "30d"))).toMatchObject({ asker: 100, window: "30d" })
  })

  it("keeps a chart for 5 minutes (synthetic)", async () => {
    const reads = () => floorHistory.mock.calls.length
    await stats("ink bunnies")
    await stats("ink bunnies")
    expect(reads()).toBe(1)
    clock += 301
    await stats("ink bunnies")
    expect(reads()).toBe(2)
  })

  it("builds a chart once for two requests at once, and two charts at a time (synthetic)", async () => {
    const release: (() => void)[] = []
    floorHistory.mockImplementation(
      () => new Promise((done) => release.push(() => done([[at(1), 0.2]]))),
    )
    // Each command gets its own message; one chart per message survives.
    let id = 200
    h.on("sendMessage", (m) => ({
      message_id: ++id,
      date: 0,
      chat: { id: m.chat_id, type: "private" },
      text: m.text,
    }))
    for (const window of ["30d", "30d", "7d", "24h"])
      await h.text(`/stats ink bunnies floor ${window}`)
    await vi.waitFor(() => expect(release).toHaveLength(2))
    // The third chart waits for a place; the second request for the first one starts no build.
    await new Promise((r) => setTimeout(r, 200))
    expect(floorHistory).toHaveBeenCalledTimes(2)
    for (const f of release.splice(0)) f()
    await vi.waitFor(() => expect(release).toHaveLength(1))
    release[0]!()
    await edit(4)
    expect(floorHistory).toHaveBeenCalledTimes(3)
  })
})

describe("the statement timeout", () => {
  it("ends a query that runs too long (synthetic)", async () => {
    await expect(runner(sql, 50)((tx) => tx`select pg_sleep(1)`)).rejects.toThrow(/timeout/)
  })
})

/** A pool of `token` against `quote`, with one hour of buys a day ago. */
async function poolFor(n: number, token: string, quote: string, raw: bigint) {
  const id = `0x${n.toString(16).padStart(64, "0")}`
  const [c0, c1] = quote < token ? [quote, token] : [token, quote]
  await admin`insert into indexer.v4_pools values ('m', ${id}, ${c0}, ${c1}, ${ZERO}, 1)`
  const ts = new Date((at(1) - (at(1) % 3600)) * 1000)
  const sqrt = String(2n ** 96n)
  // A buy pays the quote, whichever side of the pool it is.
  const first = quote === c0
  await admin`insert into indexer.v4_pool_hours values ('m', ${id}, ${ts}, ${sqrt}, ${sqrt}, ${sqrt}, ${sqrt},
    ${first ? 1 : 0}, ${first ? String(raw) : "0"}, 0, ${first ? 0 : 1}, ${first ? "0" : String(raw)}, 0)`
}

const ctx = (
  over: Partial<ReturnType<typeof deps>> = {},
  history: History = deps().ethHistory,
) => ({
  deps: { ...deps(), ...over },
  history,
  run: runner(sql),
  now: NOW,
})
const captionOf = async (
  c: ReturnType<typeof ctx>,
  target: Target,
  metric: Parameters<typeof buildAnswer>[2],
) => {
  const a = await buildAnswer(c, target, metric, "30d")
  return "caption" in a ? a.caption : a.text
}

describe("ranked tokens", () => {
  it("shows no token that was not checked (synthetic)", async () => {
    // 24 flagged tokens ahead of every other by volume.
    const flagged = Array.from({ length: 24 }, (_, i) => addr(0x1000 + i))
    for (const [i, t] of flagged.entries()) await poolFor(100 + i, t, ZERO, 1000n * ETH)
    dangerous = new Set(flagged)
    const text = await captionOf(ctx(), { kind: "tokens" }, "top")
    expect(text).not.toContain("These")
    expect(text).toContain("Tokens traded: 27")
  })
})

const rankedRows = async (
  metric: "top" | "gainers" | "losers",
  window: "24h" | "30d" = "30d",
  c: ReturnType<typeof ctx> = ctx(),
) => {
  const { chart } = await tokensChart(c, metric, window)
  if (chart.type !== "rank") throw new Error(chart.type)
  return chart.rows
}

describe("stablecoins and stocks", () => {
  const USDE = "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34"
  const USDC_E = "0xf1815bd50389c46847f0bda824ec8da914045d14"
  const USDT0 = "0x0200c29006150606b650577bbe7b6248f58470c1"
  const WGMEX = "0x459d3ae62b86cc6125e06260dddfd3afed24a877"
  const everything = () =>
    Promise.all(
      (["volume", "top", "trending"] as const).map((m) => captionOf(ctx(), { kind: "tokens" }, m)),
    )

  it("counts nothing for a pool of two stablecoins (synthetic)", async () => {
    const before = await everything()
    await poolFor(300, USDE, USDT0, 1_000_000n * 10n ** 6n)
    expect(await everything()).toEqual(before)
  })

  it("counts a token paired with USDe or USDC.e in dollars (synthetic)", async () => {
    await poolFor(301, addr(0x3001), USDE, 500_000n * ETH)
    await poolFor(302, addr(0x3002), USDC_E, 400_000n * 10n ** 6n)
    const rows = await rankedRows("top")
    expect(rows.slice(0, 2).map((r) => r.text)).toEqual(["$500K", "$400K"])
  })

  it("does not count a wrapped stock as a token (synthetic)", async () => {
    const before = await everything()
    await poolFor(303, WGMEX, ZERO, 1000n * ETH)
    expect(await everything()).toEqual(before)
  })
})

describe("quote currencies that are tokens", () => {
  const SENTRY = "0x33fff28d963ecd1af7bfcffd271b688a137d46b8"
  const HKT_QUOTE = "0xcf010ba185fd6ee6027b141e2c32614d673f8258"
  const HIGH = `0xf${"0".repeat(39)}`
  it.each([
    ["SENTRY and ETH as SENTRY", SENTRY, ZERO],
    ["SENTRY and a token below its address as that token", addr(0x3301), SENTRY],
    ["SENTRY and a token above its address as that token", HIGH, SENTRY],
    ["HKT and SENTRY as SENTRY", SENTRY, HKT_QUOTE],
    ["HKT and a token as that token", addr(0x3303), HKT_QUOTE],
  ])("counts a pool of %s (synthetic)", async (_, token, quote) => {
    await poolFor(900, token, quote, ETH)
    const rows = await poolFlows(runner(sql), { from: at(3), to: NOW, step: 3 * DAY, count: 1 })
    const counted = rows.filter((r) => r.token === token || r.token === quote)
    expect(counted.map((r) => [r.token, r.quote])).toContainEqual([token, quote])
    expect(counted.map((r) => r.token)).not.toContain(quote)
  })
})

describe("gainers and losers", () => {
  /** A pool of `token` against ETH that trades 5 ETH in each of the `count` hours from `first` hours ago. */
  async function traded(
    token: string,
    count: number,
    o: { first?: number; up?: number; eth?: bigint } = {},
  ) {
    const { first = 1, up = 2, eth = 5n } = o
    const id = `0x${(++pools).toString(16).padStart(64, "f")}`
    await admin`insert into indexer.v4_pools values ('m', ${id}, ${ZERO}, ${token}, ${ZERO}, 1)`
    // The price is in tokens per ETH, so the token gains as it falls. It moves once, in the newest hour.
    const price = (factor: number) =>
      String(BigInt(Math.round(Math.sqrt(1 / factor) * 2 ** 48)) * 2n ** 48n)
    const newest = NOW - (NOW % 3600) - (first - 1) * 3600
    for (let i = 0; i < count; i++) {
      const close = price(i === 0 ? up : 1)
      await admin`insert into indexer.v4_pool_hours values ('m', ${id},
        ${new Date((newest - i * 3600) * 1000)}, ${price(1)}, ${price(1)}, ${price(1)}, ${close},
        1, ${String(eth * ETH)}, 0, 0, 0, 0)`
    }
  }
  let pools = 0
  const token = (n: number) => addr(0x2000 + n)
  /** DexScreener that names every token in `tokens`, and takes 30 addresses at a time. */
  const names = (...tokens: string[]) =>
    ctx({
      dex: {
        ...dex,
        tokens: async (all) => {
          if (all.length > 30) throw new Error("more than 30 addresses")
          return all.flatMap((a) =>
            tokens.includes(a)
              ? [{ ...mim, address: a as `0x${string}`, ticker: `T${a.slice(-4)}` }]
              : [],
          )
        },
      },
    })
  const shown = async (c: ReturnType<typeof ctx>, window: "24h" | "30d" = "30d") =>
    (await rankedRows("gainers", window, c)).map((r) => r.label)

  it("ranks a token that traded in 24 hours of the period, and not in 23 (synthetic)", async () => {
    await traded(token(1), 23, { up: 3 })
    await traded(token(2), 24)
    expect(await shown(names(token(1), token(2)))).toEqual(["T2002"])
  })

  it("asks for 6 hours over 24h (synthetic)", async () => {
    await traded(token(1), 5, { up: 3 })
    await traded(token(2), 6)
    const c = names(token(1), token(2))
    expect(await shown(c, "24h")).toEqual(["T2002"])
    expect((await tokensChart(c, "gainers", "24h")).caption).toContain(
      "Tokens with at least $10.0K volume that traded in 6 or more hours of the period.",
    )
  })

  it("takes the change from the biggest pool that traded in 24 hours (synthetic)", async () => {
    // The pool with the most volume traded for 11 hours; the other one all month.
    await traded(token(1), 11, { up: 3, eth: 50n })
    await traded(token(1), 30, { up: 2 })
    expect(await changes(names(token(1)))).toEqual(["T2001 +100%"])
  })

  it("leaves out a token with no pool that traded in 24 hours (synthetic)", async () => {
    await traded(token(1), 12, { up: 3 })
    await traded(token(1), 12, { up: 3, first: 13 })
    await traded(token(2), 24)
    expect(await shown(names(token(1), token(2)))).toEqual(["T2002"])
  })

  it("leaves out a token without a name and ranks the next one (synthetic)", async () => {
    for (let n = 1; n <= 31; n++) await traded(token(n), 24, { up: 3 })
    await traded(token(32), 24)
    expect(await shown(names(token(32)))).toEqual(["T2020"])
  })
  /** A pool of `token` against `quote` whose price, in quote per token, is given for each hour traded. */
  async function priced(token: string, quote: string, prices: [hoursAgo: number, price: number][]) {
    const id = `0x${(++pools).toString(16).padStart(64, "f")}`
    const [c0, c1] = quote < token ? [quote, token] : [token, quote]
    await admin`insert into indexer.v4_pools values ('m', ${id}, ${c0}, ${c1}, ${ZERO}, 1)`
    const first = quote === c0
    const amount = String(1000n * ETH)
    for (const [ago, price] of prices) {
      const sqrt = String(
        BigInt(Math.round(Math.sqrt(first ? 1 / price : price) * 2 ** 48)) * 2n ** 48n,
      )
      await admin`insert into indexer.v4_pool_hours values ('m', ${id},
        ${new Date((NOW - (NOW % 3600) - ago * 3600) * 1000)}, ${sqrt}, ${sqrt}, ${sqrt}, ${sqrt},
        ${first ? 1 : 0}, ${first ? amount : "0"}, 0, ${first ? 0 : 1}, ${first ? "0" : amount}, 0)`
    }
  }
  /** 24 traded hours: `before` in all but the newest, which is `after`. */
  const day = (before: number, after: number): [number, number][] =>
    Array.from({ length: 24 }, (_, i) => [i, i === 0 ? after : before])
  const changes = async (c: ReturnType<typeof ctx>) =>
    (await rankedRows("gainers", "30d", c)).map((r) => `${r.label} ${r.text}`)

  /** HKT, a token that other pools are priced in. */
  const QUOTE_HKT = "0xcf010ba185fd6ee6027b141e2c32614d673f8258"

  it("measures a change in dollars at the hours of the first and last trade (synthetic)", async () => {
    await admin`delete from indexer.v4_pool_hours`
    // HKT was far cheaper before the token's first trade, then triples while the token halves against it.
    await priced(QUOTE_HKT, ZERO, [[500, 0.0001], ...day(0.01, 0.03)])
    await priced(token(1), QUOTE_HKT, day(1, 0.5))
    expect(await changes(names(token(1)))).toContain("T2001 +50%")
  })

  it("counts the change of ETH/USD in an ETH pool (synthetic)", async () => {
    await priced(token(1), ZERO, day(1, 0.8))
    const history: History = async () => (ts) => (ts < NOW - 12 * 3600 ? 1000 : 2000)
    const c = { ...names(token(1)), history }
    expect(await changes(c)).toEqual(["T2001 +60%"])
    // Without ETH/USD history the change is in ETH.
    const inEth = { ...c, history: async () => null }
    expect((await rankedRows("losers", "30d", inEth)).map((r) => r.text)).toEqual(["-20%"])
  })

  it("ranks no token by a quote without a rate, and says so (synthetic)", async () => {
    await admin`delete from indexer.v4_pool_hours`
    await priced(token(1), QUOTE_HKT, day(1, 2))
    const c = names(token(1))
    expect(await changes(c)).toEqual([])
    expect((await tokensChart(c, "gainers", "30d")).caption).toContain("without a price")
  })
})

describe("a currency with no price", () => {
  const NVDA = "0xa8ddb5cd96b5222afe198316e9a57caa642850d5"
  const USDC = "0x2d270e6886d130d724215a266106e6832161eaed"
  const STOCK = addr(0x7001)
  const trade = (quoteAsset: `0x${string}`, quoteAmount: string) => {
    const ts = at(1)
    return swap({
      token: STOCK,
      launchpad: "hookit",
      blockTimestamp: ts,
      blockNumber: block(ts),
      quoteAsset,
      quoteAmount,
    })
  }
  const stock = (quoteAsset: `0x${string}`, quoteAmount: string) =>
    insertEvents(admin, [
      launch({
        token: STOCK,
        launchpad: "hookit",
        name: "Stock",
        ticker: "STK",
        startsInPool: true,
        quoteAsset,
        blockTimestamp: at(2),
        blockNumber: block(at(2)),
      }),
      trade(quoteAsset, quoteAmount),
    ])
  const token: Target = { kind: "token", address: STOCK }

  it("shows one token's amounts in that currency (synthetic)", async () => {
    await stock(NVDA, String(5n * ETH))
    expect(await captionOf(ctx(), token, "volume")).toContain("Total: 5.00 wNVDAx")
    expect(await captionOf(ctx(), token, "trades")).toContain("Biggest: 5.00 wNVDAx")
    expect(await captionOf(ctx(), token, "price")).toContain("Volume: 5.00 wNVDAx")
    expect(await captionOf(ctx(), token, "volume")).not.toContain("left out")
  })

  it("leaves it out of a total and says so (synthetic)", async () => {
    expect(await captionOf(ctx(), { kind: "tokens" }, "volume")).not.toContain("left out")
    await stock(NVDA, String(5n * ETH))
    const text = await captionOf(ctx(), { kind: "platform", key: "hookit" }, "volume")
    expect(text).toContain("Volume: $30.0K")
    expect(text).toContain("Amounts in currencies without a price are left out.")
    await poolFor(200, addr(0x7002), NVDA, 5n * ETH)
    expect(await captionOf(ctx(), { kind: "tokens" }, "volume")).toContain("left out")
    expect(await captionOf(ctx(), { kind: "overview" }, "volume")).toContain("left out")
    expect(await captionOf(ctx(), { kind: "tokens" }, "top")).not.toContain("$0")
  })

  it("shows a stablecoin pair in the stablecoin when there is no ETH price (synthetic)", async () => {
    await stock(USDC, "7000000")
    const down = ctx({}, async () => null)
    expect(await captionOf(down, token, "volume")).toContain("Total: 7.00 USDC")
    const total = await captionOf(down, { kind: "platform", key: "hookit" }, "volume")
    expect(total).toContain("Volume: 15.0 ETH")
    expect(total).toContain("left out")
  })
})

describe("database use", () => {
  it("runs at most three queries at once, across charts (synthetic)", async () => {
    const release: (() => void)[] = []
    const hold = () => new Promise<void>((done) => release.push(done))
    // Two runners stand for two charts.
    const runs = [runner(sql), runner(sql), runner(sql), runner(sql)].map((run) => run(hold))
    await vi.waitFor(() => expect(release).toHaveLength(3))
    await new Promise((r) => setTimeout(r, 200))
    expect(release).toHaveLength(3)
    release[0]!()
    await vi.waitFor(() => expect(release).toHaveLength(4))
    for (const done of release) done()
    await Promise.all(runs)
  })
})

describe("days", () => {
  const TOKEN = addr(0x7100)
  const MIDNIGHT = NOW - (NOW % DAY)
  const launchAt = (ts: number, token: `0x${string}` = TOKEN) =>
    launch({
      token,
      launchpad: "hookit",
      name: "Days",
      ticker: "DAYS",
      startsInPool: true,
      blockTimestamp: ts,
      blockNumber: block(ts),
    })
  const buyAt = (ts: number, eth: number, token: `0x${string}` = TOKEN) =>
    swap({
      token,
      launchpad: "hookit",
      blockTimestamp: ts,
      blockNumber: block(ts),
      quoteAmount: String(BigInt(eth) * ETH),
    })
  async function volumeOf(window: "24h" | "7d" | "30d" | "90d", token: `0x${string}` = TOKEN) {
    const built = await tokenChart(ctx(), token, "volume", window)
    if (!("chart" in built) || built.chart.type !== "bars") throw new Error("no bars")
    const { head, series, axis } = built.chart
    return { what: head.what, bars: series[0]!.values, axis, caption: built.caption }
  }

  it.each([
    [3, 1, "+$4.0K", "cool"],
    [1, 3, "-$4.0K", "down"],
  ])(
    "shows the net alone above the flow bars: %i ETH in, %i out (synthetic)",
    async (buy, sell, total, color) => {
      const sold = { ...buyAt(at(1), sell), side: "sell" as const }
      await insertEvents(admin, [launchAt(at(40)), buyAt(at(2), buy), sold])
      const built = await tokenChart(ctx(), TOKEN, "flow", "7d")
      if (!("chart" in built) || built.chart.type !== "mirror") throw new Error("no flow")
      expect(built.chart.sides).toEqual([{ total, label: "Net", color }])
      expect(built.caption).toContain("Money in: ")
    },
  )

  it("puts trades either side of UTC midnight in their own days (synthetic)", async () => {
    await insertEvents(admin, [
      launchAt(at(40)),
      buyAt(at(20), 1),
      buyAt(MIDNIGHT - 1, 2),
      buyAt(MIDNIGHT + 1, 3),
    ])
    const { bars, axis } = await volumeOf("7d")
    expect(bars).toEqual([0, 0, 0, 0, 0, 2 * RATE, 3 * RATE])
    expect(axis).toMatchObject({ from: MIDNIGHT - 6 * DAY, to: MIDNIGHT + DAY })
  })

  it("starts a new token on the day of its first trade (synthetic)", async () => {
    await insertEvents(admin, [launchAt(at(5)), buyAt(at(3), 2), buyAt(at(0) - 60, 4)])
    const day = MIDNIGHT - 3 * DAY
    for (const window of ["7d", "30d", "90d"] as const) {
      const { what, bars, axis, caption } = await volumeOf(window)
      expect(what).toBe(`Volume, since ${utcDate(day)}`)
      expect(bars).toEqual([2 * RATE, 0, 0, 4 * RATE])
      expect(axis.from).toBe(day)
      // The average counts only the days shown.
      expect(caption).toContain("Daily average: $3.0K")
    }
    expect((await volumeOf("24h")).what).toBe("Volume, 24h")
    const price = await tokenChart(ctx(), TOKEN, "price", "30d")
    if (!("chart" in price) || price.chart.type !== "line") throw new Error("no line")
    expect(price.chart.head.what).toBe(`Price, since ${utcDate(day)}`)
    expect(price.chart.axis.from).toBe(day)
    expect(price.chart.points).toHaveLength(2)
  })

  it("draws one day for a token launched today (synthetic)", async () => {
    await insertEvents(admin, [launchAt(NOW - 3600), buyAt(NOW - 1800, 1)])
    const { what, bars } = await volumeOf("30d")
    expect(what).toBe(`Volume, since ${utcDate(NOW)}`)
    expect(bars).toEqual([RATE])
  })

  it("keeps the whole period for an older token that was quiet (synthetic)", async () => {
    await insertEvents(admin, [launchAt(at(100)), buyAt(at(95), 1), buyAt(at(2), 1)])
    for (const [window, days] of [
      ["7d", 7],
      ["30d", 30],
      ["90d", 90],
    ] as const) {
      const { what, bars } = await volumeOf(window)
      expect(what).toBe(`Volume, ${window}`)
      expect(bars).toHaveLength(days)
    }
  })

  it("reads an unlaunched token's first day from its pools (synthetic)", async () => {
    // MIM's pool was created and first traded 8 days ago.
    await admin`update indexer.v4_pools set block = ${block(at(8))} where currency1 = ${MIM}`
    expect((await volumeOf("30d", MIM)).bars).toHaveLength(9)
    expect((await volumeOf("7d", MIM)).what).toBe("Volume, 7d")
  })

  const FRESH = addr(0xc5)
  /** An ETH pool of FRESH, with one hour of buys if it traded. */
  async function freshPool(n: number, createdAt: number, tradedAt?: number) {
    const id = `0x${n.toString(16).padStart(64, "0")}`
    await admin`insert into indexer.v4_pools values ('m', ${id}, ${ZERO}, ${FRESH}, ${ZERO}, ${block(createdAt)})`
    if (tradedAt === undefined) return
    const hour = new Date((tradedAt - (tradedAt % 3600)) * 1000)
    const sqrt = String(2n ** 96n)
    await admin`insert into indexer.v4_pool_hours values ('m', ${id}, ${hour}, ${sqrt}, ${sqrt}, ${sqrt}, ${sqrt},
      1, ${String(ETH)}, 0, 0, 0, 0)`
  }

  it("starts an unlaunched token with a new pool at its first stored hour (synthetic)", async () => {
    await freshPool(0x51, at(5), at(3))
    expect((await volumeOf("30d", FRESH)).what).toBe(`Volume, since ${utcDate(at(3))}`)
  })

  it("keeps the whole period when the pool is older than it, however late the first stored hour (synthetic)", async () => {
    await freshPool(0x52, at(100), at(3))
    for (const window of ["7d", "30d", "90d"] as const)
      expect((await volumeOf(window, FRESH)).what).toBe(`Volume, ${window}`)
  })

  it("dates an unlaunched token by its earliest pool (synthetic)", async () => {
    await freshPool(0x53, at(100))
    await freshPool(0x54, at(5), at(3))
    expect((await volumeOf("30d", FRESH)).what).toBe("Volume, 30d")
  })
})

describe("a collection's days", () => {
  const YOUNG = addr(0xc1)
  const saleOf = (ts: number, eth = 1) =>
    nftSale({
      contract: YOUNG,
      blockTimestamp: ts,
      blockNumber: block(ts),
      priceWei: String(BigInt(eth) * ETH),
      tokenId: String(ts),
    })
  const young = async (...sales: ReturnType<typeof saleOf>[]) => youngOf("drop", ...sales)
  const youngOf = async (
    kind: "drop" | "legacy" | "pending_kind",
    ...sales: ReturnType<typeof saleOf>[]
  ) => {
    // The indexer publishes an undecided kind as a drop that is never judged on mint farms.
    const undecided = kind === "pending_kind"
    await insertEvents(admin, [
      nftCollection({
        kind: undecided ? "drop" : kind,
        ...(undecided && {
          gates: {
            page: "pending",
            structure: "pending",
            traits: "pending",
            farm: "n/a",
            farmShareBps: null,
          },
        }),
        contract: YOUNG,
        slug: "young",
        name: "Young",
        blockTimestamp: at(200),
        blockNumber: block(at(200)),
      }),
      ...sales,
    ])
    state = await loadNftState(sql, "1000000")
  }
  async function chartOf(
    metric: "floor" | "volume" | "sales" | "spread" | "buyers" | "top" | "mints",
    window: "24h" | "7d" | "30d" | "90d",
  ) {
    const built = await nftChart(ctx(), YOUNG, metric, window)
    if (!("chart" in built)) throw new Error(built.text)
    return built.chart
  }

  it("starts a new collection on the day of its first sale (synthetic)", async () => {
    await young(saleOf(at(3)), saleOf(at(0) - 60))
    const day = at(3) - (at(3) % DAY)
    for (const metric of ["floor", "volume", "sales", "spread", "buyers", "top"] as const) {
      const chart = await chartOf(metric, "30d")
      expect(chart.head.what, metric).toContain(`, since ${utcDate(day)}`)
      if (chart.type !== "rank") expect(chart.axis.from, metric).toBe(day)
    }
    const volume = await chartOf("volume", "90d")
    expect(volume.type === "bars" && volume.series[0]!.values).toEqual([1, 0, 0, 1])
    expect((await chartOf("volume", "24h")).head.what).toBe("Sales volume, 24h")
  })

  it("draws one day for a collection first sold today (synthetic)", async () => {
    await young(saleOf(NOW - 60))
    const chart = await chartOf("sales", "7d")
    expect(chart.head.what).toBe(`Sales, since ${utcDate(NOW)}`)
    expect(chart.type === "bars" && chart.series[0]!.values).toEqual([1])
  })

  it("keeps the whole period for an older collection that was quiet (synthetic)", async () => {
    await young(saleOf(at(95)), saleOf(at(2)))
    for (const window of ["7d", "30d", "90d"] as const)
      expect((await chartOf("volume", window)).head.what).toBe(`Sales volume, ${window}`)
  })

  it("keeps the whole period for a collection older than the stored history (synthetic)", async () => {
    // Its stored sales start inside the period, but it minted before anything was stored.
    await youngOf("legacy", saleOf(at(3)))
    await admin`insert into indexer.nft_days (contract, day, owners, mints) values
      (${YOUNG}, ${new Date(at(3) * 1000)}, 5, 12)`
    expect((await chartOf("volume", "30d")).head.what).toBe("Sales volume, 30d")
    expect((await chartOf("mints", "30d")).head.what).toBe("Mints per day, 30d")
  })

  it("keeps the whole period for a collection whose kind is undecided (synthetic)", async () => {
    await youngOf("pending_kind", saleOf(at(3)))
    expect((await chartOf("volume", "30d")).head.what).toBe("Sales volume, 30d")
    expect((await chartOf("mints", "30d")).head.what).toBe("Mints per day, 30d")
  })

  it("keeps the whole period on Mints when an earlier day has no mint count (synthetic)", async () => {
    await young(saleOf(at(2)))
    await admin`insert into indexer.nft_days (contract, day, owners, mints) values
      (${YOUNG}, ${new Date(at(4) * 1000)}, 5, null), (${YOUNG}, ${new Date(at(3) * 1000)}, 5, 12)`
    expect((await chartOf("mints", "30d")).head.what).toBe("Mints per day, 30d")
  })

  it("starts Mints at the first mint (synthetic)", async () => {
    await young(saleOf(at(2)))
    await admin`insert into indexer.nft_days (contract, day, owners, mints) values
      (${YOUNG}, ${new Date(at(3) * 1000)}, 5, 12), (${YOUNG}, ${new Date(at(2) * 1000)}, 5, 0)`
    const chart = await chartOf("mints", "30d")
    expect(chart.head.what).toBe(`Mints per day, since ${utcDate(at(3))}`)
    expect(chart.type === "bars" && chart.series[0]!.values).toEqual([12, 0, 0, 0])
  })

  it("keeps the whole period on rankings and platforms (synthetic)", async () => {
    const overview = await captionOf(ctx(), { kind: "nfts" }, "volume")
    expect(overview).toContain("NFT volume on Ink, 30d")
    const platform = await captionOf(ctx(), { kind: "platform", key: "hookit" }, "volume")
    expect(platform).toContain("Hookit, 30d")
  })
})

describe("unique traders", () => {
  const from = NOW - 2 * DAY
  const r = { from, to: NOW, step: DAY, count: 2 }
  const fill = (ts: number, trader: number, side: "buy" | "sell", blockNumber = block(ts)) =>
    swap({ token: HKT, blockTimestamp: ts, blockNumber, trader: addr(trader), side })
  const seed = async () => {
    const own = await resetDb(testDatabaseUrl())
    await insertEvents(own, [
      // On the lowest block read: an hour of margin under the block of the start time.
      fill(from, 1, "buy", String(from - BLOCK_EPOCH - 3600)),
      fill(from + 60, 1, "buy"),
      fill(from + 120, 2, "sell"),
      fill(from + DAY, 1, "sell"),
      fill(from + DAY + 60, 3, "buy"),
      // Before the range, and on its end, which is outside it.
      fill(from - 1, 4, "buy"),
      fill(NOW, 5, "buy"),
    ])
    let queries = 0
    const run = runner(own)
    const counted: Run = (fn) => {
      queries++
      return run(fn)
    }
    return { own, run: counted, queries: () => queries }
  }

  it("counts each wallet once per bucket, over the range and by side", async () => {
    const { own, run } = await seed()
    try {
      const got = await traders(run, r, { token: HKT })
      expect([...got.buckets].sort((a, b) => a.b - b.b)).toEqual([
        { b: 0, n: 2 },
        { b: 1, n: 2 },
      ])
      expect(got).toMatchObject({ all: 3, buyers: 2, sellers: 2 })
    } finally {
      await own.end()
    }
  })

  it("reads only the totals for a caller that needs no buckets", async () => {
    const { own, run, queries } = await seed()
    try {
      expect(await traderTotals(run, r, { token: HKT })).toEqual({ all: 3, buyers: 2, sellers: 2 })
      expect(queries()).toBe(1)
    } finally {
      await own.end()
    }
  })
})
