import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Payload as Delivery } from "../src/cards/card"
import type { Sql } from "../src/db"
import { NOT_FOUND } from "../src/menus/copy"
import { pickToken } from "../src/menus/pick"
import { startSource } from "../src/menus/start"
import { makeNftAlertCard } from "../src/nft/card"
import { loadNftState } from "../src/nft/state"
import { createSend } from "../src/platforms/telegram/send"
import { VERIFIED_EMOJI_ID } from "../src/points"
import { makeCard } from "../src/rules/card"
import { ALERTS, type AlertKind, TOKEN_ALERTS } from "../src/settings"
import { searchTokens } from "../src/tokens"
import { fillVerifiedNames, isVerified, sameName } from "../src/verified"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { fakeDex } from "./helpers/dex"
import { addr, launch, nftCollection, nftLaunch, nftStats } from "./helpers/events"
import { testImages } from "./helpers/images"
import { OPERATOR, upcomingBot } from "./helpers/upcoming"

const BADGE = '<tg-emoji emoji-id="6152068016138887422">✔️</tg-emoji>'
const SIPHONS = "0xecfef29306bfc7b8d4ce714a289a54f251e06338"
const COPY = "0x305d776ee40209482dba2c1e27896fb1dfb99d01"
const linked = (start: string, text: string) =>
  `<a href="https://t.me/makoinkbot?start=${start}">${text}</a>`
const warning = (
  name: string,
  address: string,
  o: { kind?: "token" | "NFT"; field?: "NAME" | "TICKER" } = {},
) => {
  const start = `${o.kind === "NFT" ? "n" : "t"}_${address}`
  const short = `${address.slice(0, 6)}…${address.slice(-4)}`
  return `<b>⚠ SAME ${o.field ?? "NAME"} AS: ${linked(start, name)} ${BADGE} (${o.kind ?? "token"}, ${linked(start, short)})</b>`
}
const WARN = warning("Siphons", SIPHONS)
const NFT = addr(0xabc2)
const NFT_COPY = addr(0xabc4)
const PAIRED = addr(0xabc6)

let sql: Sql
let h: Awaited<ReturnType<typeof upcomingBot>>["h"]
let api: Awaited<ReturnType<typeof upcomingBot>>["api"]

const verify = (kind: "token" | "nft", address: string, name?: string, ticker?: string) =>
  sql`insert into bot.verified (kind, address, name, ticker)
      values (${kind}, ${address}, ${name ?? null}, ${ticker ?? null})
      on conflict (kind, address) do update set name = excluded.name, ticker = excluded.ticker`
const unverify = (address: string) => sql`delete from bot.verified where address = ${address}`

const lastHtml = (): string => {
  const c = [...h.calls].reverse().find((c) => /^(send|edit)/.test(c.method))!
  return String(c.payload.caption ?? c.payload.text)
}
const show = async (command: string) => {
  h.clear()
  await h.text(command, { from: OPERATOR })
  return lastHtml()
}

async function boot(o: { dex?: ReturnType<typeof fakeDex>["dex"] } = {}) {
  const ids = await insertEvents(sql, [
    launch({ token: SIPHONS, name: "Siphons", ticker: "SIPHON" }),
    launch({ token: COPY, name: "Siphons", ticker: "SIPHON" }),
    nftCollection({ contract: NFT, name: "Hornet", slug: "hornet-1" }),
    nftStats({ contract: NFT, owners: 500 }),
    nftCollection({ contract: NFT_COPY, name: "Hornet", slug: "hornet-2" }),
    nftStats({ contract: NFT_COPY, owners: 900 }),
  ])
  const state = await loadNftState(sql, ids.at(-1)!)
  ;({ h, api } = await upcomingBot(sql, { nft: () => state, ...(o.dex ? { dex: o.dex } : {}) }))
}

async function deliver(card: Delivery, sameNames = true): Promise<string> {
  const send = createSend(api, {
    linksBase: "https://go.makobot.xyz",
    botUsername: "makoinkbot",
    images: testImages().images,
    verified: (kind, address) => isVerified(sql, kind, address),
    ...(sameNames ? { sameName: (s) => sameName(sql, s) } : {}),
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
const tokenCard = (
  alert: AlertKind,
  token: string,
  o: { name?: string; ticker?: string; warnings?: string[] } = {},
): Delivery =>
  ({
    type: "card",
    image: false,
    card: {
      ...makeCard(
        alert,
        "PUMPING",
        launch({
          token: token as never,
          name: o.name ?? "Siphons",
          ticker: o.ticker ?? "SIPHON",
        }),
        [],
      ),
      ...(o.warnings ? { warnings: o.warnings } : {}),
    },
  }) as Delivery
const nftCard = (alert: AlertKind, contract: string, name = "Siphons"): Delivery =>
  ({
    type: "nftalert",
    image: false,
    card: makeNftAlertCard(
      alert as never,
      "SOLD OUT",
      nftCollection({ contract: contract as never, name }),
      [],
      {},
    ),
  }) as Delivery

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
})
afterAll(() => sql.end())

describe("a copy of the verified Siphons (synthetic)", () => {
  beforeEach(async () => {
    await boot()
    await verify("token", SIPHONS, "Siphons", "SIPHON")
  })

  it("warns above CA on PUMPING, BIG BUY and /t", async () => {
    for (const alert of ["pumping", "big"] as const) {
      const lines = (await deliver(tokenCard(alert, COPY))).split("\n")
      expect(lines.slice(-4)).toEqual(["", WARN, "", `CA   <code>${COPY}</code>`])
    }
    const lines = (await show(`/t ${COPY}`)).split("\n")
    const at = lines.indexOf(WARN)
    expect(lines.slice(at + 1, at + 3)).toEqual(["", `CA   <code>${COPY}</code>`])
    expect(at).toBeGreaterThan(lines.findIndex((l) => l.startsWith("<code>dev")))
  })

  it("is the whole token card with the warning in place", async () => {
    const card = tokenCard("pumping", COPY) as Extract<Delivery, { type: "card" }>
    card.card.rows = [["mcap", "$1K"]]
    expect(await deliver(card)).toBe(
      [
        "<b>PUMPING</b>",
        "$SIPHON",
        "Siphons · InkyPump",
        "",
        "<code>mcap     $1K</code>",
        "",
        WARN,
        "",
        `CA   <code>${COPY}</code>`,
      ].join("\n"),
    )
  })

  it("is the whole NFT card with the warning in place", async () => {
    const card = nftCard("soldout", NFT_COPY) as Extract<Delivery, { type: "nftalert" }>
    card.card.rows = [["price", "1 ETH"]]
    card.card.links = []
    expect(await deliver(card)).toBe(
      [
        "<b>SOLD OUT</b>",
        "Siphons · OpenSea",
        "",
        "<code>price    1 ETH</code>",
        "",
        WARN,
        "",
        `CA   <code>${NFT_COPY}</code>`,
      ].join("\n"),
    )
  })

  it("sits after the serial creator row and before other SAME rows", async () => {
    const serial = "⚠ SERIAL CREATOR: 9 launches"
    const other = "⚠ SAME X AS: Goblo (token, 0x0000…00d1)"
    for (const [warnings, expected] of [
      [[other], [WARN, `<b>${other}</b>`]],
      [
        [serial, other],
        [`<b>${serial}</b>`, WARN, `<b>${other}</b>`],
      ],
    ] as const) {
      const lines = (await deliver(tokenCard("new", COPY, { warnings: [...warnings] }))).split("\n")
      expect(lines.slice(4)).toEqual(["", ...expected, "", `CA   <code>${COPY}</code>`])
    }
  })

  it("keeps the flagged contract warning above the stats, this one above CA", async () => {
    const flagged = "0x48041f42f403dbb5def3da39f03f444fdf89c3b2"
    const card = tokenCard("new", flagged) as Extract<Delivery, { type: "card" }>
    card.card.rows = [["mcap", "$1K"]]
    const lines = (await deliver(card)).split("\n")
    expect(lines.slice(3)).toEqual([
      "",
      expect.stringContaining("backdoor"),
      "",
      "<code>mcap     $1K</code>",
      "",
      WARN,
      "",
      `CA   <code>${flagged}</code>`,
    ])
  })

  it("leaves the verified token alone", async () => {
    expect(await deliver(tokenCard("pumping", SIPHONS))).not.toContain("⚠ SAME")
    expect(await show(`/t ${SIPHONS}`)).not.toContain("⚠ SAME")
  })

  it.each(ALERTS)("checks the %s alert", async (alert) => {
    const card = (TOKEN_ALERTS as readonly string[]).includes(alert) || alert === "mcap"
    const out = await deliver(card ? tokenCard(alert, COPY) : nftCard(alert, NFT_COPY))
    expect(out).toContain(WARN)
  })

  it("drops the warning from a queued card after /unverify", async () => {
    const card = tokenCard("pumping", COPY)
    expect(await deliver(card)).toContain(WARN)
    await show(`/unverify ${SIPHONS}`)
    expect(await deliver(card)).not.toContain("⚠ SAME")
  })

  it("replaces the card's own SAME row about that address only", async () => {
    const other = "⚠ SAME X AS: Goblo (token, 0x0000…00d1)"
    const out = await deliver(
      tokenCard("pumping", COPY, {
        warnings: ["⚠ SAME X AS: Siphons (token, 0xecfe…6338)", other],
      }),
    )
    expect(out).not.toContain("SAME X AS: Siphons")
    expect(out).toContain(other)
    expect(out).toContain(WARN)
  })

  it("sends the card without the warning when the lookup fails", async () => {
    const card = tokenCard("pumping", COPY)
    const plain = await deliver(card, false)
    await sql`alter table bot.verified rename column name to name_gone`
    expect(await deliver(card)).toBe(plain)
    expect(await show(`/t ${COPY}`)).not.toContain("⚠ SAME")
  })

  it("sends the card when the check itself throws", async () => {
    const send = createSend(api, {
      linksBase: "https://go.makobot.xyz",
      botUsername: "makoinkbot",
      images: testImages().images,
      sameName: () => Promise.reject(new Error("down")),
    })
    const r = await send({
      id: "1",
      chat_id: "5",
      chat_type: "private",
      thread_id: null,
      alert: "new",
      token: null,
      card: tokenCard("pumping", COPY),
      attempts: 0,
    })
    expect(r.ok).toBe(true)
  })

  it("leaves a card without a match as it was", async () => {
    for (const card of [
      tokenCard("pumping", COPY, { name: "Other", ticker: "OTHER" }),
      nftCard("soldout", NFT_COPY, "Other"),
    ])
      expect(await deliver(card)).toBe(await deliver(card, false))
  })
})

describe("the match", () => {
  const one = (address: string, name: string | null, ticker: string | null) =>
    sameName(sql, { address, name, ticker })

  beforeEach(() => boot())

  it("ignores case and surrounding spaces, and says when only the ticker matches", async () => {
    await verify("token", SIPHONS, " Siphons ", "siphon")
    expect(await one(COPY, "  SIPHONS", "x")).toMatchObject({ field: "NAME", address: SIPHONS })
    expect(await one(COPY, "Other", "SIPHON ")).toMatchObject({ field: "TICKER" })
    expect(await one(COPY, "SIPHON", "Siphons")).toBeUndefined()
    expect(await one(COPY, "Siphon", "SIPHONS")).toBeUndefined()
    expect(await deliver(tokenCard("new", COPY, { name: "Other" }))).toContain(
      warning("Siphons", SIPHONS, { field: "TICKER" }),
    )
  })

  it("never matches a verified address, under either kind", async () => {
    await verify("token", SIPHONS, "Siphons", "SIPHON")
    await verify("nft", COPY, "Siphons")
    expect(await one(COPY, "Siphons", "SIPHON")).toBeUndefined()
  })

  it("skips a verified row without a name or ticker", async () => {
    await verify("token", SIPHONS)
    expect(await one(COPY, "Siphons", "SIPHON")).toBeUndefined()
    expect(await one(COPY, "", "")).toBeUndefined()
  })

  it("does not warn about the token or collection the indexer pairs it with", async () => {
    await insertEvents(sql, [
      nftCollection({ contract: PAIRED, name: "Siphons", launchToken: COPY }),
      nftLaunch({ contract: NFT, token: PAIRED }),
    ])
    await verify("token", COPY, "Siphons")
    expect(await one(PAIRED, "Siphons", null)).toBeUndefined()
    await unverify(COPY)
    await verify("nft", PAIRED, "Siphons")
    expect(await one(COPY, "Siphons", null)).toBeUndefined()
    await unverify(PAIRED)
    await verify("nft", NFT, "Siphons")
    expect(await one(PAIRED, "Siphons", null)).toBeUndefined()
    expect(await one(COPY, "Siphons", null)).toMatchObject({ address: NFT, kind: "nft" })
  })

  it("escapes HTML in names and labels a collection NFT", async () => {
    await verify("nft", NFT, "A<b>&")
    expect(await deliver(tokenCard("new", COPY, { name: "A<b>&" }))).toContain(
      warning("A&lt;b&gt;&amp;", NFT, { kind: "NFT" }),
    )
  })

  it("is on the /nft collection and item cards", async () => {
    await verify("nft", NFT, "Hornet")
    for (const cmd of [`/nft ${NFT_COPY}`, `/nft ${NFT_COPY} 12`])
      expect(await show(cmd)).toContain(
        `${warning("Hornet", NFT, { kind: "NFT" })}\n\nCA   <code>${NFT_COPY}</code>`,
      )
    for (const cmd of [`/nft ${NFT}`, `/nft ${NFT} 12`])
      expect(await show(cmd)).not.toContain("⚠ SAME")
  })

  it("links to cards that open, and rejects a bad address", async () => {
    await verify("nft", NFT, "Hornet")
    await verify("token", SIPHONS, "Siphons", "SIPHON")
    // A new user gets the welcome message after the card.
    await show("/start")
    expect((await show(`/start t_${SIPHONS}`)).split("\n")[0]).toBe(`<b>$SIPHON</b> ${BADGE}`)
    expect((await show(`/start n_${NFT}`)).split("\n")[0]).toBe(`<b>Hornet ${BADGE} · OpenSea</b>`)
    for (const bad of ["n_0x123", `n_${NFT}ff`, "n_hornet"])
      expect(await show(`/start ${bad}`)).toBe(NOT_FOUND)
    expect(startSource(`n_${NFT}`)).toBe("n")
  })

  it("is on the DexScreener token card", async () => {
    const pool = {
      chainId: "ink",
      pairAddress: addr(0x77),
      baseToken: { address: addr(0x78), name: "Siphons", symbol: "SIPHON" },
    }
    await boot({ dex: fakeDex({ tokens: [pool] }).dex })
    await verify("token", SIPHONS, "Siphons", "SIPHON")
    expect(await show(`/t ${addr(0x78)}`)).toContain(WARN)
  })
})

describe("the grouped NEW TOKENS card", () => {
  it("badges the verified token after its ticker and leaves a copy as it is", async () => {
    await boot()
    await verify("token", SIPHONS, "Siphons", "SIPHON")
    const entry = (token: string) => ({ token, name: "Siphons", ticker: "SIPHON" })
    const out = await deliver({
      type: "newtokens",
      launchpad: "InkyPump",
      entries: [entry(COPY), entry(SIPHONS)],
    })
    const line = (token: string) => linked(`t_${token}`, "Siphons · $SIPHON")
    expect(out.split("\n").slice(3)).toEqual([`${line(SIPHONS)} ${BADGE}`, line(COPY)])
  })
})

describe("the pick lists", () => {
  type Btn = { text: string; callback_data: string; icon_custom_emoji_id?: string }
  const buttons = () =>
    h.calls
      .filter((c) => c.method === "sendMessage")
      .at(-1)!
      .payload.reply_markup.inline_keyboard.flat() as Btn[]

  // Two verified matches of each kind: one alone opens without a list.
  beforeEach(async () => {
    await boot()
    await verify("token", SIPHONS, "Siphons", "SIPHON")
    await verify("token", COPY, "Siphons", "SIPHON")
    await verify("nft", NFT, "Hornet")
    await verify("nft", NFT_COPY, "Hornet")
  })

  const icon = { icon_custom_emoji_id: VERIFIED_EMOJI_ID }
  const refuseIcons = () =>
    h.on("sendMessage", (p) =>
      JSON.stringify(p.reply_markup).includes("icon_custom_emoji_id")
        ? { error: "Bad Request: BUTTON_INVALID" }
        : { message_id: 1, date: 0, chat: { id: p.chat_id, type: "private" }, text: "" },
    )

  it("gives each verified token the badge as its button icon", async () => {
    const m = await show("/t $SIPHON")
    expect(m).toContain("verified first, then by 24h volume")
    expect(buttons()).toEqual([
      { text: "Siphons · 0x305d…9d01", callback_data: `t:${COPY}`, ...icon },
      { text: "Siphons · 0xecfe…6338", callback_data: `t:${SIPHONS}`, ...icon },
    ])
  })

  it("leaves a copy with more volume out beside a verified token", async () => {
    const found = (address: string, volume24h: number) => ({
      address,
      name: "Volly",
      ticker: "VOL",
      liquidity: 5000,
      volume24h,
    })
    const dex = { search: async () => [found(addr(0x81), 900_000), found(addr(0x82), 765_000)] }
    await verify("token", addr(0x82), "Volly", "VOL")
    const { hits } = await searchTokens(sql, dex as never, "VOL")
    expect(hits.map((t) => t.token)).toEqual([addr(0x82)])
    const reply = vi.fn()
    await pickToken({ reply } as never, { sql } as never, "$VOL", hits, (token) => `t:${token}`)
    expect(
      reply.mock.calls[0]![1].reply_markup.inline_keyboard.map(
        ([b]: { text: string }[]) => b!.text,
      ),
    ).toEqual(["Volly · 0x0000…0082 · $765K vol"])
  })

  it("gives each verified collection the badge as its button icon", async () => {
    await show("/nft hornet")
    expect(buttons().map((b) => b.icon_custom_emoji_id)).toEqual([
      VERIFIED_EMOJI_ID,
      VERIFIED_EMOJI_ID,
    ])
    expect(buttons().map((b) => b.text)).toEqual([
      "Hornet · 0x0000…abc4 · 900 holders",
      "Hornet · 0x0000…abc2 · 500 holders",
    ])
  })

  it("puts ✔️ after the name when Telegram rejects the icon", async () => {
    refuseIcons()
    for (const [cmd, first, second] of [
      ["/t $SIPHON", "Siphons ✔️ · 0x305d…9d01", "Siphons ✔️ · 0xecfe…6338"],
      [
        "/nft hornet",
        "Hornet ✔️ · 0x0000…abc4 · 900 holders",
        "Hornet ✔️ · 0x0000…abc2 · 500 holders",
      ],
    ] as const) {
      await show(cmd)
      expect(buttons().map((b) => b.text)).toEqual([first, second])
      expect(buttons().some((b) => b.icon_custom_emoji_id)).toBe(false)
    }
  })

  it("shortens a long collection name, not the ✔️ that replaces a rejected icon", async () => {
    const long = "A Very Long Collection Name Indeed"
    const contracts = [addr(0xdd1), addr(0xdd2)]
    const ids = await insertEvents(
      sql,
      contracts.map((contract, i) => nftCollection({ contract, name: long, slug: `long-${i}` })),
    )
    const state = await loadNftState(sql, ids.at(-1)!)
    ;({ h, api } = await upcomingBot(sql, { nft: () => state }))
    for (const c of contracts) await verify("nft", c, long)
    refuseIcons()
    await show(`/nft ${long}`)
    expect(buttons()[0]!.text).toMatch(/^A Very.*… ✔️ · 0x0000…0dd1$/)
  })

  it("keeps the verified tokens that 8 newer copies would push off the list", async () => {
    await insertEvents(
      sql,
      Array.from({ length: 9 }, (_, i) =>
        launch({ token: addr(0x900 + i), name: "Siphons", ticker: "SIPHON" }),
      ),
    )
    await show("/t $SIPHON")
    expect(
      buttons()
        .map((b) => b.callback_data)
        .sort(),
    ).toEqual([`t:${COPY}`, `t:${SIPHONS}`])
  })
})

describe("the saved names", () => {
  const rows = async (...addresses: string[]) =>
    (
      await sql`select address, name, ticker from bot.verified
                where address = any(${addresses}) order by address`
    ).map((r) => [r.address, r.name, r.ticker])

  it("are saved by /verify", async () => {
    await boot()
    await show(`/verify ${SIPHONS}`)
    await show(`/verify ${NFT}`)
    expect(await rows(SIPHONS, NFT)).toEqual([
      [NFT, "Hornet", null],
      [SIPHONS, "Siphons", "SIPHON"],
    ])
  })

  it("keep a ticker /live saved when /verify runs again", async () => {
    await boot()
    await verify("nft", NFT, "Hornet", "HRNT")
    await show(`/verify ${NFT}`)
    expect(await rows(NFT)).toEqual([[NFT, "Hornet", "HRNT"]])
  })

  it("are filled at startup from the launch, the collection or DexScreener", async () => {
    await boot()
    const DEX = addr(0x78)
    const dex = fakeDex({
      tokens: [
        {
          chainId: "ink",
          pairAddress: addr(0x77),
          baseToken: { address: DEX, name: "Dexy", symbol: "DX" },
        },
      ],
    }).dex
    await verify("token", SIPHONS)
    await verify("nft", NFT)
    await verify("token", DEX)
    await fillVerifiedNames(sql, dex, () => {})
    expect(await rows(SIPHONS, NFT, DEX)).toEqual([
      [DEX, "Dexy", "DX"],
      [NFT, "Hornet", null],
      [SIPHONS, "Siphons", "SIPHON"],
    ])
  })

  it("are not replaced at startup", async () => {
    await boot()
    await verify("token", SIPHONS, "Chosen", "CH")
    await fillVerifiedNames(sql, undefined, () => {})
    expect(await rows(SIPHONS)).toEqual([[SIPHONS, "Chosen", "CH"]])
  })

  it("logs a failed fill and goes on", async () => {
    await boot()
    await verify("token", addr(0x79))
    await verify("token", SIPHONS)
    const log = vi.fn()
    const dex = { lookup: vi.fn(async () => Promise.reject(new Error("down"))) }
    await fillVerifiedNames(sql, dex as never, log)
    expect(log).toHaveBeenCalled()
    expect((await rows(SIPHONS))[0]![1]).toBe("Siphons")
    await sql`alter table bot.verified rename to verified_gone`
    await expect(fillVerifiedNames(sql, dex as never, log)).resolves.toBeUndefined()
  })
})
