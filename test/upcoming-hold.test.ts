import type { NftDropStage } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, inject, it } from "vitest"
import type { Sql } from "../src/db"
import { createDexChecks } from "../src/delivery/dex-checks"
import { pollOnce } from "../src/delivery/poller"
import { queueReminders } from "../src/nft/reminders"
import { createNftState } from "../src/nft/state"
import { remind } from "../src/nft/watches"
import type { Prices } from "../src/prices"
import { basicPreset } from "../src/settings"
import { saveUpcoming } from "../src/upcoming"
import { confirmLaunch } from "../src/upcoming-live"
import { addChat, addUser, listDeliveries, subscribe, watchToken } from "./helpers/bot"
import { insertEvents, resetDb } from "./helpers/db"
import { dexFixture, fakeDex, type Raw } from "./helpers/dex"
import {
  addr,
  bond,
  ETH,
  hash,
  launch,
  nftCollection,
  nftDrop,
  nftLaunch,
  nftSale,
  swap,
  T0,
  trade,
} from "./helpers/events"

const prices: Prices = { usd: () => 2500, symbol: () => "ETH" }
const GROUP = -1001
const INKU = "0x2473fbb6c037948f3d02ca65d6308d97fad826a1"
let sql: Sql

const poll = () =>
  pollOnce({
    sql,
    prices,
    log: () => {},
    report: () => {},
    readHolds: async () => null,
    nftAlertsSince: 0,
    now: () => T0 + 100,
  })
const upcoming = (name: string) =>
  saveUpcoming(sql, {
    slug: name.toLowerCase().replaceAll(" ", "_"),
    name,
    description: null,
    imageFileId: null,
    x: "https://x.com/example",
    website: null,
  })
const live = (name: string, token: string | null, nft: string | null) =>
  confirmLaunch({ sql, linksBase: "https://go.example" }, "bot", {
    slug: name.toLowerCase(),
    announcementUrl: "https://x.com/example/status/1",
    token,
    nft,
  })
/** The alert and token of every queued row except the go-live card. */
const alerts = async () =>
  (
    await sql<{ chat: string; alert: string; token: string | null }[]>`
    select chat_id::text as chat, alert, token from bot.deliveries where alert <> 'golive'
    order by chat_id, alert, token`
  ).map((r) => `${r.chat} ${r.alert} ${r.token}`)

const lx = (n: number, name: string, ticker: string) =>
  launch({ token: addr(n), name, ticker, creator: addr(n + 0x1000), txHash: hash(n) })
const buy = (n: number) => trade({ token: addr(n), quoteAmount: String(ETH / 2n), soldBps: 2000 })

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(inject("databaseUrl"))
  await sql`insert into bot.state (key, value) values ('events_cursor', '0')`
})
afterAll(() => sql.end())

/** A DM that watches `watched`, and a group (the feed) that watches nothing. */
async function chats(...watched: string[]) {
  const s = basicPreset("private")
  s.alerts.sale = { ...s.alerts.sale, on: true, minWei: "0" }
  const u = await addUser(sql, 101, s)
  await addChat(sql, GROUP, "supergroup")
  for (const t of watched) await subscribe(sql, u, "watch", t)
  return u
}

describe("tokens named after an upcoming launch", () => {
  it("sends nothing before /live, to the feed or a watcher, for a matching name or ticker", async () => {
    await chats(addr(1), addr(2), addr(3))
    await upcoming("Primordia")
    await insertEvents(sql, [
      lx(1, "Primordia", "PRIM"),
      lx(2, "PRIMORDIA", "P2"),
      lx(3, "Other", "p.r.i.m.o.r.d.i.a"),
      buy(1),
      buy(2),
      buy(3),
    ])
    await poll()
    expect(await alerts()).toEqual([])
  })

  it("holds only an exact name, not a longer one that contains it", async () => {
    await chats()
    await upcoming("CAT")
    await insertEvents(sql, [
      lx(1, "CAT", "A"),
      lx(2, "cat", "B"),
      lx(3, "C.A.T", "C"),
      lx(4, "CAT BEARS", "BEARS"),
    ])
    await poll()
    expect(await alerts()).toEqual([`${GROUP} new ${addr(4)}`, `101 new ${addr(4)}`])
  })

  it("alerts an unrelated name as before", async () => {
    await chats()
    await upcoming("Primordia")
    await insertEvents(sql, [lx(4, "Primo", "PRIMO")])
    await poll()
    expect(await alerts()).toEqual([`${GROUP} new ${addr(4)}`, `101 new ${addr(4)}`])
  })

  it("holds nothing after /live: the confirmed address and a same-name copy both alert", async () => {
    await chats(addr(1), addr(2))
    await upcoming("Primordia")
    await live("Primordia", addr(1), null)
    await insertEvents(sql, [
      lx(1, "Primordia", "PRIM"),
      lx(2, "Primordia", "PRIM"),
      buy(1),
      buy(2),
    ])
    await poll()
    const got = await alerts()
    for (const n of [1, 2]) {
      expect(got).toContain(`101 big ${addr(n)}`)
      expect(got).toContain(`${GROUP} new ${addr(n)}`)
    }
  })

  it("stops skipping once the launch is removed", async () => {
    await chats()
    await upcoming("Primordia")
    await sql`delete from bot.upcoming`
    await insertEvents(sql, [lx(1, "Primordia", "PRIM")])
    await poll()
    expect(await alerts()).toEqual([`${GROUP} new ${addr(1)}`, `101 new ${addr(1)}`])
  })

  it("leaves a matching launch out of the grouped NEW TOKENS card", async () => {
    await chats()
    await upcoming("Primordia")
    const many = Array.from({ length: 14 }, (_, i) =>
      lx(10 + i, i === 12 ? "Primordia" : `Token ${i}`, `T${i}`),
    )
    await insertEvents(sql, many)
    await poll()
    const cards = (await listDeliveries(sql)).flatMap((r) =>
      r.card.type === "newtokens" ? [r.card.entries.map((e) => e.token)] : [],
    )
    expect(cards.length).toBeGreaterThan(0)
    for (const tokens of cards) {
      expect(tokens).toContain(addr(23))
      expect(tokens).not.toContain(addr(22))
    }
  })

  it("skips a watched DexScreener token by its symbol", async () => {
    await chats(INKU)
    await upcoming("Inku")
    const fake = fakeDex()
    let clock = 1_797_800_000
    const checks = createDexChecks({
      sql,
      dex: fake.dex,
      log: () => {},
      report: () => {},
      now: () => clock,
    })
    const [inku] = dexFixture("inku") as Raw[]
    for (const marketCap of [500_000, 600_000]) {
      clock += 60
      fake.state.tokens = [{ ...inku, marketCap, priceChange: { m5: 0 } }]
      await checks.tick()
    }
    expect(await alerts()).toEqual([])
  })
})

describe("collections named after an upcoming launch", () => {
  const C = addr(0xc0)
  const sale = (contract: string) => nftSale({ contract: contract as typeof C })

  it("sends nothing for a matching collection name before /live", async () => {
    const u = await chats()
    await sql`insert into bot.nft_watches (user_id, contract) values (${u}, ${C})`
    await upcoming("Primordia")
    await insertEvents(sql, [nftCollection({ name: "PRIMORDIA" }), sale(C)])
    await poll()
    expect(await alerts()).toEqual([])
  })

  it("sends nothing for a matching symbol of the collection's token", async () => {
    const u = await chats()
    await sql`insert into bot.nft_watches (user_id, contract) values (${u}, ${C})`
    await upcoming("Primordia")
    await insertEvents(sql, [
      nftCollection({ name: "Genesis" }),
      nftLaunch({ contract: C, tokenName: "Genesis", tokenSymbol: "PRIMORDIA" }),
      sale(C),
    ])
    await poll()
    expect(await alerts()).toEqual([])
  })

  it("alerts the confirmed collection and another of the same name after /live", async () => {
    const other = addr(0xc7)
    const u = await chats()
    for (const c of [C, other])
      await sql`insert into bot.nft_watches (user_id, contract) values (${u}, ${c})`
    await upcoming("Primordia")
    await live("Primordia", null, C)
    await insertEvents(sql, [
      nftCollection({ name: "Primordia" }),
      nftCollection({ contract: other, name: "Primordia", slug: "p2" }),
      sale(C),
      sale(other),
    ])
    await poll()
    const got = await alerts()
    expect(got).toContain(`101 sale ${C}`)
    expect(got).toContain(`101 sale ${other}`)
  })

  it("queues no mint reminder for a matching collection", async () => {
    const state = createNftState()
    const start = T0 + 15 * 60
    const stage: NftDropStage = {
      type: "public_sale",
      label: "Public",
      priceWei: "0",
      startTime: start,
      endTime: null,
      maxPerWallet: null,
      allowlistCount: null,
    }
    state.apply({ id: "1", p: nftCollection({ name: "Primordia" }) })
    state.apply({ id: "2", p: nftDrop({ stages: [stage] }) })
    await remind(sql, await addUser(sql, 101), C)
    await upcoming("Primordia")
    await queueReminders({ sql, nft: () => state, prices, now: () => T0 })
    expect(await alerts()).toEqual([])
  })
})

describe("PUMPING and BIG BUY from one swap", () => {
  const big = () => trade({ soldBps: 2000, quoteAmount: String(ETH / 2n), blockTimestamp: T0 + 60 })

  it("sends both, each to its own topic in a forum group and both in a DM", async () => {
    await addUser(sql, 101)
    const s = basicPreset("supergroup")
    s.alerts.pumping.on = true
    s.alerts.big.on = true
    s.thread = 1
    s.routes = { pumping: 7, big: 9 }
    await addChat(sql, GROUP, "supergroup", s)
    await watchToken(sql, GROUP, addr(0xd1))
    await insertEvents(sql, [launch({ creator: addr(0xc1), txHash: hash(0x1a) }), big()])
    await poll()
    const rows = (await listDeliveries(sql)).filter((r) => r.alert !== "new")
    expect(rows.map((r) => `${r.chat_id} ${r.alert} ${r.thread_id}`).sort()).toEqual([
      `${GROUP} big 9`,
      `${GROUP} pumping 7`,
      "101 big null",
      "101 pumping null",
    ])
  })

  it("sends both for a pool swap (synthetic)", async () => {
    await addUser(sql, 101)
    const L = launch({ creator: addr(0xc1), txHash: hash(0x1a) })
    await insertEvents(sql, [
      L,
      bond({ blockTimestamp: T0 + 10 }),
      swap({ marketCap: String(20n * ETH), blockTimestamp: T0 + 40 }),
    ])
    await poll()
    await sql`delete from bot.deliveries`
    await insertEvents(sql, [
      swap({ marketCap: String(40n * ETH), quoteAmount: String(ETH), blockTimestamp: T0 + 60 }),
    ])
    await poll()
    expect(await alerts()).toEqual([`101 big ${L.token}`, `101 pumping ${L.token}`])
  })
})
