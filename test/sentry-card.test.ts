import type { LaunchEvent } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import type { Card } from "../src/cards/card"
import type { Sql } from "../src/db"
import { launchOf } from "../src/history"
import { createNftState } from "../src/nft/state"
import { renderCard } from "../src/platforms/telegram/render"
import type { Prices } from "../src/prices"
import { rulesFor } from "../src/rules/index"
import { sharedLinkWarning } from "../src/shared-link"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, launch, NATIVE, nftCollection, swap, T0 } from "./helpers/events"
import { sentryLaunch, sentryLaunches } from "./helpers/sentrylauncher"

const prices: Prices = {
  usd: (q) => (q === NATIVE ? 2500 : null),
  symbol: (q) => (q === NATIVE ? "ETH" : "NVDAx"),
}
const C = addr(0xc1)
const TOKEN = addr(0xd1)
const eth = (n: number) => String(BigInt(Math.round(n * 1000)) * 10n ** 15n)
const rekt = (o: Partial<LaunchEvent> = {}) =>
  sentryLaunch({
    creator: C,
    name: "Rekt Ink",
    ticker: "REKT",
    feeBps: 1000,
    startMarketCap: eth(2),
    ...o,
  })

let sql: Sql
beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
})
afterAll(() => sql.end())

/** Inserts the events and returns the NEW TOKEN card of the last one. */
async function newCard(...events: Parameters<typeof insertEvents>[1]): Promise<Card> {
  const ids = await insertEvents(sql, events)
  const rows = await sql<{ p: LaunchEvent }[]>`
    select payload as p from indexer.events where id = ${ids.at(-1)!}`
  const [c] = await rulesFor(
    { id: ids.at(-1)!, p: rows[0]!.p },
    { sql, prices, log: () => {}, nft: createNftState(), now: () => T0 },
  )
  return c!.card as Card
}

/** A token of the creator's and one swap on it at market cap `mcap` ETH (synthetic). */
const traded = (n: number, mcap: number) => {
  // More than a day before the card's launch.
  const blockTimestamp = T0 - 90_000
  const l = sentryLaunch({ creator: C, token: addr(0x900 + n), name: `T${n}`, blockTimestamp })
  return [l, swap({ token: l.token, poolId: l.poolId!, athMarketCap: eth(mcap) })]
}

describe("Sentry rows", () => {
  it("shows the starting market cap, the fee, and the best market cap of earlier tokens (synthetic)", async () => {
    const card = await newCard(...traded(1, 0.332), ...traded(2, 0.1), rekt())
    expect(card.rows).toEqual([
      ["pair", "REKT/ETH"],
      ["mcap", "$5.0K"],
      ["fee", "10% per trade"],
      ["dev", "3 launches | best $830" + " mcap"],
    ])
  })

  it.each([
    [undefined, undefined],
    [null, undefined],
    [100, undefined],
    [101, "1.01% per trade"],
    [150, "1.5% per trade"],
  ])("shows a fee of %s bps only above 100 (synthetic)", async (feeBps, row) => {
    const card = await newCard(rekt({ feeBps }))
    expect(card.rows.find(([l]) => l === "fee")?.[1]).toBe(row)
  })

  it("leaves out mcap and best without data (synthetic)", async () => {
    const other = sentryLaunch({ creator: C, token: addr(0x901), name: "Other" })
    const card = await newCard(other, rekt({ startMarketCap: undefined }))
    expect(card.rows.map(([l]) => l)).toEqual(["pair", "fee", "dev"])
    expect(card.rows.at(-1)).toEqual(["dev", "2 launches"])
  })

  it("adds none of them on another launchpad (synthetic)", async () => {
    const card = await newCard(
      ...traded(1, 1),
      launch({ creator: C, launchpad: "tsunami", feeBps: 1000, startMarketCap: eth(2) }),
    )
    expect(card.rows.map(([l]) => l)).toEqual(["pair", "bonds at", "dev"])
  })
})

describe("warnings", () => {
  it.each([
    [1, []],
    [2, ["⚠ SERIAL CREATOR: 3 launches"]],
  ])(
    "names a serial creator from the 3rd launch, after %s earlier ones (synthetic)",
    async (n, warnings) => {
      const earlier = sentryLaunches(n, C).map((l, i) => ({ ...l, name: `T${i}` }))
      const card = await newCard(...earlier, rekt())
      expect(card.warnings ?? []).toEqual(warnings)
    },
  )

  it.each([
    [0, undefined],
    [1, "⚠ 1 earlier token named Rekt Ink"],
    [9, "⚠ 9 earlier tokens named Rekt Ink"],
  ])(
    "counts %s earlier tokens with the same name on any launchpad (synthetic)",
    async (n, line) => {
      const earlier = Array.from({ length: n }, (_, i) =>
        launch({
          token: addr(0x700 + i),
          creator: addr(0x600 + i),
          launchpad: "tsunami",
          name: i % 2 ? " REKT ink " : "rekt Ink",
        }),
      )
      const card = await newCard(...earlier, launch({ token: addr(0x800), name: "Rekt" }), rekt())
      expect(card.warnings?.[0]).toBe(line)
    },
  )

  it("orders serial creator, shared name, then the name count, and renders them bold above the CA (synthetic)", async () => {
    const [a, b] = sentryLaunches(2, C).map((l, i) => ({ ...l, name: `T${i}` }))
    const card = await newCard(
      nftCollection({ contract: addr(0x25aa), name: "Rekt Ink" }),
      launch({ token: addr(0x700), creator: addr(0x600), name: "Rekt Ink" }),
      a!,
      b!,
      rekt(),
    )
    expect(card.warnings).toEqual([
      "⚠ SERIAL CREATOR: 3 launches",
      "⚠ SAME NAME AS: Rekt Ink (NFT, 0x0000…25aa)",
      "⚠ 1 earlier token named Rekt Ink",
    ])
    expect(renderCard(card)).toContain(
      `<code>dev      3 launches</code>\n\n<b>⚠ SERIAL CREATOR: 3 launches</b>\n<b>⚠ SAME NAME AS: Rekt Ink (NFT, 0x0000…25aa)</b>\n<b>⚠ 1 earlier token named Rekt Ink</b>\n\nCA   <code>${TOKEN}</code>`,
    )
  })

  it("escapes a creator-written name in a warning (synthetic)", async () => {
    const card = await newCard(
      launch({ token: addr(0x700), creator: addr(0x600), name: "<b>&" }),
      rekt({ name: "<b>&" }),
    )
    expect(renderCard(card)).toContain("<b>⚠ 1 earlier token named &lt;b&gt;&amp;</b>")
  })

  it("renders a card queued with the old shared row (synthetic)", () => {
    const card = {
      title: "NEW TOKEN",
      ticker: "A",
      name: "A",
      launchpad: "Sentry",
      rows: [["⚠ shared", "X also used by B (token, 0x0000…0001)"]],
      links: [],
      token: TOKEN,
    } as unknown as Card
    expect(renderCard(card)).toContain("<code>⚠ shared X also used by B")
  })
})

const details = (token = TOKEN, o: Record<string, unknown> = {}) =>
  ({
    v: 2,
    type: "launchpad.details",
    chainId: 57073,
    launchpad: "sentrylauncher",
    token,
    txHash: `launchpad:details:${token}`,
    logIndex: 0,
    blockNumber: "5000",
    blockTimestamp: T0 + 60,
    imageUrl: "https://img.example/rekt.png",
    links: { twitter: "https://x.com/rektink", website: null, telegram: null },
    ...o,
  }) as never

describe("late details", () => {
  it("gives the stored launch the logo and links (synthetic)", async () => {
    await insertEvents(sql, [rekt({ imageUrl: null }), details()])
    const l = await launchOf(sql, TOKEN)
    expect(l!.p.imageUrl).toBe("https://img.example/rekt.png")
    expect(l!.p.links.twitter).toBe("https://x.com/rektink")
  })

  it("keeps the launch's logo when the details have none (synthetic)", async () => {
    await insertEvents(sql, [rekt(), details(TOKEN, { imageUrl: null })])
    expect((await launchOf(sql, TOKEN))!.p.imageUrl).toBe(rekt().imageUrl)
  })

  it("compares links listed late, on this token and on earlier ones (synthetic)", async () => {
    const first = addr(0x700)
    const ids = await insertEvents(sql, [
      rekt({ token: first, name: "First" }),
      details(first),
      rekt({ creator: addr(0x600) }),
      details(),
    ])
    expect(await sharedLinkWarning(sql, TOKEN, ids[2]!)).toBeNull()
    expect(await sharedLinkWarning(sql, TOKEN, ids[3]!)).toBe(
      "⚠ SAME X AS: First (token, 0x0000…0700)",
    )
  })
})
