import type { NftCollectionEvent } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import type { Sql } from "../src/db"
import type { Row } from "../src/history"
import { floorAt, latestNft, nftSince, salesByBuyer, salesSince } from "../src/nft/history"
import { parseOpenSeaLink } from "../src/nft/match"
import { createNftState, loadNftState } from "../src/nft/state"
import { BLOCK_EPOCH } from "../src/stats/queries"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import {
  addr,
  nftCollection,
  nftDrop,
  nftLaunch,
  nftMint,
  nftSale,
  nftStats,
  T0,
} from "./helpers/events"
import { loadNftx } from "./helpers/fixtures"

let sql: Sql
beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
})
afterAll(() => sql.end())

const fx = loadNftx()
const C1 = addr(0xc0)
const C2 = addr(0xc2)
const row = <T>(id: string, p: T): Row<T> => ({ id, p })

it("rebuilds state only up to the cursor, so later snapshots are still detected once", async () => {
  const [a, b] = await insertEvents(sql, [
    nftCollection({ verdict: "pending" }),
    nftCollection({ verdict: "real" }),
  ])
  const state = await loadNftState(sql, a!)
  expect(state.get(C1)?.col?.verdict).toBe("pending")
  const [newer] = await sql<{ p: NftCollectionEvent }[]>`
    select payload as p from indexer.events where id = ${b!}`
  const prev = state.apply(row(b!, newer!.p))
  expect(prev).toMatchObject({ type: "nft.collection", verdict: "pending" })
  expect(state.get(C1)?.col?.verdict).toBe("real")
})

it("apply returns the previous snapshot, and null for the first and for other event types", () => {
  return loadNftState(sql, "0").then((state) => {
    expect(state.apply(row("1", nftCollection({ name: "A" })))).toBeNull()
    expect(state.apply(row("2", nftCollection({ name: "B" })))).toMatchObject({ name: "A" })
    expect(state.apply(row("3", nftSale()))).toBeNull()
    expect(state.get(C1)?.col?.name).toBe("B")
  })
})

it("apply returns the previous drop for an nft.drop event", () => {
  return loadNftState(sql, "0").then((state) => {
    expect(state.apply(row("1", nftDrop({ maxSupply: "100" })))).toBeNull()
    expect(state.apply(row("2", nftDrop({ maxSupply: "200" })))).toMatchObject({
      type: "nft.drop",
      maxSupply: "100",
    })
  })
})

it("loads the latest event of each kind per collection", async () => {
  const ids = await insertEvents(sql, [
    nftCollection({ name: "Old" }),
    nftCollection({ name: "New" }),
    nftDrop({ maxSupply: "1" }),
    nftDrop({ maxSupply: "2" }),
    nftMint({ kind: "stage_start", stageIndex: 0 }),
    nftMint({ kind: "progress", markBps: 2500, stageIndex: 0 }),
    nftMint({ kind: "stage_start", stageIndex: 1, stageLabel: "Public" }),
    nftMint({ kind: "sold_out", stageIndex: 1 }),
    nftStats({ owners: 1 }),
    nftStats({ owners: 2 }),
    nftLaunch({ contract: C2 }),
    nftSale(),
  ])
  const s = (await loadNftState(sql, ids.at(-1)!)).get(C1)!
  expect(s.col?.name).toBe("New")
  expect(s.drop?.maxSupply).toBe("2")
  expect(s.lastStage?.stageLabel).toBe("Public")
  expect(s.lastMark?.markBps).toBe(2500)
  expect(s.soldOut?.kind).toBe("sold_out")
  expect(s.stats?.owners).toBe(2)
  const launched = (await loadNftState(sql, ids.at(-1)!)).get(C2)!
  expect(launched.launch?.tokenSymbol).toBe("BLOOP")
  expect(launched.col).toBeNull()
})

it("finds collections by address, OpenSea link, slug and name, real ones first", async () => {
  const wired = (o: Partial<NftCollectionEvent>) =>
    nftCollection({ name: "WIRED", slug: "wired", ...o })
  const copy = addr(0xc3)
  const ids = await insertEvents(sql, [
    nftCollection(),
    wired({ contract: addr(0xc4), safelist: "verified" }),
    wired({ contract: copy, slug: "wired-2", verdict: "filtered" }),
    wired({ contract: addr(0xc5), slug: "wired-3", verdict: "pending" }),
    nftStats({ contract: addr(0xc4), owners: 212, sales24h: 4 }),
    nftStats({ contract: copy, owners: 900, sales24h: 90 }),
  ])
  const state = await loadNftState(sql, ids.at(-1)!)
  expect(state.search(C1).map((s) => s.col?.contract)).toEqual([C1])
  expect(state.search(C1.toUpperCase().replace("0X", "0x")).map((s) => s.col?.contract)).toEqual([
    C1,
  ])
  expect(
    state.search("https://opensea.io/collection/ink-hornet/overview").map((s) => s.col?.slug),
  ).toEqual(["ink-hornet"])
  expect(state.search(`https://opensea.io/item/ink/${C1}/12`).map((s) => s.col?.contract)).toEqual([
    C1,
  ])
  expect(state.search("ink-hornet").map((s) => s.col?.slug)).toEqual(["ink-hornet"])
  expect(state.search("ink hornet").map((s) => s.col?.slug)).toEqual(["ink-hornet"])
  expect(state.search("hornet").map((s) => s.col?.slug)).toEqual(["ink-hornet"])
  // A filtered copy is left out of name and slug searches, and an address still finds it.
  expect(state.search("wired").map((s) => s.col?.contract)).toEqual([addr(0xc4), addr(0xc5)])
  expect(state.search("wired-2")).toEqual([])
  expect(state.search(copy).map((s) => s.col?.contract)).toEqual([copy])
  expect(state.search("wired", 2)).toHaveLength(2)
  expect(state.search("zzzz")).toEqual([])
})

it("lists collections minting now and upcoming ones without Team stages", async () => {
  const team = {
    type: "signed_presale",
    label: "Team",
    priceWei: "0",
    startTime: T0 + 100,
    endTime: T0 + 200,
    maxPerWallet: null,
    allowlistCount: 50,
  }
  const ids = await insertEvents(sql, [
    nftCollection(),
    nftDrop(),
    nftCollection({ contract: C2, slug: "c2", name: "C2" }),
    nftDrop({ contract: C2, stages: [team] }),
    nftMint({ contract: addr(0xc6) }),
  ])
  const state = await loadNftState(sql, ids.at(-1)!)
  expect(state.upcoming(T0, 7 * 86400).map((s) => s.col?.contract)).toEqual([C1])
  expect(state.upcoming(T0 + 3601, 7 * 86400).map((s) => s.col?.contract)).toEqual([C1])
  expect(state.upcoming(T0, 60)).toEqual([])
  expect(state.live().map((s) => s.lastStage?.contract)).toEqual([addr(0xc6)])
})

it("leaves a sold-out collection out of upcoming", async () => {
  const ids = await insertEvents(sql, [
    nftCollection(),
    nftDrop(),
    nftMint({ kind: "sold_out", minted: "2222", maxSupply: "2222" }),
  ])
  const state = await loadNftState(sql, ids.at(-1)!)
  expect(state.upcoming(T0, 7 * 86400)).toEqual([])
})

it("parses OpenSea collection, item and assets links", () => {
  expect(parseOpenSeaLink("https://opensea.io/collection/ink-hornet")).toEqual({
    slug: "ink-hornet",
  })
  expect(parseOpenSeaLink("opensea.io/collection/ink-hornet/activity?x=1")).toEqual({
    slug: "ink-hornet",
  })
  expect(
    parseOpenSeaLink(`https://opensea.io/item/ink/${C1.toUpperCase().replace("0X", "0x")}/1485`),
  ).toEqual({
    contract: C1,
    tokenId: "1485",
  })
  expect(parseOpenSeaLink(`https://opensea.io/assets/ink/${C1}/7`)).toEqual({
    contract: C1,
    tokenId: "7",
  })
  expect(parseOpenSeaLink(`https://opensea.io/assets/ethereum/${C1}/7`)).toBeNull()
  expect(parseOpenSeaLink("https://example.com/collection/x")).toBeNull()
  expect(parseOpenSeaLink("hello")).toBeNull()
})

it("reads history by collection: latest, since, buyer sweeps, floor at a time and sales totals", async () => {
  const ids = await insertEvents(sql, [
    nftStats({ floorWei: "100", blockTimestamp: T0 }),
    nftStats({ floorWei: "200", blockTimestamp: T0 + 100 }),
    nftSale({ buyer: addr(0xb1), blockTimestamp: T0 + 10, priceWei: "5" }),
    nftSale({ buyer: addr(0xb1), blockTimestamp: T0 + 20, priceWei: "7" }),
    nftSale({ buyer: addr(0xb2), blockTimestamp: T0 + 30, priceWei: "11" }),
    nftSale({ contract: C2, buyer: addr(0xb1), blockTimestamp: T0 + 40 }),
  ])
  const last = ids.at(-1)!
  expect((await latestNft(sql, "nft.stats", C1))?.p.floorWei).toBe("200")
  expect(await latestNft(sql, "nft.drop", C1)).toBeNull()
  expect((await latestNft(sql, "nft.stats", C1, ids[0]))?.p.floorWei).toBe("100")
  expect((await nftSince(sql, "nft.sale", C1, T0 + 15, 10)).map((r) => r.p.priceWei)).toEqual([
    "11",
    "7",
  ])
  expect((await salesByBuyer(sql, C1, addr(0xb1), T0, last)).map((r) => r.p.priceWei)).toEqual([
    "5",
    "7",
  ])
  expect(await salesByBuyer(sql, C1, addr(0xb1), T0 + 15, last)).toHaveLength(1)
  expect((await floorAt(sql, C1, T0 + 50))?.p.floorWei).toBe("100")
  expect((await floorAt(sql, C1, T0 + 100))?.p.floorWei).toBe("200")
  expect(await floorAt(sql, C1, T0 - 1)).toBeNull()
  expect(await salesSince(sql, C1, T0)).toEqual({ count: 3, sumWei: 23n })
  expect(await salesSince(sql, C1, T0 + 25)).toEqual({ count: 1, sumWei: 11n })
  expect(await salesSince(sql, C2, T0 + 50)).toEqual({ count: 0, sumWei: 0n })
})

it("sweep reads include a sale on the time limit and skip blocks too old to hold one", async () => {
  const since = T0 + 10_000
  const block = since - BLOCK_EPOCH
  const sale = (priceWei: string, blockNumber: number) =>
    nftSale({ priceWei, blockNumber: String(blockNumber), blockTimestamp: since })
  const ids = await insertEvents(sql, [
    sale("1", block),
    // The lowest block still read: an hour of margin under the block of that time.
    sale("2", block - 3600),
    // (synthetic) Inside the time window, one block under the margin.
    sale("4", block - 3601),
  ])
  const rows = await salesByBuyer(sql, C1, addr(0xb1), since, ids.at(-1)!)
  expect(rows.map((r) => r.p.priceWei)).toEqual(["1", "2"])
  expect(await salesSince(sql, C1, since)).toEqual({ count: 2, sumWei: 3n })
})

it("per-collection reads use events_type_entity_id", async () => {
  await insertEvents(sql, [nftStats(), nftSale(), nftCollection()])
  await sql`
    insert into indexer.events (type, entity, payload, block, block_hash, tx_hash, log_index, confirmed)
    select 'launchpad.trade', '0xfill' || g, '{}', g, '0x00', '0xfill' || g, 0, true from generate_series(1, 3000) g`
  await sql`analyze indexer.events`
  const used = async (c: Sql) => {
    await c`select pg_stat_force_next_flush()`
    const [r] = await c<{ n: string }[]>`
      select coalesce(sum(idx_scan), 0)::text as n from pg_stat_user_indexes where indexrelname = 'events_type_entity_id'`
    return Number(r!.n)
  }
  const reads: [string, (c: Sql) => Promise<unknown>][] = [
    ["latestNft", (c) => latestNft(c, "nft.stats", C1)],
    ["nftSince", (c) => nftSince(c, "nft.sale", C1, 0, 5)],
    ["salesByBuyer", (c) => salesByBuyer(c, C1, addr(0xb1), 0, "999999")],
    ["floorAt", (c) => floorAt(c, C1, T0)],
    ["salesSince", (c) => salesSince(c, C1, 0)],
  ]
  const c = (await sql.reserve()) as unknown as Sql & { release(): void }
  try {
    await c`set enable_seqscan = off`
    for (const [name, read] of reads) {
      const before = await used(c)
      await read(c)
      expect((await used(c)) - before, name).toBeGreaterThan(0)
    }
  } finally {
    c.release()
  }
})

describe("NFTX", () => {
  const LD = fx.lilDudes.launch.contract
  const state = () => createNftState()
  const apply = (
    s: ReturnType<typeof createNftState>,
    ...ps: Parameters<typeof s.apply>[0]["p"][]
  ) => {
    for (const [i, p] of ps.entries()) s.apply(row(String(i + 1), p))
  }

  it("an NFTX open and a Chimera launch of one collection are both kept", () => {
    const chimera = nftLaunch({ contract: LD })
    for (const order of [
      [chimera, fx.lilDudes.launch],
      [fx.lilDudes.launch, chimera],
    ]) {
      const s = state()
      apply(s, ...order)
      expect(s.get(LD)?.launch).toMatchObject({ launchpad: "chimera", campaignId: "7" })
      expect(s.get(LD)?.nftxLaunch).toMatchObject({ launchpad: "nftx", poolCount: 35 })
    }
  })

  it("nft.auction is applied and the newest phase wins", () => {
    const s = state()
    apply(s, fx.inktrons.created, fx.inktrons.live, fx.inktrons.price)
    expect(s.get(LD)?.auction?.phase).toBe("price")
    expect(s.get(LD)?.auction?.auction).toBe(fx.inktrons.created.auction)
    expect(s.get(LD)?.col).toBeNull()
  })

  it("loadNftState restores the NFTX open, the Chimera launch and the auction from stored rows", async () => {
    const ids = await insertEvents(sql, [
      nftLaunch({ contract: LD }),
      fx.lilDudes.launch,
      nftLaunch({ contract: LD, campaignId: "8" }),
      fx.inktrons.created,
      fx.inktrons.live,
    ])
    const s = (await loadNftState(sql, ids.at(-1)!)).get(LD)!
    expect(s.launch).toMatchObject({ launchpad: "chimera", campaignId: "8" })
    expect(s.nftxLaunch).toMatchObject({ launchpad: "nftx", poolCount: 35 })
    expect(s.auction?.phase).toBe("live")
  })

  describe("auctionsEnding", () => {
    const end = fx.inktrons.created.endsAt
    const build = (auction = {}, col = fx.lilDudes.collection) => {
      const s = state()
      apply(s, col, { ...fx.inktrons.created, ...auction })
      return s
    }
    const ending = (s: ReturnType<typeof state>, at: number) =>
      s.auctionsEnding(at, 3600, 60).map((c) => c.col?.contract)

    it("returns a real collection whose auction ends 60 minutes ahead, within 60 seconds either side", () => {
      const s = build()
      expect(ending(s, end - 3600)).toEqual([LD])
      expect(ending(s, end - 3600 - 60)).toEqual([LD])
      expect(ending(s, end - 3600 + 60)).toEqual([LD])
      expect(ending(s, end - 3600 - 61)).toEqual([])
      expect(ending(s, end - 3600 + 61)).toEqual([])
    })

    it("skips an ended auction, a collection that is not real, and an auction shorter than 2 hours", () => {
      const at = end - 3600
      expect(ending(build({ phase: "ended", graduated: true, cleared: "101" }), at)).toEqual([])
      expect(ending(build({}, { ...fx.lilDudes.collection, verdict: "pending" }), at)).toEqual([])
      expect(ending(build({ startsAt: end - 7199 }), at)).toEqual([])
      expect(ending(build({ startsAt: end - 7200 }), at)).toEqual([LD])
    })

    it("skips a collection with no auction", () => {
      const s = state()
      apply(s, fx.lilDudes.collection)
      expect(ending(s, end - 3600)).toEqual([])
    })
  })

  it('an auction whose currency is an ERC-20 address, "eth" or "ETH " is not applied, so auctionsEnding never returns it', () => {
    for (const currency of [addr(0xe0), "eth", "ETH "]) {
      const s = state()
      apply(s, fx.lilDudes.collection, { ...fx.inktrons.created, currency: currency as never })
      expect(s.get(LD)?.auction).toBeNull()
      expect(s.auctionsEnding(fx.inktrons.created.endsAt - 3600, 3600, 60)).toEqual([])
    }
  })

  it("an auction of a currency that is not ETH leaves the one already applied in place", () => {
    const s = state()
    apply(s, fx.inktrons.created, { ...fx.inktrons.live, currency: addr(0xe0) as never })
    expect(s.get(LD)?.auction?.phase).toBe("created")
  })
})
