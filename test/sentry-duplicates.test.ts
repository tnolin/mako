import type { LaunchEvent } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import type { Sql } from "../src/db"
import { eventsAfter } from "../src/history"
import { createNftState } from "../src/nft/state"
import { rulesFor } from "../src/rules/index"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, ETH, launch, swap, T0 } from "./helpers/events"
import { loadFixture } from "./helpers/fixtures"
import { sentryLaunch } from "./helpers/sentrylauncher"

let sql: Sql
beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
})
afterAll(() => sql.end())

const ctx = () => ({
  sql,
  prices: { usd: () => 2500, symbol: () => "ETH" },
  log: () => {},
  nft: createNftState(),
  now: () => T0,
  nftSince: 0,
})

/** The cards the rules make for the last of `events`. */
async function last(events: Parameters<typeof insertEvents>[1]) {
  await insertEvents(sql, events)
  return rulesFor((await eventsAfter(sql, "0", 1000)).at(-1)!, ctx())
}

let n = 0
/** A Sentry launch with its own token, name and ticker, unless `o` sets them (synthetic). */
const sentry = (o: Partial<LaunchEvent> = {}) => {
  n++
  return sentryLaunch({ token: addr(0x1000 + n), name: `N${n}`, ticker: `T${n}`, ...o })
}
/** `count` launches called `name` by other creators, on any launchpad. */
const named = (count: number, name: string) =>
  Array.from({ length: count }, (_, i) =>
    launch({ token: addr(0x2000 + i), creator: addr(0x3000 + i), name, ticker: `O${i}` }),
  )

describe("a copied name", () => {
  it("sends the launch after 9 earlier tokens with the name (synthetic)", async () => {
    expect(await last([...named(9, "Boink"), sentry({ name: "Boink" })])).toHaveLength(1)
  })

  it("sends nothing after 10, ignoring case and outer spaces (synthetic)", async () => {
    expect(await last([...named(10, "Boink "), sentry({ name: " bOINK" })])).toEqual([])
  })

  it("matches nothing with an empty name (synthetic)", async () => {
    expect(await last([...named(10, " "), sentry({ name: "" })])).toHaveLength(1)
  })
})

describe("a creator's launches within 24 hours", () => {
  const creator = addr(0x5e)
  const at = (age: number, o: Partial<LaunchEvent> = {}) =>
    sentry({ creator, blockTimestamp: T0 - age, ...o })

  it("sends the 2nd (synthetic)", async () => {
    expect(await last([at(60), at(0)])).toHaveLength(1)
  })

  it("sends nothing for the 3rd, with the 1st exactly 24 hours old (synthetic)", async () => {
    expect(await last([at(86_400), at(60), at(0)])).toEqual([])
  })

  it("sends the 3rd when the 1st is more than 24 hours old (synthetic)", async () => {
    expect(await last([at(86_401), at(60), at(0)])).toHaveLength(1)
  })

  it("counts only Sentry launches (synthetic)", async () => {
    expect(await last([at(120, { launchpad: "hookit" }), at(60), at(0)])).toHaveLength(1)
  })
})

describe("a relaunch", () => {
  const creator = addr(0x5e)
  const first = (o: Partial<LaunchEvent>) =>
    launch({ token: addr(0x500), creator, blockTimestamp: T0 - 200_000, ...o })

  it("sends nothing for the creator's earlier name on any launchpad (synthetic)", async () => {
    const l = sentry({ creator, name: " inkol" })
    expect(await last([first({ name: "INKOL " }), l])).toEqual([])
  })

  it("sends nothing for the creator's earlier ticker (synthetic)", async () => {
    const l = sentry({ creator, ticker: "inkol " })
    expect(await last([first({ ticker: " INKOL" }), l])).toEqual([])
  })

  it("matches nothing with an empty name and ticker (synthetic)", async () => {
    const l = sentry({ creator, name: null, ticker: " " })
    expect(await last([first({ name: "", ticker: null }), l])).toHaveLength(1)
  })

  it("sends a name another creator used (synthetic)", async () => {
    const l = sentry({ creator: addr(0x5f), name: "Inkol" })
    expect(await last([first({ name: "Inkol" }), l])).toHaveLength(1)
  })

  it("keeps sending on other launchpads (synthetic)", async () => {
    const again = launch({ token: addr(0x501), creator, launchpad: "hookit" })
    expect(await last([first({}), again])).toHaveLength(1)
  })
})

it("still sends BIG BUY and DEV SELL for a blocked token (synthetic)", async () => {
  const creator = addr(0x5e)
  const token = addr(0x57e1)
  const events = [sentry({ creator, name: "Again" }), sentry({ creator, name: "Again", token })]
  const buy = swap({ token, quoteAmount: String(ETH), quoteLiquidity: String(4n * ETH) })
  expect((await last([...events, buy])).map((c) => c.alert)).toContain("big")
  const sell = swap({ token, trader: creator, side: "sell" })
  expect((await last([sell])).map((c) => c.alert)).toContain("devsell")
})

describe("stored Sentry launches", () => {
  const rows = loadFixture("sentry-duplicates") as unknown as { id: string; p: LaunchEvent }[]

  /** The alerts of the stored event `id`, over the stored launches before it. */
  const stored = (id: string) =>
    last(rows.slice(0, rows.findIndex((r) => r.id === id) + 1).map((r) => r.p))

  it.each([
    ["Boink, a copied name", "8434751", 0],
    ["INKOL, the first", "8399696", 1],
    ["INKOL, relaunched", "8401116", 0],
    ["INKOLS, a 3rd launch in a day", "8401338", 0],
    ["Inkcels", "8274773", 1],
    ["Ink Marines", "8276826", 1],
  ])("%s", async (_name, id, cards) => {
    expect(await stored(id)).toHaveLength(cards)
  })
})
