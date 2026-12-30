import { readFileSync } from "node:fs"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import type { Payload as Delivery } from "../src/cards/card"
import type { Sql } from "../src/db"
import { clean } from "../src/format"
import { makeNftAlertCard } from "../src/nft/card"
import { loadNftState } from "../src/nft/state"
import { createSend } from "../src/platforms/telegram/send"
import { makeCard } from "../src/rules/card"
import { isVerified } from "../src/verified"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, launch, nftCollection, nftDrop, nftStats } from "./helpers/events"
import { testImages } from "./helpers/images"
import { OPERATOR, upcomingBot } from "./helpers/upcoming"

const BADGE = '<tg-emoji emoji-id="6152068016138887422">✔️</tg-emoji>'
const MIGRATION = readFileSync("src/migrations/0015_verified.sql", "utf8")
/** Hex letters, so a mixed-case form differs from the stored one. */
const TOKEN = addr(0xabc1)
const NFT = addr(0xabc2)
const PLAIN_TOKEN = addr(0xabc3)
const PLAIN_NFT = addr(0xabc4)
const mixed = (a: string) => `0x${a.slice(2).toUpperCase()}`

let sql: Sql
let h: Awaited<ReturnType<typeof upcomingBot>>["h"]
let api: Awaited<ReturnType<typeof upcomingBot>>["api"]

const verify = (kind: "token" | "nft", address: string) =>
  sql`insert into bot.verified (kind, address) values (${kind}, ${address})`
const stored = async () =>
  (
    await sql<{ kind: string; address: string }[]>`
      select kind, address from bot.verified where address like ${`${addr(0).slice(0, 30)}%`}
      order by address, kind`
  ).map((r) => `${r.kind}:${r.address}`)

/** The text of the last card or reply. */
const lastHtml = (): string => {
  const c = [...h.calls].reverse().find((c) => /^(send|edit)/.test(c.method))!
  return String(c.payload.caption ?? c.payload.text)
}
const show = async (command: string) => {
  h.clear()
  await h.text(command, { from: OPERATOR })
  return lastHtml()
}

/** A token on a launchpad and a collection, each in a verified and an unverified copy. */
async function boot(o: { safelist?: "verified" | null } = {}) {
  const collection = (contract: `0x${string}`, name: string) => [
    nftCollection({ contract, name, slug: name.toLowerCase(), safelist: o.safelist ?? null }),
    nftStats({ contract }),
  ]
  const ids = await insertEvents(sql, [
    launch({ token: TOKEN, ticker: "GOOD", name: "Good" }),
    launch({ token: PLAIN_TOKEN, ticker: "PLAIN", name: "Plain" }),
    ...collection(NFT, "Hornet"),
    ...collection(PLAIN_NFT, "Wasp"),
    nftDrop({ contract: NFT }),
  ])
  const state = await loadNftState(sql, ids.at(-1)!)
  ;({ h, api } = await upcomingBot(sql, { nft: () => state }))
}

async function deliver(card: Delivery): Promise<string> {
  const send = createSend(api, {
    linksBase: "https://go.makobot.xyz",
    botUsername: "makoinkbot",
    images: testImages().images,
    verified: (kind, address) => isVerified(sql, kind, address),
  })
  h.clear()
  const r = await send({
    id: "1",
    chat_id: "5",
    chat_type: "private",
    thread_id: null,
    alert: "new",
    token: null,
    card,
    attempts: 0,
  })
  expect(r.ok).toBe(true)
  return lastHtml()
}
const tokenAlert = (token: string) =>
  deliver({
    type: "alert",
    image: false,
    card: makeCard("new", "NEW TOKEN", launch({ token: token as never, ticker: "GOOD" }), []),
  } as unknown as Delivery)
const nftAlert = (contract: string, safelist: "verified" | null = null) =>
  deliver({
    type: "nftalert",
    image: false,
    card: makeNftAlertCard(
      "soldout",
      "SOLD OUT",
      nftCollection({ contract: contract as never, name: "Hornet", safelist }),
      [],
      {},
    ),
  })

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
})
afterAll(() => sql.end())

describe("the badge", () => {
  beforeEach(async () => {
    await boot()
    await verify("token", TOKEN)
    await verify("nft", NFT)
  })

  it("follows the ticker on a token alert, only for a verified address", async () => {
    expect((await tokenAlert(TOKEN)).split("\n")[1]).toBe(`$GOOD ${BADGE}`)
    expect((await tokenAlert(PLAIN_TOKEN)).split("\n")[1]).toBe("$GOOD")
    expect((await tokenAlert(mixed(TOKEN))).split("\n")[1]).toBe(`$GOOD ${BADGE}`)
  })

  it("follows the ticker on the /t card", async () => {
    expect((await show(`/t ${TOKEN}`)).split("\n")[0]).toBe(`<b>$GOOD</b> ${BADGE}`)
    expect((await show(`/t ${mixed(TOKEN)}`)).split("\n")[0]).toBe(`<b>$GOOD</b> ${BADGE}`)
    expect((await show(`/t ${PLAIN_TOKEN}`)).split("\n")[0]).toBe("<b>$PLAIN</b>")
  })

  it("follows the name on an NFT alert, only for a verified collection", async () => {
    expect((await nftAlert(NFT)).split("\n")[1]).toBe(`Hornet ${BADGE} · OpenSea`)
    expect((await nftAlert(PLAIN_NFT)).split("\n")[1]).toBe("Hornet · OpenSea")
    expect((await nftAlert(mixed(NFT))).split("\n")[1]).toBe(`Hornet ${BADGE} · OpenSea`)
  })

  it("replaces OpenSea's ✓ and never shows both", async () => {
    expect((await nftAlert(NFT, "verified")).split("\n")[1]).toBe(`Hornet ${BADGE} · OpenSea`)
    expect((await nftAlert(PLAIN_NFT, "verified")).split("\n")[1]).toBe("Hornet ✓ · OpenSea")
  })

  it("is on the /nft collection and item cards", async () => {
    expect((await show(`/nft ${NFT}`)).split("\n")[0]).toBe(`<b>Hornet ${BADGE} · OpenSea</b>`)
    expect((await show(`/nft ${PLAIN_NFT}`)).split("\n")[0]).toBe("<b>Wasp · OpenSea</b>")
    expect((await show(`/nft ${NFT} 12`)).split("\n")[0]).toBe(
      `<b>Hornet ${BADGE} #12 · OpenSea</b>`,
    )
    expect((await show(`/nft ${PLAIN_NFT} 12`)).split("\n")[0]).toBe("<b>Wasp #12 · OpenSea</b>")
  })

  it("is not borrowed across kinds", async () => {
    expect((await tokenAlert(NFT)).split("\n")[1]).toBe("$GOOD")
    expect((await nftAlert(TOKEN)).split("\n")[1]).toBe("Hornet · OpenSea")
  })
})

describe("OpenSea's ✓ on the /nft cards", () => {
  it("stays for a collection only OpenSea verifies, and gives way to the badge", async () => {
    await boot({ safelist: "verified" })
    await verify("nft", NFT)
    expect((await show(`/nft ${NFT}`)).split("\n")[0]).toBe(`<b>Hornet ${BADGE} · OpenSea</b>`)
    expect((await show(`/nft ${PLAIN_NFT}`)).split("\n")[0]).toBe("<b>Wasp ✓ · OpenSea</b>")
    expect((await show(`/nft ${NFT} 12`)).split("\n")[0]).not.toContain("✓ ")
    expect((await show(`/nft ${PLAIN_NFT} 12`)).split("\n")[0]).toBe("<b>Wasp ✓ #12 · OpenSea</b>")
  })
})

describe("check-like characters in creator text", () => {
  const checks = ["✓", "✔", "☑", "✅", "√", "🗸", "🗹"]
  it.each(checks.flatMap((c) => [c, `${c}️`]))("strips %s", (c) => {
    expect(clean(`Go${c}od ${c}`, 64)).toBe("Good")
  })
  it("leaves nothing of a name made only of them", () => {
    expect(clean(`${checks.join("️ ")}️`.replaceAll(" ", ""), 64)).toBe("")
  })
  it("keeps a ticker from showing a check on the card", async () => {
    await boot()
    await insertEvents(sql, [launch({ token: addr(0xabc5), ticker: "FAKE✔️", name: "✅" })])
    const out = await show(`/t ${addr(0xabc5)}`)
    expect(out.split("\n").slice(0, 2)).toEqual(["<b>$FAKE</b>", expect.stringMatching(/^FAKE · /)])
  })
})

describe("the seeded list", () => {
  const count = async () =>
    Object.fromEntries(
      (
        await sql<{ kind: string; n: number }[]>`
          select kind, count(*)::int as n from bot.verified group by kind`
      ).map((r) => [r.kind, r.n]),
    )
  it("holds 11 tokens and 28 collections, lowercase, and a second run adds nothing", async () => {
    expect(await count()).toEqual({ token: 11, nft: 28 })
    await sql.unsafe(MIGRATION)
    expect(await count()).toEqual({ token: 11, nft: 28 })
    const rows = await sql<{ address: string }[]>`select address from bot.verified`
    expect(rows.every((r) => /^0x[0-9a-f]{40}$/.test(r.address))).toBe(true)
  })
})

describe("/verify and /unverify", () => {
  beforeEach(() => boot())

  it("verifies a token, and a collection MAKO has loaded as an NFT", async () => {
    expect(await show(`/verify ${mixed(TOKEN)}`)).toBe("Good: token verified.")
    expect(await show(`/verify ${NFT}`)).toBe("Hornet: collection verified.")
    expect(await stored()).toEqual([`token:${TOKEN}`, `nft:${NFT}`])
    expect((await show(`/t ${TOKEN}`)).split("\n")[0]).toContain(BADGE)
  })

  it("takes an address outside the loaded collections as a token", async () => {
    const unknown = addr(0xabc9)
    expect(await show(`/verify ${unknown}`)).toBe("0x0000…abc9: token verified.")
    expect(await stored()).toEqual([`token:${unknown}`])
  })

  it("says when nothing changed", async () => {
    await show(`/verify ${TOKEN}`)
    expect(await show(`/verify ${TOKEN}`)).toBe("Good: token already verified.")
    expect(await show(`/unverify ${PLAIN_TOKEN}`)).toBe("Plain: token was not verified.")
  })

  it("removes the badge", async () => {
    await show(`/verify ${NFT}`)
    expect(await show(`/unverify ${mixed(NFT)}`)).toBe("Hornet: collection no longer verified.")
    expect(await stored()).toEqual([])
    expect((await show(`/nft ${NFT}`)).split("\n")[0]).not.toContain(BADGE)
  })

  it("removes an address stored under the other kind", async () => {
    // /live can store a collection before MAKO has loaded any of its events.
    await verify("nft", addr(0xabc9))
    await show(`/unverify ${addr(0xabc9)}`)
    expect(await stored()).toEqual([])
  })

  it("asks for an address", async () => {
    expect(await show("/verify")).toBe("Send /verify <address>.")
    expect(await show("/unverify 0x12")).toBe("Send /unverify <address>.")
    expect(await stored()).toEqual([])
  })

  it("does nothing for anyone else, or in a group", async () => {
    await verify("token", PLAIN_TOKEN)
    h.clear()
    await h.text(`/verify ${TOKEN}`, { from: 42 })
    await h.text(`/unverify ${PLAIN_TOKEN}`, { from: 42 })
    await h.text(`/verify ${TOKEN}`, { from: OPERATOR, chat: { id: -1001, type: "supergroup" } })
    expect(await stored()).toEqual([`token:${PLAIN_TOKEN}`])
    expect(h.calls.map((c) => String(c.payload.text ?? "")).join()).not.toContain("verified")
  })
})
