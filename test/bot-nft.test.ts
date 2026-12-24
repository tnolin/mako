import { afterAll, beforeEach, describe, expect, inject, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { NOT_FOUND } from "../src/menus/copy"
import type { NftAlertCard } from "../src/nft/card"
import type { ItemReader } from "../src/nft/opensea"
import { mintRules } from "../src/nft/rules/mint"
import { loadNftState, type NftState } from "../src/nft/state"
import { watch } from "../src/nft/watches"
import { createBot } from "../src/platforms/telegram/bot"
import { renderNftAlert } from "../src/platforms/telegram/render"
import type { Prices } from "../src/prices"
import { addUser } from "./helpers/bot"
import { insertEvents, resetDb } from "./helpers/db"
import { addr, nftCollection, nftDrop, nftMint, nftSale, nftStats, T0 } from "./helpers/events"
import { loadNftx } from "./helpers/fixtures"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness, type Payload } from "./helpers/tg"

const NOW = T0 + 40 * 86400
const H = 3600
const D = 86400
const prices: Prices = { usd: () => 2500, symbol: () => "ETH" }
const C = addr(0xc0)
const eth = (n: number) => String(BigInt(Math.round(n * 1e9)) * 10n ** 9n)
let sql: Sql
let h: ReturnType<typeof harness>
let img: ReturnType<typeof testImages>
let state: NftState

const kbOf = (p: Payload | undefined) =>
  (p?.reply_markup?.inline_keyboard ?? []) as {
    text: string
    url?: string
    callback_data?: string
    style?: string
  }[][]
const texts = (p: Payload | undefined) => kbOf(p).map((r) => r.map((b) => b.text))

async function boot(events: Parameters<typeof insertEvents>[1]) {
  const ids = await insertEvents(sql, events)
  state = await loadNftState(sql, ids.at(-1) ?? "0")
}
function mkBot(items?: ItemReader) {
  h = harness(
    createBot({
      token: "1:test",
      botInfo: BOT_INFO,
      sql,
      prices,
      log: () => {},
      report: vi.fn(),
      linksBase: "https://go.makobot.xyz",
      images: img.images,
      nft: () => state,
      now: () => NOW,
      ...(items ? { items } : {}),
    }),
  )
}
beforeEach(async () => {
  img = testImages()
  await sql?.end()
  sql = await resetDb(inject("databaseUrl"))
})
afterAll(() => sql.end())

/** Ink Hornet: sold out in 3d 13h, 13 sales (0.0176 ETH) in 24h, floor down 8% on the day. */
function hornet() {
  const start = NOW - 5 * D
  return [
    nftCollection({ creator: { address: addr(0xaa), username: "INKHornetDEV", verified: false } }),
    nftStats({
      floorWei: eth(0.00174),
      blockTimestamp: NOW - D - 600,
      owners: 700,
      listedCount: 100,
    }),
    nftMint({
      kind: "sold_out",
      blockTimestamp: start + 3 * D + 13 * H,
      mintStartTs: start,
      minted: "2222",
    }),
    // Oldest first, like the chain: the newest sale has the highest id.
    nftSale({ tokenId: "5", priceWei: eth(0.5), blockTimestamp: NOW - 3 * D }),
    nftSale({ tokenId: "902", priceWei: eth(0.0008), blockTimestamp: NOW - 13 * H }),
    ...Array.from({ length: 12 }, (_, k) => 11 - k).map((i) =>
      nftSale({
        tokenId: String(1485 - i),
        priceWei: eth(0.0014),
        blockTimestamp: NOW - 600 - i * H,
      }),
    ),
    nftStats({
      floorWei: eth(0.0016),
      blockTimestamp: NOW - 60,
      owners: 731,
      listedCount: 184,
      listedCapped: false,
    }),
  ]
}

describe.each([
  ["0xcf485f69af7c7e797335279727263d1caade2134", "https://primordia.ink/app.html", "PRIM"],
  [
    "0x7c701c0148e0e965065aa05e008ac9341e6efc6c",
    "https://www.wired.art/docs/ink-points.md",
    "WIRED",
  ],
] as const)("points line on the NFT cards of %s", (contract, url, name) => {
  const line = `<a href="${url}">Earns ${name} Ink Points</a></b>`
  const lines = (): string[] => {
    const m = h.last("sendPhoto") ?? h.last("sendMessage")!
    return ((m.caption ?? m.text) as string).split("\n")
  }

  it("is under the name line on the collection card and the NFT card", async () => {
    await boot([nftCollection({ contract }), nftStats({ contract })])
    mkBot()
    for (const command of [`/nft ${contract}`, `/nft ${contract} 5`]) {
      h.clear()
      await h.text(command)
      expect(lines()[1]).toContain(line)
      expect(lines()[2]).toBe("")
    }
  })

  it("is under the name line on a card read live from OpenSea", async () => {
    await boot([nftCollection()])
    mkBot({ collection: async () => "unavailable" } as unknown as ItemReader)
    await h.tap(`nc:${contract}`)
    expect(lines()[1]).toContain(line)
    expect(lines()[2]).toBe("")
  })
})

describe("collection card", () => {
  it("reads Minting now while a mint runs, with no stage or price, and leaves the row out once it stopped", async () => {
    const stage = (endTime: number) => ({
      type: "public_sale",
      label: "Public",
      priceWei: eth(0.0005),
      startTime: NOW - 2 * H,
      endTime,
      maxPerWallet: null,
      allowlistCount: null,
    })
    const mint = (contract: `0x${string}`) =>
      nftMint({
        contract,
        stageIndex: 0,
        stageLabel: "Public",
        minted: "1104",
        maxSupply: "2222",
        blockTimestamp: NOW - 2 * H,
        stageStartTs: NOW - 2 * H,
        mintStartTs: NOW - 2 * H,
      })
    const ended = addr(0xc5)
    await boot([
      nftCollection(),
      nftDrop({ stages: [stage(NOW + 2 * H)] }),
      mint(C),
      nftCollection({ contract: ended, name: "Ended", slug: "ended" }),
      nftDrop({ contract: ended, stages: [stage(NOW - H)] }),
      mint(ended),
    ])
    mkBot()
    await h.text(`/nft ${C}`)
    expect(h.last("sendPhoto")!.caption).toContain("<code>mint     Minting now</code>")
    await h.text(`/nft ${ended}`)
    expect(h.last("sendPhoto")!.caption).not.toContain("<code>mint")
  })

  it("opens from /nft by slug with the card rows, as a photo with the card as caption", async () => {
    await boot(hornet())
    mkBot()
    await h.text("/nft ink-hornet")
    const m = h.last("sendPhoto")!
    expect(m.caption).toBe(
      [
        "<b>Ink Hornet · OpenSea</b>",
        "",
        "<code>floor    0.0016 ETH ($4.00) (−8% 24h)</code>",
        "<code>volume   0.0176 ETH ($44) (24h)</code>",
        "<code>sales    13 (24h)</code>",
        "<code>supply   2,222</code>",
        "<code>holders  731</code>",
        "<code>listed   184 (8.3%)</code>",
        "<code>creator  INKHornetDEV</code>",
        "<code>mint     sold out in 3d 13h</code>",
        "",
        `CA   <code>${C}</code>`,
        '<a href="https://x.com/InkHornet">X</a> · <a href="https://hornet.example/">Website</a>',
      ].join("\n"),
    )
    expect(texts(m)).toEqual([
      ["1h", "24h", "7d", "30d"],
      ["Watch", "Recent sales", "View"],
    ])
    const kb = kbOf(m)
    expect(kb[0]!.map((b) => b.style)).toEqual([undefined, "success", undefined, undefined])
    expect(kb[0]!.map((b) => b.callback_data)).toEqual(
      [1, 2, 3, 4].map((i) => `nw:${C}:${["1h", "24h", "7d", "30d"][i - 1]}`),
    )
    expect(kb[1]![0]).toEqual({ text: "Watch", callback_data: `nwa:${C}` })
    expect(kb[1]![1]).toEqual({ text: "Recent sales", callback_data: `nr:${C}:1` })
    expect(kb[1]![2]).toEqual({ text: "View", url: "https://go.makobot.xyz/n/c/ink-hornet" })
    expect(m.caption).not.toMatch(/junk/i)
  })

  it("takes a window on the command and from the buttons, switching volume, sales and the floor change", async () => {
    await boot(hornet())
    mkBot()
    await h.text("/nft ink-hornet 7d")
    const cap = h.last("sendPhoto")!.caption as string
    expect(cap).toContain("<code>volume   0.518 ETH ($1.3K) (7d)</code>")
    expect(cap).toContain("<code>sales    14 (7d)</code>")
    expect(cap).toContain("(7d)")
    h.clear()
    await h.tap(`nw:${C}:1h`, { photo: true })
    const e = h.last("editMessageCaption")!
    expect(e.caption).toContain("<code>volume   0.0014 ETH ($3.50) (1h)</code>")
    expect(e.caption).toContain("<code>sales    1 (1h)</code>")
    expect(e.caption).not.toContain("24h)")
    expect(kbOf(e)[0]!.map((b) => b.style)).toEqual(["success", undefined, undefined, undefined])
  })

  it("reads WIRED ✓ · Chimera on a Chimera collection and has the same buttons", async () => {
    await boot([
      nftCollection({ name: "WIRED", slug: "wired", safelist: "verified", launchpad: "chimera" }),
      nftStats({ owners: 212 }),
    ])
    mkBot()
    await h.text("/nft wired")
    const m = h.last("sendPhoto")!
    expect((m.caption as string).split("\n")[0]).toBe("<b>WIRED ✓ · Chimera</b>")
    expect(texts(m)[1]).toEqual(["Watch", "Recent sales", "View"])
    expect(JSON.stringify(m.reply_markup)).not.toMatch(/chimeras/i)
  })

  it("a Chimera-launched collection with no OpenSea page and an NFTX slug reads · NFTX (synthetic)", async () => {
    await boot([
      nftCollection({ name: "WIRED", slug: null, launchpad: "chimera" }),
      nftStats({ nftxSlug: "wired" }),
    ])
    mkBot()
    await h.text(`/nft ${C}`)
    const m = h.last("sendPhoto") ?? h.last("sendMessage")!
    expect(((m.caption ?? m.text) as string).split("\n")[0]).toBe("<b>WIRED · NFTX</b>")
    expect(JSON.stringify(m.reply_markup)).toContain("https://go.makobot.xyz/n/x/wired")
  })

  it("the Lil Dudes card shows nftx 0.000309 ETH · 60 in pool after floor and reads · OpenSea", async () => {
    const fx = loadNftx()
    await boot([fx.lilDudes.collection, fx.lilDudes.stats])
    mkBot()
    await h.text(`/nft ${fx.lilDudes.collection.contract}`)
    const lines = (h.last("sendMessage")!.text as string).split("\n")
    expect(lines[0]).toBe("<b>Lil Dudes · OpenSea</b>")
    const i = lines.findIndex((l) => l.startsWith("<code>floor"))
    expect(lines[i + 1]).toBe("<code>nftx     0.000309 ETH · 60 in pool</code>")
  })

  it("leaves the pool count out when it is unknown, and has no nftx row off NFTX", async () => {
    const fx = loadNftx()
    await boot([fx.lilDudes.collection, { ...fx.lilDudes.stats, poolCount: null }])
    mkBot()
    await h.text(`/nft ${fx.lilDudes.collection.contract}`)
    expect(h.last("sendMessage")!.text).toContain("<code>nftx     0.000309 ETH</code>")
    await boot(hornet())
    mkBot()
    await h.text("/nft ink-hornet")
    expect(h.last("sendPhoto")!.caption).not.toContain("nftx")
  })

  it("names a collection with no OpenSea page by its NFTX token and links View to NFTX", async () => {
    const fx = loadNftx()
    const bare = { ...fx.lilDudes.collection, name: null, slug: null }
    await boot([bare, fx.lilDudes.launch, fx.lilDudes.stats])
    mkBot()
    await h.text(`/nft ${bare.contract}`)
    const m = h.last("sendMessage")!
    expect((m.text as string).split("\n")[0]).toBe(`<b>${fx.lilDudes.launch.tokenName} · NFTX</b>`)
    expect(kbOf(m)[1]![2]).toEqual({
      text: "View",
      url: `https://go.makobot.xyz/n/x/${fx.lilDudes.launch.nftxSlug}`,
    })
  })

  it("keeps OpenSea and its link for a collection that has a page and an NFTX open", async () => {
    const fx = loadNftx()
    const both = { ...fx.lilDudes.collection, slug: "lil-dudes" }
    await boot([both, fx.lilDudes.launch, fx.lilDudes.stats])
    mkBot()
    await h.text(`/nft ${both.contract}`)
    const m = h.last("sendMessage")!
    expect((m.text as string).split("\n")[0]).toContain("· OpenSea</b>")
    expect(kbOf(m)[1]![2]).toEqual({ text: "View", url: "https://go.makobot.xyz/n/c/lil-dudes" })
  })

  it("shows Watching, green, for a collection the viewer already watches", async () => {
    await boot(hornet())
    mkBot()
    const u = await addUser(sql, 100)
    await watch(sql, { userId: u }, C)
    await h.text("/nft ink-hornet")
    const watchBtn = kbOf(h.last("sendPhoto"))[1]![0]!
    expect(watchBtn).toEqual({ text: "Watching", callback_data: `nws:${C}`, style: "success" })
  })

  it("gives a group a deep link for Watch", async () => {
    await boot(hornet())
    mkBot()
    await h.text("/nft ink-hornet", { chat: { id: -1001, type: "supergroup" } })
    const kb = kbOf(h.last("sendPhoto"))
    expect(kb[1]![0]).toEqual({ text: "Watch", url: `https://t.me/makoinkbot?start=wn_${C}` })
  })

  it("lists recent sales 10 to a page, pages with Newer and Older, and Back returns to the card", async () => {
    await boot(hornet())
    mkBot()
    await h.tap(`nr:${C}:1`, { photo: true })
    const p1 = h.last("editMessageCaption")!
    const lines = (p1.caption as string).split("\n")
    expect(lines[0]).toBe("<b>Recent sales · Ink Hornet</b>")
    expect(lines.filter((l) => l.startsWith("<code>#"))).toHaveLength(10)
    expect(lines[2]).toBe("<code>#1485   0.0014 ETH   10m</code>".replace("10m", "10m ago"))
    expect(lines.at(-1)).toBe("page 1 of 2")
    expect(texts(p1)).toEqual([["Older ›"], ["Back", "OpenSea"]])
    expect(kbOf(p1)[0]![0]!.callback_data).toBe(`nr:${C}:2`)
    expect(kbOf(p1)[1]![1]).toEqual({
      text: "OpenSea",
      url: "https://go.makobot.xyz/n/s/ink-hornet",
    })
    h.clear()
    await h.tap(`nr:${C}:2`, { photo: true })
    const p2 = h.last("editMessageCaption")!
    expect((p2.caption as string).split("\n").filter((l) => l.startsWith("<code>#"))).toHaveLength(
      4,
    )
    expect(texts(p2)).toEqual([["‹ Newer"], ["Back", "OpenSea"]])
    h.clear()
    await h.tap(kbOf(p2)[1]![0]!.callback_data!, { photo: true })
    expect(h.last("editMessageCaption")!.caption).toContain("<b>Ink Hornet · OpenSea</b>")
  })
})

describe("finding a collection", () => {
  it("opens the card when a known contract is pasted", async () => {
    await boot(hornet())
    mkBot()
    await h.text(C.toUpperCase().replace("0X", "0x"))
    expect(h.last("sendPhoto")!.caption).toContain("<b>Ink Hornet · OpenSea</b>")
    expect(h.last("sendMessage")).toBeUndefined()
  })

  it("opens the card when an OpenSea collection link is pasted", async () => {
    await boot(hornet())
    mkBot()
    await h.text("https://opensea.io/collection/ink-hornet")
    expect(h.last("sendPhoto")!.caption).toContain("<b>Ink Hornet · OpenSea</b>")
  })

  it("opens a bare slug in a DM and ignores it in a group", async () => {
    await boot(hornet())
    mkBot()
    await h.text("ink-hornet")
    expect(h.last("sendPhoto")!.caption).toContain("Ink Hornet")
    h.clear()
    await h.text("ink-hornet", { chat: { id: -1001, type: "supergroup" } })
    expect(h.calls).toEqual([])
  })

  it("says it could not find an address that is no token and no collection", async () => {
    await boot(hornet())
    mkBot()
    await h.text(addr(0x77))
    expect(h.last("sendMessage")!.text).toBe(NOT_FOUND)
  })

  it("the collection card and the picker leave out holders when owners is null", async () => {
    await boot([
      nftCollection({ contract: addr(0xc1), name: "WIRED", slug: "wired-a" }),
      nftStats({ contract: addr(0xc1), owners: null, floorWei: eth(0.001) }),
      nftCollection({ contract: addr(0xc2), name: "WIRED", slug: "wired-b" }),
      nftStats({ contract: addr(0xc2), owners: 5 }),
    ])
    mkBot()
    await h.text("/nft wired")
    expect(texts(h.last("sendMessage"))).toEqual([
      ["WIRED · 0x0000…00c2 · 5 holders"],
      ["WIRED · 0x0000…00c1"],
    ])
    await h.text(`/nft ${addr(0xc1)}`)
    const cap = h.last("sendPhoto")!.caption as string
    expect(cap).toContain("<code>floor    0.001 ETH")
    expect(cap).not.toContain("holders")
  })

  it("asks for 3 characters, and says it found nothing for a name nothing matches", async () => {
    await boot(hornet())
    mkBot()
    await h.text("/nft ab")
    expect(h.last("sendMessage")!.text).toBe("Send at least 3 characters")
    await h.text("/nft zzzzzz")
    expect(h.last("sendMessage")!.text).toBe(NOT_FOUND)
  })

  it("gives a pick list of full-width buttons when several collections match", async () => {
    await boot([
      nftCollection({ contract: addr(0xc1), name: "WIRED", slug: "wired-a" }),
      nftStats({ contract: addr(0xc1), owners: 212 }),
      nftCollection({ contract: addr(0xc2), name: "WIRED", slug: "wired-b" }),
      nftStats({ contract: addr(0xc2), owners: 5 }),
    ])
    mkBot()
    await h.text("/nft wired")
    const m = h.last("sendMessage")!
    expect(m.text).toBe('More than one collection matches "wired". Pick one:')
    expect(texts(m)).toEqual([
      ["WIRED · 0x0000…00c1 · 212 holders"],
      ["WIRED · 0x0000…00c2 · 5 holders"],
    ])
    expect(kbOf(m)[0]![0]!.callback_data).toBe(`nc:${addr(0xc1)}`)
    for (const row of texts(m)) expect(row[0]!.length).toBeLessThanOrEqual(34)
    h.clear()
    await h.tap(`nc:${addr(0xc1)}`)
    expect(h.last("sendPhoto")!.caption).toContain("<b>WIRED · OpenSea</b>")
  })
})

describe("lists", () => {
  const live = (
    contract: `0x${string}`,
    name: string,
    extra: Parameters<typeof nftCollection>[0] = {},
  ) => [
    nftCollection({ contract, name, slug: name.toLowerCase().replace(/ /g, "-"), ...extra }),
    nftDrop({ contract, stages: [] }),
    nftMint({
      contract,
      stageLabel: "FCFS",
      stageIndex: 2,
      minted: "1104",
      maxSupply: "2222",
      blockTimestamp: NOW - 600,
    }),
  ]

  it("Minting now lists passing collections and watched ones, never Chimera, as full-width rows with Back", async () => {
    await boot([
      ...live(addr(0xc1), "Ink Hornet"),
      ...live(addr(0xc2), "Pending One", { verdict: "pending" }),
      ...live(addr(0xc3), "Watched One", { verdict: "pending" }),
      ...live(addr(0xc4), "Chimera One", { launchpad: "chimera" }),
    ])
    mkBot()
    const u = await addUser(sql, 100)
    await watch(sql, { userId: u }, addr(0xc3))
    await h.tap("nl:m")
    const m = h.last("editMessageText")!
    expect(m.text).toBe(
      [
        "<b>Minting Now</b>",
        "",
        "NFT collections with an active mint stage are displayed below, regardless of your eligibility. Tap one of the buttons below to view more details about that collection.",
        "",
        "Percentage values are total mint progress. E.g., 50% is 50/100 mints.",
      ].join("\n"),
    )
    expect(texts(m)).toEqual([["Ink Hornet · FCFS · 49%"], ["Watched One · FCFS · 49%"], ["Back"]])
    expect(kbOf(m)[0]![0]!.callback_data).toBe(`nc:${addr(0xc1)}:m`)
    expect(kbOf(m).at(-1)![0]!.callback_data).toBe("nfts")
    for (const row of texts(m)) expect(row[0]!.length).toBeLessThanOrEqual(30)
  })

  it("sends a card from a list without waiting for Telegram to answer the tap", async () => {
    await boot([...live(addr(0xc1), "Ink Hornet")])
    mkBot()
    let release!: (v: boolean) => void
    h.on("answerCallbackQuery", () => new Promise((r) => (release = r)))
    await Promise.race([h.tap(`nc:${addr(0xc1)}:m`), new Promise((r) => setTimeout(r, 1000))])
    expect(h.last("sendPhoto")).toBeDefined()
    release(true)
  })

  it("a card opened from a list arrives as a new message without Back", async () => {
    await boot([...live(addr(0xc1), "Ink Hornet")])
    mkBot()
    await h.tap(`nc:${addr(0xc1)}:m`)
    const kb = kbOf(h.last("sendPhoto"))
    expect(kb.flat().some((b) => b.text === "Back")).toBe(false)
    expect(kb[0]![0]!.callback_data).toBe(`nw:${addr(0xc1)}:1h`)
  })

  it("Upcoming lists the next 7 days by start time", async () => {
    const stage = (label: string, at: number) => ({
      type: "signed_presale",
      label,
      priceWei: "0",
      startTime: at,
      endTime: null,
      maxPerWallet: null,
      allowlistCount: 100,
    })
    await boot([
      nftCollection({ contract: addr(0xc1), name: "Later", slug: "later" }),
      nftDrop({ contract: addr(0xc1), stages: [stage("GTD", Date.UTC(2026, 10, 3, 10) / 1000)] }),
      nftCollection({ contract: addr(0xc2), name: "Sooner", slug: "sooner" }),
      nftDrop({ contract: addr(0xc2), stages: [stage("GTD", Date.UTC(2026, 10, 2, 17) / 1000)] }),
      nftCollection({ contract: addr(0xc3), name: "Too Far", slug: "too-far" }),
      nftDrop({ contract: addr(0xc3), stages: [stage("GTD", Date.UTC(2026, 10, 30, 17) / 1000)] }),
    ])
    mkBot()
    // NOW = T0 + 40 days = Nov 1 2026 (T0 is 1,790,000,000 → Sep 21 2026 + 40d).
    await h.tap("nl:u")
    const m = h.last("editMessageText")!
    expect(m.text).toBe(
      [
        "<b>Upcoming Mints</b>",
        "",
        "NFT collections with a mint stage starting in the next 7 days. If you want to be notified of all mint stages of a collection, add it to your watchlist with /watch &lt;collection name&gt;.",
      ].join("\n"),
    )
    expect(texts(m)).toEqual([["Sooner · Nov 2 17:00 UTC"], ["Later · Nov 3 10:00 UTC"], ["Back"]])
  })

  it("opens a collection from Upcoming as the UPCOMING MINT alert, with its DM buttons", async () => {
    const stage = (label: string, at: number, price: string) => ({
      type: "signed_presale",
      label,
      priceWei: price,
      startTime: at,
      endTime: null,
      maxPerWallet: null,
      allowlistCount: 100,
    })
    const drop = nftDrop({
      stages: [stage("GTD", NOW + 26 * H, "0"), stage("Public", NOW + 30 * H, eth(0.0005))],
      blockTimestamp: NOW,
    })
    await boot([nftCollection({ name: "Ink Hornet" }), drop])
    mkBot()
    const user = await addUser(sql, 100)
    await watch(sql, { userId: user }, C)
    await h.tap(`nc:${C}:u`)
    const p = h.last("sendPhoto")!
    const alert = mintRules({ id: "x", p: drop } as never, null, {
      nft: state,
      now: () => NOW,
      prices: { usd: () => null, symbol: () => "ETH" },
    })[0]!
    expect(p.caption).toBe(renderNftAlert(alert.card as NftAlertCard))
    expect(p.caption).not.toContain("volume")
    const kb = kbOf(p)
    expect(texts(p)).toEqual([["View", "Watching", "Mute"], ["Remind me"]])
    expect(kb[0]!.slice(1).map((b) => b.callback_data)).toEqual([`nws:${C}`, `nm:${C}`])
    expect(kb[1]![0]!.callback_data).toBe(`nrm:${C}`)
  })

  it("says so when a list is empty", async () => {
    await boot(hornet())
    mkBot()
    await h.tap("nl:u")
    expect(h.last("editMessageText")!.text).toBe(
      "<b>Upcoming Mints</b>\n\nNo results in the next 7 days.",
    )
  })
})
