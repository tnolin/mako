import type { Address, LaunchDetailsEvent } from "@ink-indexer/events"
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest"
import type { Sql } from "../src/db"
import {
  bondOf,
  creatorStats,
  cursorBlock,
  devTradesOf,
  eventsAfter,
  hotNow,
  justBonded,
  lastMarketOf,
  latestSwapPerPool,
  launchesAround,
  launchesOf,
  launchOf,
  linkProjectsLike,
  maxEventId,
  nearBonding,
  swapsOf,
  tokenLaunchpads,
  tradesOf,
} from "../src/history"
import { insertEvents, resetDb, setCursorBlock } from "./helpers/db"
import {
  addr,
  bond,
  launch,
  launchV1,
  nftCollection,
  swap,
  T0,
  trade,
  tradeV1,
} from "./helpers/events"
import { loadFixture } from "./helpers/fixtures"
import { HMU, HMU_SPLIT_WAMZNX, HMU_SPLIT_WNVDAX } from "./helpers/hookit"
import { sentryLaunch, sentryLaunches } from "./helpers/sentrylauncher"

let sql: Sql
beforeAll(async () => {
  sql = await resetDb(inject("databaseUrl"))
})
afterAll(() => sql.end())

describe("synthetic events", () => {
  const C = addr(0xc1)
  const A = addr(0xa1)
  const B = addr(0xb1)
  let ids: string[] = []
  beforeAll(async () => {
    ids = await insertEvents(sql, [
      launch({ token: A, creator: C, blockNumber: "100" }),
      trade({ token: A, soldBps: 9000, blockNumber: "101" }),
      bond({ token: A, blockNumber: "102" }),
      launch({ token: B, creator: C, blockNumber: "103" }),
      trade({ token: B, soldBps: 4000, blockNumber: "104" }),
      trade({ token: B, soldBps: 4500, blockNumber: "105" }),
    ])
    await sql`update indexer.events set confirmed = false where id = ${ids[5]!}`
    await setCursorBlock(sql, 105)
  })

  it("stops at maxId when given", async () => {
    const evs = await eventsAfter(sql, ids[0]!, 500, ids[2]!)
    expect(evs.map((e) => e.id)).toEqual([ids[1], ids[2]])
  })

  it("eventsAfter returns writtenTs", async () => {
    const [late] = await insertEvents(sql, [trade({ token: addr(0xf1), blockNumber: "900" })], {
      writtenAt: T0 + 86_400,
    })
    try {
      const evs = await eventsAfter(sql, ids[0]!)
      expect(evs.find((e) => e.id === ids[1])!.writtenTs).toBe(T0 + 60)
      expect(evs.find((e) => e.id === late)!.writtenTs).toBe(T0 + 86_400)
    } finally {
      await sql`delete from indexer.events where id = ${late!}`
    }
  })

  it("reads confirmed events after a cursor, in id order", async () => {
    const evs = await eventsAfter(sql, ids[0]!)
    expect(evs.map((e) => e.p.type)).toEqual([
      "launchpad.trade",
      "launchpad.bond",
      "launchpad.launch",
      "launchpad.trade",
    ])
    expect(await maxEventId(sql)).toBe(ids[4])
  })

  it("reads a token's launch, trades up to an id, and bond", async () => {
    expect((await launchOf(sql, B))?.p.creator).toBe(C)
    expect((await tradesOf(sql, B, ids[4]!)).map((t) => t.p.soldBps)).toEqual([4000])
    expect((await tradesOf(sql, B)).length).toBe(2)
    expect((await bondOf(sql, A))?.p.type).toBe("launchpad.bond")
    expect(await bondOf(sql, B)).toBeNull()
    expect(await launchOf(sql, addr(0xdead))).toBeNull()
  })

  it("counts a creator's launches and bonds up to an id", async () => {
    expect(await creatorStats(sql, C, ids[3]!, "inkypump")).toEqual({
      launches: 2,
      bonded: 1,
      onLaunchpad: 2,
    })
    expect(await creatorStats(sql, C, ids[0]!, "sentrylauncher")).toEqual({
      launches: 1,
      bonded: 0,
      onLaunchpad: 0,
    })
  })

  it("lists hot, near-bonding and bonded tokens", async () => {
    expect(await hotNow(sql)).toEqual({
      window: "24h",
      rows: [
        { token: B, trades: 2 },
        { token: A, trades: 1 },
      ],
    })
    expect(await nearBonding(sql)).toEqual([{ token: B, soldBps: 4500 }])
    expect((await justBonded(sql)).map((b) => b.p.token)).toEqual([A])
    expect((await launchesOf(sql, [A, B])).get(B)?.creator).toBe(C)
    expect(await cursorBlock(sql)).toBe("105")
  })
})

describe("discovery windows", () => {
  const CUR = 1_000_000
  const DAY = 86_400
  const [H1, H2, N1, N2, N3, N4, N5] = [0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7].map(addr) as [
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
  ]
  const at = (token: Address, soldBps: number, blocksAgo: number) =>
    trade({ token, soldBps, blockNumber: String(CUR - blocksAgo) })
  const withDb = async (events: ReturnType<typeof trade>[], fn: (s: Sql) => Promise<void>) => {
    const own = await resetDb(inject("databaseUrl"))
    try {
      await insertEvents(own, events)
      await setCursorBlock(own, CUR)
      await fn(own)
    } finally {
      await own.end()
    }
  }

  it("ranks hot tokens by trades in the last 24h", async () => {
    await withDb(
      [at(H1, 2000, 10), at(H2, 2000, 20), at(H2, 2100, 30), at(H1, 2000, DAY + 5)],
      async (s) => {
        expect(await hotNow(s)).toEqual({
          window: "24h",
          rows: [
            { token: H2, trades: 2 },
            { token: H1, trades: 1 },
          ],
        })
      },
    )
  })

  it("falls back to 7 days when nothing traded in 24h, and to nothing after that", async () => {
    await withDb(
      [at(H1, 2000, DAY + 5), at(H1, 2100, DAY * 3), at(H2, 2000, DAY * 6)],
      async (s) => {
        expect(await hotNow(s)).toEqual({
          window: "7d",
          rows: [
            { token: H1, trades: 2 },
            { token: H2, trades: 1 },
          ],
        })
      },
    )
    await withDb([at(H1, 2000, DAY * 8)], async (s) => {
      expect(await hotNow(s)).toEqual({ window: "7d", rows: [] })
    })
  })

  it("ranks unbonded tokens traded in 7 days by latest progress, from 10% up", async () => {
    await withDb(
      [
        // N1: latest trade is 55% (an earlier 90% sell-off does not count).
        at(N1, 9000, DAY * 3),
        at(N1, 5500, 100),
        // N2: 12%, six days ago.
        at(N2, 1200, DAY * 6),
        // N3: exactly 10%.
        at(N3, 1000, 50),
        // N4: 9.99%, N5: 0%, and a token with no trade in 7 days.
        at(N4, 999, 50),
        at(N5, 0, 50),
        at(H1, 8000, DAY * 8),
        // H2 bonded.
        at(H2, 9900, 50),
      ],
      async (s) => {
        await insertEvents(s, [bond({ token: H2, blockNumber: String(CUR - 40) })])
        expect(await nearBonding(s)).toEqual([
          { token: N1, soldBps: 5500 },
          { token: N2, soldBps: 1200 },
          { token: N3, soldBps: 1000 },
        ])
      },
    )
  })
})

describe("schema versions", () => {
  it("tradesOf returns v1 and v2 rows in id order with athMarketCap set", async () => {
    const own = await resetDb(inject("databaseUrl"))
    try {
      const T = addr(0xa7)
      await insertEvents(own, [
        tradeV1({ token: T, marketCap: "100", soldBps: 1000 }),
        trade({ token: T, marketCap: "300", athMarketCap: "400", soldBps: 2000 }),
        tradeV1({ token: T, marketCap: "200", soldBps: 3000 }),
      ])
      const rows = await tradesOf(own, T)
      expect(rows.map((r) => [r.p.v, r.p.soldBps, r.p.athMarketCap])).toEqual([
        [2, 1000, "100"],
        [2, 2000, "400"],
        [2, 3000, "200"],
      ])
      const all = await eventsAfter(own, "0")
      expect(all.every((r) => r.p.v === 2)).toBe(true)
    } finally {
      await own.end()
    }
  })
})

describe("swaps", () => {
  const T = addr(0xa8)
  const DEV = addr(0xc8)
  let own: Sql
  let ids: string[] = []
  beforeAll(async () => {
    own = await resetDb(inject("databaseUrl"))
    ids = await insertEvents(own, [
      launch({ token: T, creator: DEV }),
      trade({ token: T, trader: DEV, blockTimestamp: T0 + 10, marketCap: "50" }),
      trade({ token: T, blockTimestamp: T0 + 20 }),
      swap({ token: T, blockTimestamp: T0 + 1000, marketCap: "70", athMarketCap: "90" }),
      swap({ token: T, trader: DEV, side: "sell", blockTimestamp: T0 + 1500 }),
      swap({ token: addr(0xa9), blockTimestamp: T0 + 1600 }),
      swap({ token: T, blockTimestamp: T0 + 1700, marketCap: "80", athMarketCap: "95" }),
      tradeV1({ token: addr(0xaa), blockTimestamp: T0 + 30, marketCap: "33" }),
      tradeV1({ token: addr(0xac), blockTimestamp: T0 + 30, marketCap: "50" }),
      tradeV1({ token: addr(0xac), blockTimestamp: T0 + 40, marketCap: "33" }),
    ])
  })
  afterAll(() => own.end())

  it("swapsOf returns only the window", async () => {
    const rows = await swapsOf(own, T, ids[4]!, T0 + 1100)
    expect(rows.map((r) => r.id)).toEqual([ids[4]])
    expect((await swapsOf(own, T, ids[6]!, T0)).map((r) => r.id)).toEqual([ids[3], ids[4], ids[6]])
  })

  it("devTradesOf returns only the creator's trades and swaps", async () => {
    const d = await devTradesOf(own, T, DEV, ids[6]!)
    expect(d.trades.map((r) => r.id)).toEqual([ids[1]])
    expect(d.swaps.map((r) => r.id)).toEqual([ids[4]])
    const early = await devTradesOf(own, T, DEV, ids[3]!)
    expect(early.swaps).toEqual([])
  })

  it("lastMarketOf reads the newest trade or swap", async () => {
    expect(await lastMarketOf(own, T)).toEqual({
      marketCap: 80n,
      quote: "0x0000000000000000000000000000000000000000",
      ath: 95n,
      atTs: T0 + 1700,
    })
    expect(await lastMarketOf(own, addr(0xaa))).toMatchObject({
      marketCap: 33n,
      ath: 33n,
      atTs: T0 + 30,
    })
    expect(await lastMarketOf(own, addr(0xdead))).toBeNull()
  })

  it("lastMarketOf takes a v1 token's ath from its highest market cap", async () => {
    expect(await lastMarketOf(own, addr(0xac))).toMatchObject({ marketCap: 33n, ath: 50n })
  })
})

describe("token launchpads", () => {
  it("lists each launched token with its launchpad, v1 rows included", async () => {
    const own = await resetDb(inject("databaseUrl"))
    try {
      await insertEvents(own, [
        launchV1({ token: addr(0xb1) }),
        launch({ token: addr(0xb2), launchpad: "tsunami" }),
        trade({ token: addr(0xb3) }),
      ])
      expect(new Map(await tokenLaunchpads(own))).toEqual(
        new Map([
          [addr(0xb1), "inkypump"],
          [addr(0xb2), "tsunami"],
        ]),
      )
    } finally {
      await own.end()
    }
  })
})

describe("real fixtures", () => {
  it("loads the bonded MIM history", async () => {
    await resetDb(inject("databaseUrl")).then((s) => s.end())
    const evs = loadFixture("bonded-mim")
    await insertEvents(sql, evs)
    const token = evs[0]!.token
    expect((await tradesOf(sql, token)).length).toBe(133)
    expect(await bondOf(sql, token)).not.toBeNull()
  })
})

describe("id ordering", () => {
  it("orders by numeric id, not by the id's text form", async () => {
    // ids 1..120 cross 9 to 10 and 99 to 100, where text order differs from numeric order.
    const own = await resetDb(inject("databaseUrl"))
    try {
      const T = addr(0xe1)
      const ids = await insertEvents(
        own,
        Array.from({ length: 120 }, (_, i) =>
          trade({ token: T, soldBps: 1000 + i, blockNumber: String(100 + i) }),
        ),
      )
      const first = await eventsAfter(own, "0", 100)
      expect(first.map((e) => e.id)).toEqual(ids.slice(0, 100))
      expect((await tradesOf(own, T)).map((t) => t.id)).toEqual(ids)
      expect((await tradesOf(own, T, ids[99]!)).map((t) => t.id)).toEqual(ids.slice(0, 100))
    } finally {
      await own.end()
    }
  })
})

describe("swap window", () => {
  it("swapsOf narrows the window by block, so it reads only recent blocks", async () => {
    const own2 = await resetDb(inject("databaseUrl"))
    try {
      const W = addr(0xab)
      const [far, near, ev] = await insertEvents(own2, [
        // Inside the time window but far below the block range: Ink makes one block per second, so a real swap
        // 100 s back is about 100 blocks back.
        swap({ token: W, blockNumber: "50", blockTimestamp: T0 + 1900 }),
        swap({ token: W, blockNumber: "99900", blockTimestamp: T0 + 1900 }),
        swap({ token: W, blockNumber: "100000", blockTimestamp: T0 + 2000 }),
      ])
      const rows = await swapsOf(own2, W, ev!, T0 + 1400)
      expect(rows.map((r) => r.id)).toEqual([near, ev])
      expect(rows.map((r) => r.id)).not.toContain(far)
    } finally {
      await own2.end()
    }
  })
})

describe("swap window edges", () => {
  it("swapsOf keeps a swap on both the time limit and the lowest block read", async () => {
    const own = await resetDb(inject("databaseUrl"))
    try {
      const W = addr(0xac)
      // A 600 s window reads from 10 × 600 + 100 blocks under the event's block.
      const [edge, ev] = await insertEvents(own, [
        swap({ token: W, blockNumber: "93900", blockTimestamp: T0 + 1400 }),
        swap({ token: W, blockNumber: "100000", blockTimestamp: T0 + 2000 }),
      ])
      expect((await swapsOf(own, W, ev!, T0 + 1400)).map((r) => r.id)).toEqual([edge, ev])
    } finally {
      await own.end()
    }
  })
})

describe("linkProjectsLike", () => {
  const X = "https://x.com/shared"
  const links = (twitter: string | null) => ({ telegram: null, twitter, website: null })
  const details = (token: Address, twitter: string): LaunchDetailsEvent => {
    const l = launch({ token })
    return {
      v: 2,
      type: "launchpad.details",
      chainId: 57073,
      launchpad: "inkypump",
      token,
      launchId: l.launchId,
      txHash: l.txHash,
      logIndex: 1,
      blockNumber: l.blockNumber,
      blockTimestamp: l.blockTimestamp,
      links: links(twitter),
      imageUrl: null,
    }
  }

  it("matches on each project's newest snapshot, its details links or its name", async () => {
    const own = await resetDb(inject("databaseUrl"))
    try {
      const [moved, listed, named, plain] = [addr(0x1a1), addr(0x1a2), addr(0x1a3), addr(0x1a4)]
      const ids = await insertEvents(own, [
        nftCollection({ contract: moved, links: { ...links(X), discord: null } }),
        nftCollection({ contract: moved, links: { ...links(null), discord: null } }),
        launch({ token: listed, name: "Listed" }),
        details(listed, X),
        launch({ token: named, name: " Same Name " }),
        launch({ token: plain, name: "Plain" }),
        launch({ token: addr(0x1a5), name: "same name" }),
      ])
      const found = async (uptoId: string) =>
        (await linkProjectsLike(own, addr(0x1a5), uptoId, ["%x.com/shared%"], "same name"))
          .map((p) => p.entity)
          .sort()
      expect(await found(ids.at(-1)!)).toEqual([listed, named])
      // Events on the id limit count.
      expect(await found(ids[0]!)).toEqual([moved])
      expect(await found(ids[3]!)).toEqual([listed])
      expect(await found(ids[2]!)).toEqual([])
    } finally {
      await own.end()
    }
  })
})

describe("latestSwapPerPool", () => {
  it("returns each pool's newest swap up to an id, and nothing from other tokens", async () => {
    const later = {
      ...HMU_SPLIT_WNVDAX,
      logIndex: 70,
      blockNumber: "56521440",
      marketCap: "30000000000000000000",
    }
    const ids = await insertEvents(sql, [
      HMU,
      HMU_SPLIT_WNVDAX,
      HMU_SPLIT_WAMZNX,
      later,
      swap({ token: addr(0xee), poolId: HMU_SPLIT_WNVDAX.poolId }),
    ])
    const all = await latestSwapPerPool(sql, HMU.token)
    expect(all.map((r) => r.id).sort()).toEqual([ids[2], ids[3]].sort())
    const upto = await latestSwapPerPool(sql, HMU.token, ids[2]!)
    expect(upto.map((r) => r.id).sort()).toEqual([ids[1], ids[2]].sort())
    expect(upto.find((r) => r.id === ids[1])!.p.poolId).toBe(HMU_SPLIT_WNVDAX.poolId)
    expect(await latestSwapPerPool(sql, addr(0xef))).toEqual([])
  })
})

describe("launches around a Sentry serial launcher", () => {
  const C = addr(0x5e)
  const around = async (events: Parameters<typeof insertEvents>[1]) => {
    const db = await resetDb(inject("databaseUrl"))
    try {
      const ids = await insertEvents(db, events)
      const marks = await launchesAround(db, 0, ids.at(-1)!)
      return { ids, seen: marks.map((m) => m.id) }
    } finally {
      await db.end()
    }
  }

  it("keeps a wallet's first 10 Sentry launches and leaves out the rest (synthetic)", async () => {
    const { ids, seen } = await around(sentryLaunches(13, C))
    expect(seen).toEqual(ids.slice(0, 10))
  })

  it("counts only Sentry launches toward the 10 (synthetic)", async () => {
    const hookit = Array.from({ length: 10 }, (_, i) =>
      launch({
        token: addr(0x500 + i),
        creator: C,
        launchpad: "hookit",
        name: `H${i}`,
        ticker: `H${i}`,
      }),
    )
    const { ids, seen } = await around([...hookit, sentryLaunch({ creator: C })])
    expect(seen).toEqual(ids)
  })

  it("keeps other launchpads' launches by a Sentry serial launcher (synthetic)", async () => {
    const { ids, seen } = await around([
      ...sentryLaunches(10, C),
      launch({ token: addr(0x500), creator: C, launchpad: "hookit" }),
    ])
    expect(seen).toEqual(ids)
  })
})

it("leaves duplicate Sentry launches out of the launches around an event (synthetic)", async () => {
  const db = await resetDb(inject("databaseUrl"))
  try {
    const l = (n: number, o = {}) =>
      sentryLaunch({
        token: addr(0x700 + n),
        creator: addr(0x7c),
        name: "Dup",
        ticker: `D${n}`,
        ...o,
      })
    const ids = await insertEvents(db, [l(1), l(2), l(3, { creator: addr(0x7d) })])
    const marks = await launchesAround(db, T0, ids.at(-1)!)
    expect(marks.map((m) => m.id)).toEqual([ids[0], ids[2]])
  } finally {
    await db.end()
  }
})
