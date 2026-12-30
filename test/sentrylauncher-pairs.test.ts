import { readFileSync } from "node:fs"
import type { Address, LaunchEvent, SwapEvent } from "@ink-indexer/events"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import type { Card } from "../src/cards/card"
import { quoteText } from "../src/cards/money"
import type { Sql } from "../src/db"
import { pollOnce } from "../src/delivery/poller"
import { feedAccepts } from "../src/delivery/recipients"
import { eventsAfter } from "../src/history"
import { createNftState } from "../src/nft/state"
import { createPrices, NATIVE } from "../src/prices"
import { QUOTE_ASSETS } from "../src/quotes"
import { rulesFor } from "../src/rules/index"
import { basicPreset } from "../src/settings"
import { addUser, listDeliveries } from "./helpers/bot"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, swap } from "./helpers/events"
import {
  BLOOB,
  BLOOB_SWAP,
  MCQ,
  PAIR_LAUNCHES,
  ROTH,
  ROTH_LOW_SWAP,
  ROTH_SWAP,
  sentryLaunch,
} from "./helpers/sentrylauncher"

const recorded = (f: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/prices/${f}`, import.meta.url), "utf8"))
const prices = createPrices({
  fetch: (async (url: string | URL) =>
    new Response(
      JSON.stringify(
        recorded(
          String(url).includes("kraken") ? "kraken-ethusd.json" : "inkypump-quote-assets.json",
        ),
      ),
    )) as typeof fetch,
  log: () => {},
})

/**
 * The nine pairs the V4 factory allows, and native ETH, which V5 allows. The amount is above the $1,000 a pool trade
 * needs for BIG BUY.
 */
const PAIRS: [name: string, quote: Address, amount: bigint, bought: string][] = [
  ["ETH", NATIVE, 1n, "1.00 ETH ($2.5K)"],
  ["WETH", "0x4200000000000000000000000000000000000006", 1n, "1.00 WETH ($2.5K)"],
  ["wNVDAx", "0xa8ddb5cd96b5222afe198316e9a57caa642850d5", 10n, "10.00 NVDAx ($2.3K)"],
  ["wSPCXx", "0x8e2eed8b8b5e13ea7bf38e50d7821d2c57309072", 10n, "10.00 SPCXx ($1.6K)"],
  ["wSPYx", "0xe7e553cd128f0011777323a0b44a7b96ea1cb540", 10n, "10.00 SPYx ($7.8K)"],
  ["wTSLAx", "0xc3fdbe3a68ee5de461d30415a8165cf9aefe1171", 10n, "10.00 TSLAx ($3.8K)"],
  ["wMSTRx", "0x30987adf0b11dc698438a99ba04ec3a1ab2c7eab", 10n, "10.00 MSTRx ($1.5K)"],
  ["wAAPLx", "0x943bf64d566c32a2bcd41ac92fb63c111cc9de8f", 10n, "10.00 AAPLx ($3.4K)"],
  ["wNFLXx", "0x7d87fd6a379714194a797c0bbb8b40c30d250856", 10n, "10.00 NFLXx ($7.1K)"],
  ["wPLTRx", "0x4a2df09536f62341c9f946427d16414c04e21342", 10n, "10.00 PLTRx ($2.1K)"],
]
const LAUNCHES: LaunchEvent[] = [BLOOB, ROTH, MCQ, ...PAIR_LAUNCHES]
const units = (n: bigint) => String(n * 10n ** 18n)

let sql: Sql
beforeAll(() => prices.refresh())
beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
})
afterAll(() => sql.end())

const ctx = () => ({
  sql,
  prices,
  log: () => {},
  nft: createNftState(),
  now: () => BLOOB.blockTimestamp,
})
const feed = basicPreset("private")
feed.alerts.big = { on: true, image: true, pctBps: 250 }
/** The rules' cards for the last of `events`, less the BIG trades only a watched token takes. */
async function cards(events: Parameters<typeof insertEvents>[1]): Promise<Card[]> {
  await sql`delete from indexer.events`
  await insertEvents(sql, events)
  const all = await eventsAfter(sql, "0")
  const out = await rulesFor(all.at(-1)!, ctx())
  return out.filter((c) => c.alert !== "big" || feedAccepts(feed, c)).map((c) => c.card as Card)
}
const row = (c: Card | undefined, label: string) => c?.rows.find(([k]) => k === label)?.[1]
/** A buy in a recorded launch's pool, a minute after it (synthetic). */
const buyIn = (l: LaunchEvent, o: Partial<SwapEvent> = {}): SwapEvent =>
  swap({
    launchpad: l.launchpad,
    token: l.token,
    launchId: l.launchId,
    poolId: l.poolId!,
    poolManager: l.poolManager!,
    quoteAsset: l.quoteAsset,
    blockNumber: String(Number(l.blockNumber) + 60),
    blockTimestamp: l.blockTimestamp + 60,
    ...o,
  })

describe("Sentry pairs", () => {
  it.each(PAIRS)("%s has a symbol, 18 decimals and a dollar price", (_, quote) => {
    if (quote !== NATIVE) expect(QUOTE_ASSETS[quote]?.decimals).toBe(18)
    expect(prices.symbol(quote)).not.toContain("…")
    expect(prices.usd(quote)).toBeGreaterThan(0)
  })

  it.each(PAIRS)(
    "%s: NEW TOKEN and BIG BUY show the pair's symbol and dollars (synthetic buy)",
    async (_, quote, amount, bought) => {
      const l = LAUNCHES.find((x) => x.quoteAsset === quote)!
      const symbol = bought.split(" ")[1]
      const [first] = await cards([l])
      expect(first!.title).toBe("NEW TOKEN")
      expect(row(first, "pair")).toBe(`${first!.ticker}/${symbol}`)
      const buy = buyIn(l, { quoteAmount: units(amount), quoteLiquidity: units(amount * 4n) })
      const big = (await cards([l, buy])).find((c) => c.title === "BIG BUY")
      expect(row(big, "bought")).toBe(bought)
    },
  )

  it("writes a wSPYx amount with its dollar value", () => {
    expect(quoteText(10n ** 17n, ROTH.quoteAsset, prices)).toBe("0.10 SPYx ($78)")
  })

  /** The cards sent for the last of `events`: an observeOnly candidate is never sent. */
  async function sentFor(events: Parameters<typeof insertEvents>[1]): Promise<Card[]> {
    await insertEvents(sql, events)
    const all = await eventsAfter(sql, "0")
    const candidates = await rulesFor(all.at(-1)!, ctx())
    return candidates
      .filter((c) => !c.pump?.observeOnly && (c.alert !== "big" || feedAccepts(feed, c)))
      .map((c) => c.card as Card)
  }

  it("sends nothing for BLOOB's recorded buy", async () => {
    const sent = await sentFor([BLOOB, BLOOB_SWAP])
    expect(sent.map((c) => c.title)).toEqual([])
  })

  it("sends PUMPING for ROTH's recorded buy", async () => {
    const sent = await sentFor([ROTH, ROTH_LOW_SWAP, ROTH_SWAP])
    expect(sent.map((c) => c.title)).toEqual(["PUMPING"])
    const rows = ["pumped", "mcap", "ath", "liquidity", "volume"].map((k) => [k, row(sent[0], k)])
    expect(rows).toEqual([
      ["pumped", "+19% (10m)"],
      ["mcap", "$95.0K"],
      ["ath", "$95.0K (0%)"],
      ["liquidity", "$28.3K"],
      ["volume", "$479 (10m)"],
    ])
  })
})

describe("a pair MAKO does not know (synthetic)", () => {
  const PAIR: Address = "0x1234000000000000000000000000000000abcdef"
  const l = sentryLaunch({ token: addr(0xfeed), ticker: "NEWPAIR", quoteAsset: PAIR })
  // A buy of a third of the pool, a rise of 100% in a later small buy, then a sell by the creator.
  const trades = (quote: Address) =>
    [
      {
        quoteAmount: units(10n),
        quoteLiquidity: units(40n),
        marketCap: units(100n),
      },
      { marketCap: units(200n) },
      { side: "sell" as const, trader: l.creator, marketCap: units(150n) },
    ].map((o) => buyIn(l, { quoteAsset: quote, ...o }))
  async function deliver(launch: LaunchEvent, quote: Address) {
    await addUser(sql, 501)
    await insertEvents(sql, [launch, ...trades(quote)])
    await sql`insert into bot.state (key, value) values ('events_cursor', '0')`
    const errors: string[] = []
    await pollOnce({
      sql,
      prices,
      log: (level, msg) => void (level === "error" && errors.push(msg)),
      report: () => {},
      readHolds: async () => null,
    })
    expect(errors).toEqual([])
    return listDeliveries(sql)
  }

  it("sends NEW TOKEN with the pair's short address and no dollar alert", async () => {
    const sent = await deliver(l, PAIR)
    expect(sent.map((d) => d.alert).sort()).toEqual(["devsell", "new"])
    const rows = sent.flatMap((d) => (d.card.type === "card" ? d.card.card.rows : []))
    expect(rows).toContainEqual(["pair", "NEWPAIR/0x1234…cdef"])
    expect(JSON.stringify(sent.map((d) => d.card))).not.toContain("$")
  })

  it("sends BIG BUY and PUMPING for the same trades in WETH", async () => {
    const weth = PAIRS[1]![1]
    const sent = await deliver({ ...l, quoteAsset: weth }, weth)
    expect(sent.map((d) => d.alert)).toEqual(expect.arrayContaining(["big", "pumping"]))
  })
})
