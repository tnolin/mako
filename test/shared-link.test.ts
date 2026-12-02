import type { NftCollectionEvent } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, inject, it } from "vitest"
import type { Sql } from "../src/db"
import { eventsAfter } from "../src/history"
import type { NftAlertCard } from "../src/nft/card"
import { createNftState } from "../src/nft/state"
import { type Candidate, rulesFor } from "../src/rules/index"
import { SHARED_LINK_COMMON_MIN, sharedLinkRow, siteHost, xHandle } from "../src/shared-link"
import { insertEvents, resetDb } from "./helpers/db"
import { addr, launch, nftCollection, nftDrop, T0 } from "./helpers/events"

// The THINKERS_ case as the indexer recorded it: the OpenSea drop that borrowed the X (and was later marked
// filtered) was seen before the real collection, which got its X link afterwards.
const FAKE = "0xe138da0a565e7d7ac7401ea2a79e1464491aac10"
const REAL = "0xf0eb4d1ee2278b0874fb68af83e6443c04af7300"
const THINK = "0x79c81eeea641d251152ecbe7bfd79b949c1d89a5"
const X = "https://x.com/ThinkersClub_"
const none = { twitter: null, website: null, discord: null }
const fakeCol = (o: Partial<NftCollectionEvent> = {}) =>
  nftCollection({
    contract: FAKE,
    name: "Thinkers",
    slug: "thinkers",
    links: { ...none, website: X },
    ...o,
  })
const realCol = (o: Partial<NftCollectionEvent> = {}) =>
  nftCollection({
    contract: REAL,
    name: "THINKERS_",
    slug: "thinkers-",
    links: { twitter: "ThinkersClub_", website: "https://thinkers.club", discord: null },
    ...o,
  })
const thinkLaunch = (
  links: { twitter: string | null; website: string | null } = { twitter: X, website: null },
) =>
  launch({
    token: THINK,
    launchpad: "tsunami",
    name: "THINKERS_",
    ticker: "THINK",
    links: { telegram: null, ...links },
  })

let sql: Sql
beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(inject("databaseUrl"))
})
afterAll(() => sql.end())

/** Inserts the events and returns their ids, in order. */
const put = (...events: Parameters<typeof insertEvents>[1]) => insertEvents(sql, events)

describe("link reading", () => {
  it.each([
    "https://x.com/ThinkersClub_",
    "https://twitter.com/ThinkersClub_",
    "http://www.twitter.com/thinkersclub_/",
    "https://x.com/ThinkersClub_/status/1850000000000000000",
    "https://mobile.twitter.com/ThinkersClub_?s=20",
    "x.com/ThinkersClub_",
    "@thinkersclub_",
    "ThinkersClub_",
  ])("reads the handle from %s", (v) => {
    expect(xHandle(v, "twitter")).toBe("thinkersclub_")
  })

  it("reads an X URL in the website field as the X, but not a bare word", () => {
    expect(xHandle("https://x.com/ThinkersClub_", "website")).toBe("thinkersclub_")
    expect(xHandle("thinkers", "website")).toBeNull()
  })

  it("has no handle for X pages that name no account", () => {
    expect(xHandle("https://x.com/i/communities/1234", "twitter")).toBeNull()
    expect(xHandle("https://x.com/intent/follow?screen_name=a", "twitter")).toBeNull()
    expect(xHandle("https://example.com/ThinkersClub_", "twitter")).toBeNull()
    expect(xHandle(null, "twitter")).toBeNull()
  })

  it("reduces a website to a lowercase host without www, and ignores X, launchpad and marketplace hosts", () => {
    expect(siteHost("https://www.Thinkers.Club/about")).toBe("thinkers.club")
    expect(siteHost("thinkers.club")).toBe("thinkers.club")
    for (const h of [
      "https://x.com/a",
      "https://www.hookit.fun",
      "https://tsunami.trade/t/1",
      "https://opensea.io/x",
    ])
      expect(siteHost(h)).toBeNull()
    expect(siteHost("not a url")).toBeNull()
  })
})

describe("shared link row", () => {
  it("NEW TOKEN THINK names the real THINKERS_ collection by its X; the filtered copy is not named", async () => {
    const ids = await put(
      fakeCol({ verdict: "real" }),
      realCol({ links: none }),
      fakeCol({ verdict: "filtered", blockTimestamp: T0 + 10 }),
      realCol(),
      thinkLaunch(),
    )
    expect(await sharedLinkRow(sql, THINK, ids[4]!)).toEqual([
      "⚠ shared",
      "X also used by THINKERS_ (NFT, 0xf0eb…7300)",
    ])
  })

  it("gives the real collection no row: the copy sharing its X is filtered", async () => {
    const ids = await put(fakeCol({ verdict: "filtered" }), realCol())
    expect(await sharedLinkRow(sql, REAL, ids[1]!)).toBeNull()
  })

  it("gives the first-seen copy no row even though the real collection came later (accepted limit)", async () => {
    const ids = await put(fakeCol({ verdict: "real" }), realCol())
    expect(await sharedLinkRow(sql, FAKE, ids[0]!)).toBeNull()
  })

  it("never names a filtered collection", async () => {
    const ids = await put(fakeCol({ verdict: "filtered" }), thinkLaunch())
    expect(await sharedLinkRow(sql, THINK, ids[1]!)).toBeNull()
  })

  it("names the collection sharing the X when the copy came second", async () => {
    const ids = await put(realCol(), fakeCol({ verdict: "real" }))
    expect(await sharedLinkRow(sql, FAKE, ids[1]!)).toEqual([
      "⚠ shared",
      "X also used by THINKERS_ (NFT, 0xf0eb…7300)",
    ])
  })

  it("names a token that shares the X", async () => {
    const other = addr(0xe1)
    const ids = await put(
      launch({
        token: other,
        name: "Earlier",
        ticker: "ERL",
        links: { telegram: null, twitter: "@ThinkersClub_", website: null },
      }),
      launch({
        token: THINK,
        launchpad: "tsunami",
        name: "Later",
        ticker: "LTR",
        links: { telegram: null, twitter: X, website: null },
      }),
    )
    expect(await sharedLinkRow(sql, THINK, ids[1]!)).toEqual([
      "⚠ shared",
      "X also used by Earlier (token, 0x0000…00e1)",
    ])
  })

  it("matches the X across twitter.com URLs, @handles and status URLs", async () => {
    for (const twitter of [
      "https://twitter.com/ThinkersClub_",
      "@thinkersclub_",
      "https://x.com/ThinkersClub_/status/1850000000000000000",
    ]) {
      await sql.end()
      sql = await resetDb(inject("databaseUrl"))
      const ids = await put(realCol(), thinkLaunch({ twitter, website: null }))
      expect(await sharedLinkRow(sql, THINK, ids[1]!)).toEqual([
        "⚠ shared",
        "X also used by THINKERS_ (NFT, 0xf0eb…7300)",
      ])
    }
  })

  it("matches an X URL in the website field", async () => {
    const ids = await put(realCol(), thinkLaunch({ twitter: null, website: X }))
    expect((await sharedLinkRow(sql, THINK, ids[1]!))?.[1]).toMatch(/^X also used by/)
  })

  it("makes no row for a handle already used by 3 other projects", async () => {
    expect(SHARED_LINK_COMMON_MIN).toBe(3)
    const common = (n: number) =>
      nftCollection({
        contract: addr(0xa0 + n),
        name: `Project ${n}`,
        links: { ...none, twitter: "InkChain" },
      })
    const token = launch({
      token: THINK,
      name: "Tok",
      links: { telegram: null, twitter: "https://x.com/InkChain", website: null },
    })
    const ids = await put(common(1), common(2), token)
    expect(await sharedLinkRow(sql, THINK, ids[2]!)).not.toBeNull()
    await sql.end()
    sql = await resetDb(inject("databaseUrl"))
    const ids3 = await put(common(1), common(2), common(3), token)
    expect(await sharedLinkRow(sql, THINK, ids3[3]!)).toBeNull()
  })

  it("matches by website host, without www and in any case", async () => {
    const ids = await put(
      realCol({ links: { ...none, website: "https://thinkers.club" } }),
      thinkLaunch({ twitter: null, website: "http://WWW.Thinkers.Club/mint" }),
    )
    expect(await sharedLinkRow(sql, THINK, ids[1]!)).toEqual([
      "⚠ shared",
      "website also used by THINKERS_ (NFT, 0xf0eb…7300)",
    ])
  })

  it("makes no row for a host used by 3 other projects", async () => {
    const site = (n: number) =>
      nftCollection({
        contract: addr(0xb0 + n),
        name: `Site ${n}`,
        links: { ...none, website: "https://linktr.ee/x" },
      })
    const ids = await put(
      site(1),
      site(2),
      site(3),
      thinkLaunch({ twitter: null, website: "https://linktr.ee/y" }),
    )
    expect(await sharedLinkRow(sql, THINK, ids[3]!)).toBeNull()
  })

  it("never counts a launchpad's own site", async () => {
    const ids = await put(
      realCol({ links: { ...none, website: "https://tsunami.trade" } }),
      launch({
        token: THINK,
        name: "Unrelated",
        links: { telegram: null, twitter: null, website: "https://tsunami.trade" },
      }),
    )
    expect(await sharedLinkRow(sql, THINK, ids[1]!)).toBeNull()
  })

  it("matches a token's name against an NFT collection's, case-insensitively and trimmed", async () => {
    const ids = await put(
      realCol({ links: none }),
      launch({
        token: THINK,
        name: "  thinkers_ ",
        links: { telegram: null, twitter: null, website: null },
      }),
    )
    expect(await sharedLinkRow(sql, THINK, ids[1]!)).toEqual([
      "⚠ shared",
      "name also used by THINKERS_ (NFT, 0xf0eb…7300)",
    ])
  })

  it("makes no row when a token's name matches another token's", async () => {
    const none3 = { telegram: null, twitter: null, website: null }
    const ids = await put(
      launch({ token: addr(0xe1), name: "THINKERS_", links: none3 }),
      launch({ token: THINK, name: "thinkers_", links: none3 }),
    )
    expect(await sharedLinkRow(sql, THINK, ids[1]!)).toBeNull()
  })

  it("makes no row for a name used by 3 other collections", async () => {
    const col = (n: number) =>
      nftCollection({ contract: addr(0xc0 + n), name: "Ink Cats", links: none })
    const ids = await put(
      col(1),
      col(2),
      col(3),
      nftCollection({ contract: addr(0xc9), name: "ink cats", links: none }),
    )
    expect(await sharedLinkRow(sql, addr(0xc9), ids[3]!)).toBeNull()
  })

  it("prefers the X over the website over the name", async () => {
    const ids = await put(
      nftCollection({
        contract: addr(0xd0),
        name: "Other",
        links: { twitter: "samex", website: "https://same.example", discord: null },
      }),
      nftCollection({
        contract: addr(0xd1),
        name: "Named",
        links: { twitter: null, website: "https://same.example", discord: null },
      }),
      nftCollection({
        contract: addr(0xd2),
        name: "Named",
        links: { twitter: null, website: null, discord: null },
      }),
      nftCollection({
        contract: addr(0xd3),
        name: "Named",
        links: { twitter: "samex", website: "https://same.example", discord: null },
      }),
    )
    expect((await sharedLinkRow(sql, addr(0xd3), ids[3]!))?.[1]).toBe(
      "X also used by Other (NFT, 0x0000…00d0)",
    )
    expect((await sharedLinkRow(sql, addr(0xd1), ids[1]!))?.[1]).toBe(
      "website also used by Other (NFT, 0x0000…00d0)",
    )
    expect((await sharedLinkRow(sql, addr(0xd2), ids[2]!))?.[1]).toBe(
      "name also used by Named (NFT, 0x0000…00d1)",
    )
  })

  it("names the earliest match", async () => {
    const ids = await put(
      nftCollection({ contract: addr(0xd0), name: "First", links: { ...none, twitter: "samex" } }),
      nftCollection({ contract: addr(0xd1), name: "Second", links: { ...none, twitter: "samex" } }),
      nftCollection({ contract: addr(0xd2), name: "Third", links: { ...none, twitter: "samex" } }),
    )
    expect((await sharedLinkRow(sql, addr(0xd2), ids[2]!))?.[1]).toBe(
      "X also used by First (NFT, 0x0000…00d0)",
    )
  })

  it("gives the first-seen copy no row on a later event of its own either (accepted limit)", async () => {
    const ids = await put(fakeCol({ verdict: "real" }), realCol(), fakeCol({ verdict: "real" }))
    expect(await sharedLinkRow(sql, FAKE, ids[2]!)).toBeNull()
  })

  it("ignores events after the card's own", async () => {
    const ids = await put(thinkLaunch(), realCol())
    expect(await sharedLinkRow(sql, THINK, ids[0]!)).toBeNull()
  })
})

describe("on the cards", () => {
  const ctx = (nft = createNftState()) => ({
    sql,
    prices: { usd: () => null, symbol: () => "ETH" },
    log: () => {},
    nft,
    now: () => T0,
  })
  const rowsOf = (c: Candidate) => (c.card as { rows: [string, string][] }).rows

  it("adds the row to NEW TOKEN and keeps the creator's X link", async () => {
    await put(realCol(), thinkLaunch())
    const evs = await eventsAfter(sql, "0")
    const [c] = await rulesFor(evs.at(-1)!, ctx())
    expect(c!.alert).toBe("new")
    expect(rowsOf(c!).at(-1)).toEqual(["⚠ shared", "X also used by THINKERS_ (NFT, 0xf0eb…7300)"])
    expect((c!.card as { links: { label: string; url: string }[] }).links).toEqual([
      { label: "X", url: X },
    ])
  })

  it("adds the row to UPCOMING MINT of a collection that borrows an earlier project's X", async () => {
    const copy = addr(0xee)
    await put(
      realCol(),
      nftCollection({ contract: copy, name: "Copy", slug: "copy", links: { ...none, website: X } }),
      nftDrop({ contract: copy, slug: "copy" }),
    )
    const nft = createNftState()
    let out: Candidate[] = []
    for (const ev of await eventsAfter(sql, "0")) {
      const prev = nft.apply(ev as never)
      out = await rulesFor(ev, ctx(nft), prev as never)
    }
    const up = out.find((c) => c.alert === "upcoming")!
    expect((up.card as NftAlertCard).rows.at(-1)).toEqual([
      "⚠ shared",
      "X also used by THINKERS_ (NFT, 0xf0eb…7300)",
    ])
  })

  it("adds no row to a card with no match", async () => {
    await put(thinkLaunch())
    const [c] = await rulesFor((await eventsAfter(sql, "0")).at(-1)!, ctx())
    expect(rowsOf(c!).some(([l]) => l === "⚠ shared")).toBe(false)
  })
})
