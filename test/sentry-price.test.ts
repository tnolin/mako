import { readFileSync } from "node:fs"
import type { Address } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import type { Sql } from "../src/db"
import { pollOnce } from "../src/delivery/poller"
import { createBot } from "../src/platforms/telegram/bot"
import { createPrices, type Prices } from "../src/prices"
import { basicPreset } from "../src/settings"
import { addUser, listDeliveries, subscribe } from "./helpers/bot"
import { insertEvents, resetDb, setCursorBlock, testDatabaseUrl } from "./helpers/db"
import { addr, swap } from "./helpers/events"
import { testImages } from "./helpers/images"
import { sentryLaunch } from "./helpers/sentrylauncher"
import { BOT_INFO, harness } from "./helpers/tg"

const SENTRY: Address = "0x33fff28d963ecd1af7bfcffd271b688a137d46b8"
const TOKEN = addr(0x5e17)
/** SENTRY's recorded price is $0.006516, so 20M SENTRY of market cap is $131K. */
const units = (n: number) => String(BigInt(n) * 10n ** 18n)

const recorded = (f: string) =>
  readFileSync(new URL(`./fixtures/prices/${f}`, import.meta.url), "utf8")
async function feeds(sentryUp: boolean): Promise<Prices> {
  const prices = createPrices({
    fetch: (async (url: string | URL) => {
      const u = String(url)
      if (u.includes("dexscreener")) {
        if (!sentryUp) throw new Error("down")
        return new Response(recorded("dexscreener-sentry.json"))
      }
      return new Response(
        recorded(u.includes("kraken") ? "kraken-ethusd.json" : "inkypump-quote-assets.json"),
      )
    }) as typeof fetch,
    log: () => {},
  })
  await prices.refresh()
  return prices
}

const launched = sentryLaunch({
  token: TOKEN,
  ticker: "PAIRED",
  name: "Paired",
  quoteAsset: SENTRY,
  totalSupply: units(1_000_000_000),
})
/** Buys in the token's SENTRY pool, a minute apart (synthetic). */
const buys = [20_000_000, 30_000_000].map((mcap, i) =>
  swap({
    launchpad: "sentrylauncher",
    token: TOKEN,
    launchId: launched.launchId,
    poolId: launched.poolId!,
    poolManager: launched.poolManager!,
    quoteAsset: SENTRY,
    // $1,308: over a $1,000 watch, and 0.2% of the pool.
    quoteAmount: units(200_000),
    quoteLiquidity: units(100_000_000),
    marketCap: units(mcap),
    blockNumber: String(Number(launched.blockNumber) + 60 * (i + 1)),
    blockTimestamp: launched.blockTimestamp + 60 * (i + 1),
  }),
)

let sql: Sql
beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
})
afterAll(() => sql.end())

const card = async (prices: Prices) => {
  await insertEvents(sql, [launched, ...buys])
  await setCursorBlock(sql, Number(buys.at(-1)!.blockNumber))
  const h = harness(
    createBot({
      token: "1:test",
      botInfo: BOT_INFO,
      sql,
      prices,
      log: () => {},
      report: () => {},
      linksBase: "https://go.makobot.xyz",
      images: testImages().images,
      readSqrtPrice: async () => {
        throw new Error("no node in tests")
      },
    }),
  )
  await h.text(`/t ${TOKEN}`)
  const m = h.last("sendPhoto") ?? h.last("sendMessage")!
  return (m.caption ?? m.text) as string
}

describe("a token paired with SENTRY", () => {
  it("/t shows dollars", async () => {
    const text = await card(await feeds(true))
    expect(text).toContain("<code>mcap      $195K</code>")
    expect(text).not.toContain("SENTRY</code>")
  })

  it("/t shows SENTRY and no dollars when the feed fails", async () => {
    const text = await card(await feeds(false))
    expect(text).toContain("<code>mcap      30,000,000.00 SENTRY</code>")
    expect(text).not.toContain("$1")
    expect(text).not.toContain("0x33ff")
  })

  async function deliver(prices: Prices) {
    const off = basicPreset("private")
    off.watched.big = { on: true, pctBps: 1000, usd: 1000 }
    const watcher = await addUser(sql, 601, off)
    await subscribe(sql, watcher, "watch", TOKEN)
    await sql`
      update bot.subscriptions set target_usd = 150000, target_up = true, target_set_usd = 100000,
        target_set_at = to_timestamp(${launched.blockTimestamp})`
    await addUser(sql, 602)
    await insertEvents(sql, [launched, ...buys])
    await sql`insert into bot.state (key, value) values ('events_cursor', '0')`
    await pollOnce({
      sql,
      prices,
      log: () => {},
      report: () => {},
      readHolds: async () => null,
      now: () => buys.at(-1)!.blockTimestamp,
    })
    return (await listDeliveries(sql)).map((d) => `${d.chat_id} ${d.alert}`)
  }

  it("fires a market cap target and a dollar BIG BUY watch, and PUMPING passes the floor", async () => {
    const sent = await deliver(await feeds(true))
    expect(sent).toContain("601 mcap")
    expect(sent).toContain("601 big")
    expect(sent).toContain("602 pumping")
  })

  it("sends none of them without a price", async () => {
    const sent = await deliver(await feeds(false))
    for (const alert of ["601 mcap", "601 big", "602 pumping"]) expect(sent).not.toContain(alert)
  })
})
