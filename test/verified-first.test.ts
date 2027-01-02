import type { NftEvent } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { initCursor, pollOnce } from "../src/delivery/poller"
import type { Row } from "../src/history"
import { matchCollection } from "../src/nft/match"
import { auctionRules } from "../src/nft/rules/auction"
import { marketRules } from "../src/nft/rules/market"
import { mintRules } from "../src/nft/rules/mint"
import { createNftState, isFiltered, isReal, loadNftState } from "../src/nft/state"
import { sharedLinkWarning } from "../src/shared-link"
import { nftsChart } from "../src/stats/market"
import { decodeButton } from "../src/stats/parse"
import { BLOCK_EPOCH, runner } from "../src/stats/queries"
import { syncVerified } from "../src/verified"
import { addUser, listDeliveries } from "./helpers/bot"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { fakeDex } from "./helpers/dex"
import {
  addr,
  launch,
  nftAuction,
  nftCollection,
  nftDrop,
  nftListing,
  nftMint,
  nftSale,
  nftStats,
  T0,
} from "./helpers/events"
import { OPERATOR, prices, upcomingBot } from "./helpers/upcoming"

const ONE = addr(0xd1)
const TWO = addr(0xd2)
const THREE = addr(0xd3)
const NFT_ONE = addr(0xe1)
const NFT_TWO = addr(0xe2)
const NFT_THREE = addr(0xe3)
/** A token and a collection that share a name, and no other. */
const BOTH_TOKEN = addr(0xd9)
const BOTH_NFT = addr(0xe9)

let sql: Sql
let h: Awaited<ReturnType<typeof upcomingBot>>["h"]

const verify = (kind: "token" | "nft", address: string) =>
  sql`insert into bot.verified (kind, address) values (${kind}, ${address})`

async function boot() {
  const now = Math.floor(Date.now() / 1000) - 3600
  const ids = await insertEvents(sql, [
    launch({ token: ONE, name: "Siphons", ticker: "SIPHON" }),
    launch({ token: TWO, name: "Siphons", ticker: "SIPHON" }),
    launch({ token: THREE, name: "Siphons", ticker: "SIPHON" }),
    launch({ token: BOTH_TOKEN, name: "Marlin", ticker: "MRLN" }),
    ...[NFT_ONE, NFT_TWO, NFT_THREE].flatMap((contract, i) => [
      nftCollection({ contract, name: "Hornet", slug: `hornet-${i + 1}` }),
      nftStats({ contract, owners: 900 - i }),
      nftSale({ contract, blockTimestamp: now, blockNumber: String(now - BLOCK_EPOCH) }),
    ]),
    nftCollection({ contract: BOTH_NFT, name: "Marlin", slug: "marlin-club" }),
    nftStats({ contract: BOTH_NFT }),
  ])
  const state = await loadNftState(sql, ids.at(-1)!)
  ;({ h } = await upcomingBot(sql, {
    nft: () => state,
    dex: fakeDex().dex,
    ethHistory: async () => null,
  }))
}

type Button = { callback_data?: string }
type Markup = { inline_keyboard: Button[][] } | undefined

/** The last message sent or edited: its text, and every button's callback data. */
const last = () => {
  const c = [...h.calls].reverse().find((c) => /^(send|edit)/.test(c.method))!
  const media = c.payload.media as { caption?: string } | undefined
  return {
    text: String(c.payload.caption ?? c.payload.text ?? media?.caption),
    data: ((c.payload.reply_markup as Markup)?.inline_keyboard ?? [])
      .flat()
      .flatMap((b) => b.callback_data ?? []),
  }
}
const send = async (command: string) => {
  h.clear()
  await h.text(command, { from: OPERATOR })
  return last()
}
/** The addresses a pick list offers, in order. */
const picks = (data: string[]) => data.map((d) => d.split(":")[1]!)
/** /stats answers by editing its placeholder: a chart's target, or a pick list's targets. */
async function stats(name: string) {
  h.clear()
  await h.text(`/stats ${name}`, { from: OPERATOR })
  await vi.waitFor(() => expect(h.calls.some((c) => /^edit/.test(c.method))).toBe(true), {
    timeout: 10_000,
  })
  const { text, data } = last()
  const targets = data.map((d) => {
    const t = decodeButton(d)!.target
    return "address" in t ? t.address : t.kind
  })
  return { asks: text.startsWith("Which "), targets: [...new Set(targets)] }
}
const watched = async () => {
  const tokens = await sql<{ target: string }[]>`
    select target from bot.subscriptions where kind = 'watch'`
  const nfts = await sql<{ contract: string }[]>`select contract from bot.nft_watches`
  return [...tokens.map((r) => r.target), ...nfts.map((r) => r.contract)]
}
const caOf = (html: string) => /CA {3}<code>(0x[0-9a-f]{40})<\/code>/.exec(html)?.[1]

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
})
afterAll(() => sql.end())

describe("lookups of a token (synthetic)", () => {
  beforeEach(async () => {
    await boot()
    await addUser(sql, OPERATOR)
  })

  it("lists every match when none is verified", async () => {
    expect(picks((await send("/t siphon")).data).sort()).toEqual([ONE, TWO, THREE])
    expect(picks((await send("/watch siphon")).data).sort()).toEqual([ONE, TWO, THREE])
    expect((await stats("siphon")).targets.sort()).toEqual([ONE, TWO, THREE])
  })

  it("opens the one verified match", async () => {
    await verify("token", TWO)
    expect(caOf((await send("/t siphon")).text)).toBe(TWO)
    expect(caOf((await send("/t $SIPHON")).text)).toBe(TWO)
    await send("/watch siphon")
    expect(await watched()).toEqual([TWO])
    expect(await stats("siphon")).toEqual({ asks: false, targets: [TWO] })
  })

  it("lists only the verified matches when there are two", async () => {
    await verify("token", ONE)
    await verify("token", THREE)
    expect(picks((await send("/t siphon")).data).sort()).toEqual([ONE, THREE])
    expect(picks((await send("/watch siphon")).data).sort()).toEqual([ONE, THREE])
    const s = await stats("siphon")
    expect(s.asks).toBe(true)
    expect(s.targets.sort()).toEqual([ONE, THREE])
  })

  it("opens a copy sent by its address, with the same-name warning", async () => {
    await sql`insert into bot.verified (kind, address, name, ticker)
              values ('token', ${TWO}, 'Siphons', 'SIPHON')`
    const { text } = await send(`/t ${ONE}`)
    expect(caOf(text)).toBe(ONE)
    expect(text).toContain("SAME NAME AS")
    await send(`/watch ${ONE}`)
    expect(await watched()).toEqual([ONE])
  })
})

describe("lookups of a collection (synthetic)", () => {
  beforeEach(boot)

  it("lists every match when none is verified", async () => {
    const all = [NFT_ONE, NFT_TWO, NFT_THREE]
    expect(picks((await send("/nft hornet")).data)).toEqual(all)
    expect(picks((await send("/watch hornet")).data)).toEqual(all)
    expect((await stats("hornet")).targets).toEqual(all)
  })

  it("opens the one verified match", async () => {
    await verify("nft", NFT_THREE)
    expect(caOf((await send("/nft hornet")).text)).toBe(NFT_THREE)
    expect(caOf((await send("/t hornet")).text)).toBe(NFT_THREE)
    await send("/watch hornet")
    expect(await watched()).toEqual([NFT_THREE])
    expect(await stats("hornet sales")).toEqual({ asks: false, targets: [NFT_THREE] })
  })

  it("lists only the verified matches when there are two", async () => {
    await verify("nft", NFT_TWO)
    await verify("nft", NFT_THREE)
    const both = [NFT_TWO, NFT_THREE]
    expect(picks((await send("/nft hornet")).data)).toEqual(both)
    expect(picks((await send("/watch hornet")).data)).toEqual(both)
    expect((await stats("hornet")).targets).toEqual(both)
  })

  it("lists two verified matches even when one of them is the exact slug", async () => {
    const state = createNftState()
    for (const [i, slug] of ["wahoo", "wahoo-two"].entries())
      state.apply({
        id: String(i + 1),
        p: nftCollection({ contract: addr(0xf2 + i), name: "Wahoo", slug }),
      })
    state.setVerified(new Set([addr(0xf2), addr(0xf3)]))
    expect(matchCollection(state, "wahoo").kind).toBe("pick")
  })

  it("opens a copy sent by its address or OpenSea link", async () => {
    await sql`insert into bot.verified (kind, address, name)
              values ('nft', ${NFT_THREE}, 'Hornet')`
    for (const sent of [NFT_ONE, "https://opensea.io/collection/hornet-1"]) {
      const { text } = await send(`/nft ${sent}`)
      expect(caOf(text)).toBe(NFT_ONE)
      expect(text).toContain("SAME NAME AS")
    }
  })
})

describe("a token and a collection with one name (synthetic)", () => {
  beforeEach(boot)

  it("opens the collection when neither is verified, and /stats asks", async () => {
    expect(caOf((await send("/t marlin")).text)).toBe(BOTH_NFT)
    await send("/watch marlin")
    expect(await watched()).toEqual([BOTH_NFT])
    expect((await stats("marlin")).asks).toBe(true)
  })

  it("opens the token when only the token is verified, and /stats still asks", async () => {
    await verify("token", BOTH_TOKEN)
    expect(caOf((await send("/t marlin")).text)).toBe(BOTH_TOKEN)
    await send("/watch marlin")
    expect(await watched()).toEqual([BOTH_TOKEN])
    const s = await stats("marlin")
    expect(s.asks).toBe(true)
    expect(s.targets).toEqual([BOTH_NFT, BOTH_TOKEN])
    expect(caOf((await send("/nft marlin")).text)).toBe(BOTH_NFT)
  })

  it("opens the collection when both are verified", async () => {
    await verify("token", BOTH_TOKEN)
    await verify("nft", BOTH_NFT)
    expect(caOf((await send("/t marlin")).text)).toBe(BOTH_NFT)
    await send("/watch marlin")
    expect(await watched()).toEqual([BOTH_NFT])
  })
})

const C = addr(0xf1)
/** The public stage of `nftDrop`, which is the one the feed announces. */
const publicStart = () =>
  nftMint({
    contract: C,
    stageIndex: 1,
    stageLabel: "Public",
    stagePriceWei: String(5n * 10n ** 14n),
    stageStartTs: T0 + 7200,
    blockTimestamp: T0 + 7200,
  })
const filtered = (verdict: "filtered" | "pending" | "real" = "filtered") =>
  nftCollection({ contract: C, name: "Wahoo", slug: "wahoo", verdict })

describe("a verified collection counts as real (synthetic)", () => {
  it("follows /verify and /unverify", async () => {
    const state = createNftState()
    state.apply({ id: "1", p: filtered() })
    const named = () => state.matches("wahoo").length
    expect([isReal(state.get(C)), isFiltered(state.get(C)!), named()]).toEqual([false, true, 0])
    await verify("nft", C)
    await syncVerified(sql, state)
    expect([isReal(state.get(C)), isFiltered(state.get(C)!), named()]).toEqual([true, false, 1])
    await sql`delete from bot.verified`
    await syncVerified(sql, state)
    expect([isReal(state.get(C)), isFiltered(state.get(C)!), named()]).toEqual([false, true, 0])
  })

  it("marks a collection first seen after it was verified", async () => {
    const state = createNftState()
    await verify("nft", C)
    await syncVerified(sql, state)
    state.apply({ id: "1", p: filtered() })
    expect(isReal(state.get(C))).toBe(true)
  })

  it("passes through /verify and /unverify without a restart", async () => {
    const ids = await insertEvents(sql, [filtered(), nftStats({ contract: C })])
    const state = await loadNftState(sql, ids.at(-1)!)
    ;({ h } = await upcomingBot(sql, { nft: () => state }))
    const found = async () => caOf((await send("/nft wahoo")).text) === C
    expect(await found()).toBe(false)
    await send(`/verify ${C}`)
    expect(await found()).toBe(true)
    await send(`/unverify ${C}`)
    expect(await found()).toBe(false)
  })

  const rules = (verified: boolean, events: NftEvent[], now = T0 + 7200) => {
    const state = createNftState()
    if (verified) state.setVerified(new Set([C]))
    return events.flatMap((p, i) => {
      const ev: Row<NftEvent> = { id: String(i + 1), p }
      const prev = state.apply(ev)
      const ctx = { nft: state, now: () => now, nftSince: 0, prices }
      return mintRules(ev as never, prev, ctx)
    })
  }

  it("puts its mint alerts on the feed, and announces its mint", () => {
    const events = [filtered(), nftDrop({ contract: C }), publicStart()]
    const plain = rules(false, events)
    expect(plain.filter((c) => c.feedEligible)).toEqual([])
    const verified = rules(true, events)
    expect(verified.map((c) => [c.alert, c.feedEligible])).toContainEqual(["mintstart", true])
    const early = rules(true, events.slice(0, 2), T0)
    expect(early.map((c) => [c.alert, c.feedEligible])).toEqual([["upcoming", true]])
    expect(rules(false, events.slice(0, 2), T0).map((c) => c.feedEligible)).toEqual([false])
  })

  it("sends nothing for a stage already running when its verdict turns real", () => {
    const events = [filtered("pending"), publicStart(), filtered("real")]
    expect(rules(false, events).some((c) => c.eventId === "3")).toBe(true)
    expect(rules(true, events).filter((c) => c.eventId === "3")).toEqual([])
  })

  it("sends nothing for past events when verified, and alerts for the next one", async () => {
    await addUser(sql, 100)
    await insertEvents(sql, [filtered()])
    await initCursor(sql)
    await insertEvents(sql, [nftDrop({ contract: C }), nftStats({ contract: C })])
    const holder = {}
    const deps = {
      sql,
      prices,
      log: () => {},
      report: () => {},
      readHolds: async () => null,
      keepLateWrites: true,
      nftAlertsSince: 0,
      now: () => T0 + 7200,
      nftState: holder,
    }
    await pollOnce(deps)
    await verify("nft", C)
    await pollOnce(deps)
    await insertEvents(sql, [filtered()])
    await pollOnce(deps)
    expect(await listDeliveries(sql)).toEqual([])
    await insertEvents(sql, [publicStart()])
    await pollOnce(deps)
    expect((await listDeliveries(sql)).map((d) => d.alert)).toEqual(["mintstart"])
  })

  it("is named by a shared-link warning", async () => {
    const links = { twitter: "Wahoo", website: null, discord: null }
    const ids = await insertEvents(sql, [
      nftCollection({ contract: C, name: "Wahoo", verdict: "filtered", links }),
      launch({ token: ONE, links: { twitter: "Wahoo", website: null, telegram: null } }),
    ])
    expect(await sharedLinkWarning(sql, ONE, ids.at(-1)!)).toBeNull()
    await verify("nft", C)
    expect(await sharedLinkWarning(sql, ONE, ids.at(-1)!)).toContain("SAME X AS: Wahoo")
  })
})

describe("a verified collection in alerts, lists and charts (synthetic)", () => {
  const verdictState = (verified: boolean, events: NftEvent[]) => {
    const state = createNftState()
    if (verified) state.setVerified(new Set([C]))
    events.forEach((p, i) => {
      state.apply({ id: String(i + 1), p })
    })
    return state
  }

  it("puts its listings and auction on the feed", async () => {
    const listing = nftListing({ contract: C, floorAt: T0 })
    const auction = nftAuction({ contract: C })
    for (const verified of [false, true]) {
      const state = verdictState(verified, [filtered(), auction])
      const ctx = { sql, prices, log: () => {}, nft: state, now: () => listing.blockTimestamp }
      const sold = await marketRules({ id: "3", p: listing } as never, ctx)
      expect(sold.map((c) => c.feedEligible)).toEqual([verified])
      const auctions = await auctionRules(
        { id: "2", p: auction },
        {
          ...ctx,
          now: () => auction.blockTimestamp,
        },
      )
      expect(auctions.length > 0).toBe(verified)
    }
  })

  it("is listed under Minting Now and Upcoming Mints, and ranked by /stats", async () => {
    const now = Math.floor(Date.now() / 1000) - 3600
    const at = { contract: C, blockTimestamp: now, blockNumber: String(now - BLOCK_EPOCH) }
    const soon = { ...nftDrop().stages[0]!, startTime: now + 2 * 86_400, endTime: null }
    const ids = await insertEvents(sql, [
      filtered(),
      nftDrop({ contract: C, stages: [soon] }),
      publicStart(),
      nftSale(at),
    ])
    const state = await loadNftState(sql, ids.at(-1)!)
    ;({ h } = await upcomingBot(sql, { nft: () => state }))
    const listed = async (code: string) => {
      h.clear()
      await h.tap(`nl:${code}`, { from: OPERATOR })
      return last().data.includes(`nc:${C}:${code}`)
    }
    /** What the sales ranking, the sales total and the mint ranking count of it. */
    const charts = async () => {
      const ctx = {
        deps: { sql, prices, log: () => {}, nft: () => state } as never,
        history: async () => null,
        run: runner(sql),
        now: Math.floor(Date.now() / 1000),
      }
      const top = await nftsChart(ctx, "top", "7d")
      const sales = await nftsChart(ctx, "sales", "7d")
      return [top.caption.includes("Wahoo"), sales.chart]
    }
    const before = await charts()
    expect([await listed("m"), await listed("u"), before[0]]).toEqual([false, false, false])
    await verify("nft", C)
    expect([await listed("m"), await listed("u")]).toEqual([true, true])
    const after = await charts()
    expect(after[0]).toBe(true)
    expect(after[1]).not.toEqual(before[1])
  })
})
