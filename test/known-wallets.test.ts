import type { NftEvent } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, inject, it } from "vitest"
import type { Payload } from "../src/cards/card"
import type { Sql } from "../src/db"
import type { Row } from "../src/history"
import { knownHandles } from "../src/known-wallets"
import type { NftAlertCard } from "../src/nft/card"
import { marketRules } from "../src/nft/rules/market"
import { createNftState } from "../src/nft/state"
import { createSend } from "../src/platforms/telegram/send"
import { makeCard } from "../src/rules/card"
import { insertEvents, resetDb } from "./helpers/db"
import { addr, launch, nftCollection, nftSale, T0 } from "./helpers/events"
import { testImages } from "./helpers/images"
import { OPERATOR, prices, upcomingBot } from "./helpers/upcoming"

const BADGE = '<tg-emoji emoji-id="6152068016138887422">✔️</tg-emoji>'
/** Hex letters, so a mixed-case form differs from the stored one. */
const A = addr(0xabc1)
const B = addr(0xabc2)
const OTHER = addr(0xabc3)
const mixed = (a: string) => `0x${a.slice(2).toUpperCase()}`
const who = (handle: string) => `<a href="https://x.com/${handle}">@${handle}</a> ${BADGE}`
const TX = `0x${"ab".repeat(32)}`

let sql: Sql
let h: Awaited<ReturnType<typeof upcomingBot>>["h"]
let api: Awaited<ReturnType<typeof upcomingBot>>["api"]

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(inject("databaseUrl"))
  ;({ h, api } = await upcomingBot(sql))
})
afterAll(() => sql.end())

const lastText = (): string => {
  const c = [...h.calls].reverse().find((c) => c.method.startsWith("send"))!
  return String(c.payload.caption ?? c.payload.text)
}
const say = async (command: string, o: Parameters<typeof h.text>[1] = { from: OPERATOR }) => {
  h.clear()
  await h.text(command, o)
  return h.calls.length ? lastText() : ""
}
const stored = async () =>
  (
    await sql<{ address: string; x_handle: string }[]>`
      select address, x_handle from bot.known_wallets order by address`
  ).map((r) => `${r.x_handle}:${r.address}`)

async function deliver(payload: Payload, lookup: "db" | "fails" | "none" = "db"): Promise<string> {
  const send = createSend(api, {
    linksBase: "https://go.makobot.xyz",
    botUsername: "makoinkbot",
    images: testImages().images,
    ...(lookup === "none"
      ? {}
      : {
          handles:
            lookup === "db"
              ? (a: string[]) => knownHandles(sql, a)
              : () => Promise.reject(new Error("down")),
        }),
  })
  h.clear()
  const r = await send({
    id: "1",
    chat_id: "5",
    chat_type: "private",
    thread_id: null,
    alert: "big",
    token: null,
    card: payload,
    attempts: 0,
  })
  expect(r.ok).toBe(true)
  return lastText()
}

const bigCard = (side: "buy" | "sell", trader: string): Payload => ({
  type: "card",
  image: false,
  card: {
    ...makeCard("big", side === "buy" ? "BIG BUY" : "BIG SELL", launch(), [["curve", "x"]]),
    trade: { side, trader, txHash: TX },
  },
})

/** The NFT cards the market rules make for `sales` sales of one collection by one buyer from one seller. */
async function nftCards(buyer: string, seller: string, sales = 1) {
  const contract = addr(0xc0)
  const state = createNftState()
  state.apply({ id: "1", p: nftCollection({ contract }) })
  const out: NftAlertCard[] = []
  for (let i = 0; i < sales; i++) {
    const p = nftSale({
      contract,
      tokenId: String(i + 1),
      buyer: buyer as never,
      seller: seller as never,
      priceWei: String(10n ** 18n),
      floorWei: String(10n ** 17n),
    })
    const [id] = await insertEvents(sql, [p])
    const ev = { id: id!, p } as Row<NftEvent>
    state.apply(ev)
    const cands = await marketRules(ev as never, {
      sql,
      prices,
      log: () => {},
      nft: state,
      now: () => T0 + 120,
    })
    out.push(...cands.map((c) => c.card as NftAlertCard))
  }
  return (alert: string) => [...out].reverse().find((c) => c.alert === alert)!
}
const nft = (card: NftAlertCard): Payload => ({ type: "nftalert", image: false, card })

describe("BIG BUY and BIG SELL (synthetic)", () => {
  beforeEach(async () => {
    await say(`/kol add @Some_trader ${mixed(A)}`)
  })

  it("shows the handle and badge in place of a known wallet's address", async () => {
    const txn = `<a href="https://explorer.inkonchain.com/tx/${TX}">Txn</a>`
    expect(await deliver(bigCard("buy", A))).toContain(`\nBuyer ${who("Some_trader")} · ${txn}\n`)
    expect(await deliver(bigCard("sell", mixed(A)))).toContain(
      `\nSeller ${who("Some_trader")} · ${txn}\n`,
    )
  })

  it("is unchanged without a match or when the lookup fails", async () => {
    for (const side of ["buy", "sell"] as const) {
      const today = await deliver(bigCard(side, OTHER), "none")
      expect(await deliver(bigCard(side, OTHER))).toBe(today)
      expect(today).toContain(`/address/${OTHER}">`)
    }
    const today = await deliver(bigCard("buy", A), "none")
    expect(await deliver(bigCard("buy", A), "fails")).toBe(today)
  })
})

describe("SOLD, BIG SALE and SWEEP (synthetic)", () => {
  /** The card with the line the lookup adds removed, which must be today's card. */
  const added = async (card: NftAlertCard) => {
    const today = await deliver(nft(card), "none")
    const out = await deliver(nft(card))
    const lines = out.split("\n")
    const at = lines.findIndex((l) => l.includes(">@"))
    if (at < 0) {
      expect(out).toBe(today)
      return null
    }
    expect(lines.filter((_, i) => i !== at).join("\n")).toBe(today)
    // Directly under the last row.
    expect(lines[at - 1]).toMatch(/^<code>/)
    return lines[at]
  }

  it("adds a line under the rows naming the known buyer, seller or both", async () => {
    await say(`/kol add @buyer ${A}`)
    await say(`/kol add @seller ${B}`)
    const both = await nftCards(mixed(A), B)
    expect(await added(both("sale"))).toBe(`Buyer ${who("buyer")} · Seller ${who("seller")}`)
    expect(await added(both("bigsale"))).toBe(`Buyer ${who("buyer")} · Seller ${who("seller")}`)
    expect(await added((await nftCards(A, OTHER))("sale"))).toBe(`Buyer ${who("buyer")}`)
    expect(await added((await nftCards(OTHER, B))("sale"))).toBe(`Seller ${who("seller")}`)
    expect(await added((await nftCards(A, OTHER, 5))("sweep"))).toBe(`Buyer ${who("buyer")}`)
  })

  it("is unchanged without a match or when the lookup fails", async () => {
    const card = await nftCards(OTHER, OTHER, 5)
    for (const alert of ["sale", "bigsale", "sweep"]) expect(await added(card(alert))).toBeNull()
    await say(`/kol add @buyer ${OTHER}`)
    const today = await deliver(nft(card("sale")), "none")
    expect(await deliver(nft(card("sale")), "fails")).toBe(today)
  })

  it("sends a card queued without addresses", async () => {
    await say(`/kol add @buyer ${A}`)
    const { wallets: _, ...queued } = (await nftCards(A, B))("sale")
    expect(await added(queued as NftAlertCard)).toBeNull()
  })
})

describe("/kol", () => {
  const USAGE =
    "Send /kol add <@handle> <address> [more addresses]\nor /kol remove <address|@handle>."

  it("adds several wallets to a handle and removes them by address or handle", async () => {
    expect(await say(`/kol add @trader ${mixed(A)} ${B} ${A}`)).toBe("@trader: 2 wallets.")
    expect(await stored()).toEqual([`trader:${A}`, `trader:${B}`])
    expect(await deliver(bigCard("buy", A))).toContain(who("trader"))
    expect(await deliver(bigCard("buy", B))).toContain(who("trader"))
    expect(await say(`/kol remove ${mixed(A)}`)).toBe("Removed 1 wallet of @trader.")
    expect(await stored()).toEqual([`trader:${B}`])
    await say(`/kol add @trader ${A}`)
    expect(await say("/kol remove @Trader")).toBe("Removed 2 wallets of @Trader.")
    expect(await stored()).toEqual([])
  })

  it("moves a wallet that already has a handle", async () => {
    await say(`/kol add @one ${A} ${B}`)
    expect(await say(`/kol add @two ${A}`)).toBe("@two: 1 wallet.")
    expect(await stored()).toEqual([`two:${A}`, `one:${B}`])
  })

  it("says when there was nothing to remove", async () => {
    expect(await say(`/kol remove ${A}`)).toBe("That wallet has no handle.")
    expect(await say("/kol remove @nobody")).toBe("@nobody has no wallets.")
  })

  it.each([
    "/kol",
    "/kol list",
    "/kol add",
    "/kol add @trader",
    `/kol add trader ${A}`,
    `/kol add @sixteen_letters_ ${A}`,
    `/kol add @bad-handle ${A}`,
    `/kol add @trader ${A} 0x12`,
    `/kol add @trader ${A} ${B}ff`,
    "/kol remove",
    "/kol remove trader",
    `/kol remove ${A} ${B}`,
  ])("replies with the formats and stores nothing: %s", async (command) => {
    expect(await say(command)).toBe(USAGE)
    expect(await stored()).toEqual([])
  })

  it("does nothing for anyone else, or in a group", async () => {
    await say(`/kol add @kept ${B}`)
    const group = { from: OPERATOR, chat: { id: -1001, type: "supergroup" as const } }
    for (const o of [{ from: 42 }, group]) {
      expect(await say(`/kol add @trader ${A}`, o)).not.toContain("@trader")
      await say("/kol remove @kept", o)
    }
    expect(await stored()).toEqual([`kept:${B}`])
  })
})
