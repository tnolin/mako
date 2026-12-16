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

// Two collections and a token that use one X account, in the order the indexer recorded such a case: the later
// collection is seen first and puts the X URL in its website field, the origin collection gets the X link afterwards.
const LATER = addr(0xaa01)
const ORIGIN = addr(0xaa02)
const TOKEN = addr(0xaa03)
const X = "https://x.com/ClubOrigin_"
const none = { twitter: null, website: null, discord: null }
const laterCol = (o: Partial<NftCollectionEvent> = {}) =>
  nftCollection({
    contract: LATER,
    name: "Later Club",
    slug: "later-club",
    links: { ...none, website: X },
    ...o,
  })
const originCol = (o: Partial<NftCollectionEvent> = {}) =>
  nftCollection({
    contract: ORIGIN,
    name: "ORIGIN_",
    slug: "origin-",
    links: { twitter: "ClubOrigin_", website: "https://origin.club", discord: null },
    ...o,
  })
const tokenLaunch = (
  links: { twitter: string | null; website: string | null } = { twitter: X, website: null },
) =>
  launch({
    token: TOKEN,
    launchpad: "tsunami",
    name: "ORIGIN_",
    ticker: "TOKEN",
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
    "https://x.com/ClubOrigin_",
    "https://twitter.com/ClubOrigin_",
    "http://www.twitter.com/cluborigin_/",
    "https://x.com/ClubOrigin_/status/1850000000000000000",
    "https://mobile.twitter.com/ClubOrigin_?s=20",
    "x.com/ClubOrigin_",
    "@cluborigin_",
    "ClubOrigin_",
  ])("reads the handle from %s", (v) => {
    expect(xHandle(v, "twitter")).toBe("cluborigin_")
  })

  it("reads an X URL in the website field as the X, but not a bare word", () => {
    expect(xHandle("https://x.com/ClubOrigin_", "website")).toBe("cluborigin_")
    expect(xHandle("later-club", "website")).toBeNull()
  })

  it("has no handle for X pages that name no account", () => {
    expect(xHandle("https://x.com/i/communities/1234", "twitter")).toBeNull()
    expect(xHandle("https://x.com/intent/follow?screen_name=a", "twitter")).toBeNull()
    expect(xHandle("https://example.com/ClubOrigin_", "twitter")).toBeNull()
    expect(xHandle(null, "twitter")).toBeNull()
  })

  it("reduces a website to a lowercase host without www, and ignores X, launchpad and marketplace hosts", () => {
    expect(siteHost("https://www.Origin.Club/about")).toBe("origin.club")
    expect(siteHost("origin.club")).toBe("origin.club")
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
  it("names the origin collection by its X on a NEW TOKEN card, not the filtered collection that uses the same X", async () => {
    const ids = await put(
      laterCol({ verdict: "real" }),
      originCol({ links: none }),
      laterCol({ verdict: "filtered", blockTimestamp: T0 + 10 }),
      originCol(),
      tokenLaunch(),
    )
    expect(await sharedLinkRow(sql, TOKEN, ids[4]!)).toEqual([
      "⚠ shared",
      "X also used by ORIGIN_ (NFT, 0x0000…aa02)",
    ])
  })

  it("gives the origin collection no row when the only other project sharing its X is filtered", async () => {
    const ids = await put(laterCol({ verdict: "filtered" }), originCol())
    expect(await sharedLinkRow(sql, ORIGIN, ids[1]!)).toBeNull()
  })

  // Only earlier projects are compared, so the first project seen keeps no shared-link row even when a later one shares its X.
  it("gives the project seen first no row, though a later one shares its X: a project is compared only with earlier ones", async () => {
    const ids = await put(laterCol({ verdict: "real" }), originCol())
    expect(await sharedLinkRow(sql, LATER, ids[0]!)).toBeNull()
  })

  it("never names a filtered collection", async () => {
    const ids = await put(laterCol({ verdict: "filtered" }), tokenLaunch())
    expect(await sharedLinkRow(sql, TOKEN, ids[1]!)).toBeNull()
  })

  it("names the earlier collection sharing the X", async () => {
    const ids = await put(originCol(), laterCol({ verdict: "real" }))
    expect(await sharedLinkRow(sql, LATER, ids[1]!)).toEqual([
      "⚠ shared",
      "X also used by ORIGIN_ (NFT, 0x0000…aa02)",
    ])
  })

  it("names a token that shares the X", async () => {
    const other = addr(0xe1)
    const ids = await put(
      launch({
        token: other,
        name: "Earlier",
        ticker: "ERL",
        links: { telegram: null, twitter: "@ClubOrigin_", website: null },
      }),
      launch({
        token: TOKEN,
        launchpad: "tsunami",
        name: "Later",
        ticker: "LTR",
        links: { telegram: null, twitter: X, website: null },
      }),
    )
    expect(await sharedLinkRow(sql, TOKEN, ids[1]!)).toEqual([
      "⚠ shared",
      "X also used by Earlier (token, 0x0000…00e1)",
    ])
  })

  it("matches the X across twitter.com URLs, @handles and status URLs", async () => {
    for (const twitter of [
      "https://twitter.com/ClubOrigin_",
      "@cluborigin_",
      "https://x.com/ClubOrigin_/status/1850000000000000000",
    ]) {
      await sql.end()
      sql = await resetDb(inject("databaseUrl"))
      const ids = await put(originCol(), tokenLaunch({ twitter, website: null }))
      expect(await sharedLinkRow(sql, TOKEN, ids[1]!)).toEqual([
        "⚠ shared",
        "X also used by ORIGIN_ (NFT, 0x0000…aa02)",
      ])
    }
  })

  it("matches an X URL in the website field", async () => {
    const ids = await put(originCol(), tokenLaunch({ twitter: null, website: X }))
    expect((await sharedLinkRow(sql, TOKEN, ids[1]!))?.[1]).toMatch(/^X also used by/)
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
      token: TOKEN,
      name: "Tok",
      links: { telegram: null, twitter: "https://x.com/InkChain", website: null },
    })
    const ids = await put(common(1), common(2), token)
    expect(await sharedLinkRow(sql, TOKEN, ids[2]!)).not.toBeNull()
    await sql.end()
    sql = await resetDb(inject("databaseUrl"))
    const ids3 = await put(common(1), common(2), common(3), token)
    expect(await sharedLinkRow(sql, TOKEN, ids3[3]!)).toBeNull()
  })

  it("matches by website host, without www and in any case", async () => {
    const ids = await put(
      originCol({ links: { ...none, website: "https://origin.club" } }),
      tokenLaunch({ twitter: null, website: "http://WWW.Origin.Club/mint" }),
    )
    expect(await sharedLinkRow(sql, TOKEN, ids[1]!)).toEqual([
      "⚠ shared",
      "website also used by ORIGIN_ (NFT, 0x0000…aa02)",
    ])
  })

  it("makes no row for a host used by 3 other projects", async () => {
    const site = (n: number) =>
      nftCollection({
        contract: addr(0xb0 + n),
        name: `Site ${n}`,
        links: { ...none, website: "https://links.example/x" },
      })
    const ids = await put(
      site(1),
      site(2),
      site(3),
      tokenLaunch({ twitter: null, website: "https://links.example/y" }),
    )
    expect(await sharedLinkRow(sql, TOKEN, ids[3]!)).toBeNull()
  })

  it("never counts a launchpad's own site", async () => {
    const ids = await put(
      originCol({ links: { ...none, website: "https://tsunami.trade" } }),
      launch({
        token: TOKEN,
        name: "Unrelated",
        links: { telegram: null, twitter: null, website: "https://tsunami.trade" },
      }),
    )
    expect(await sharedLinkRow(sql, TOKEN, ids[1]!)).toBeNull()
  })

  it("matches a token's name against an NFT collection's, case-insensitively and trimmed", async () => {
    const ids = await put(
      originCol({ links: none }),
      launch({
        token: TOKEN,
        name: "  origin_ ",
        links: { telegram: null, twitter: null, website: null },
      }),
    )
    expect(await sharedLinkRow(sql, TOKEN, ids[1]!)).toEqual([
      "⚠ shared",
      "name also used by ORIGIN_ (NFT, 0x0000…aa02)",
    ])
  })

  it("makes no row when a token's name matches another token's", async () => {
    const none3 = { telegram: null, twitter: null, website: null }
    const ids = await put(
      launch({ token: addr(0xe1), name: "ORIGIN_", links: none3 }),
      launch({ token: TOKEN, name: "origin_", links: none3 }),
    )
    expect(await sharedLinkRow(sql, TOKEN, ids[1]!)).toBeNull()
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

  it("names the earliest match, whatever the addresses order", async () => {
    const ids = await put(
      nftCollection({ contract: addr(0xd9), name: "First", links: { ...none, twitter: "samex" } }),
      nftCollection({ contract: addr(0xd1), name: "Second", links: { ...none, twitter: "samex" } }),
      nftCollection({ contract: addr(0xd5), name: "Third", links: { ...none, twitter: "samex" } }),
    )
    expect((await sharedLinkRow(sql, addr(0xd5), ids[2]!))?.[1]).toBe(
      "X also used by First (NFT, 0x0000…00d9)",
    )
  })

  it("never counts link-page and social hosts, which many projects share", async () => {
    for (const site of [
      "https://linktr.ee/a",
      "https://github.com/a",
      "https://www.chimeras.ink/c/a",
    ]) {
      await sql.end()
      sql = await resetDb(inject("databaseUrl"))
      const ids = await put(
        originCol({ links: { ...none, website: site } }),
        launch({
          token: TOKEN,
          name: "Unrelated",
          links: { telegram: null, twitter: null, website: site },
        }),
      )
      expect(await sharedLinkRow(sql, TOKEN, ids[1]!)).toBeNull()
    }
  })

  it("ignores unconfirmed events", async () => {
    await insertEvents(sql, [originCol()], { confirmed: false })
    const ids = await put(tokenLaunch())
    expect(await sharedLinkRow(sql, TOKEN, ids[0]!)).toBeNull()
  })

  it("gives the project seen first no row on a later event of its own either (accepted limit)", async () => {
    const ids = await put(laterCol({ verdict: "real" }), originCol(), laterCol({ verdict: "real" }))
    expect(await sharedLinkRow(sql, LATER, ids[2]!)).toBeNull()
  })

  it("ignores events after the card's own", async () => {
    const ids = await put(tokenLaunch(), originCol())
    expect(await sharedLinkRow(sql, TOKEN, ids[0]!)).toBeNull()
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
    await put(originCol(), tokenLaunch())
    const evs = await eventsAfter(sql, "0")
    const [c] = await rulesFor(evs.at(-1)!, ctx())
    expect(c!.alert).toBe("new")
    expect(rowsOf(c!).at(-1)).toEqual(["⚠ shared", "X also used by ORIGIN_ (NFT, 0x0000…aa02)"])
    expect((c!.card as { links: { label: string; url: string }[] }).links).toEqual([
      { label: "X", url: X },
    ])
  })

  it("adds the row to UPCOMING MINT of a collection that uses an earlier project's X", async () => {
    const copy = addr(0xee)
    await put(
      originCol(),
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
      "X also used by ORIGIN_ (NFT, 0x0000…aa02)",
    ])
  })

  it("adds no row to a card with no match", async () => {
    await put(tokenLaunch())
    const [c] = await rulesFor((await eventsAfter(sql, "0")).at(-1)!, ctx())
    expect(rowsOf(c!).some(([l]) => l === "⚠ shared")).toBe(false)
  })
})
