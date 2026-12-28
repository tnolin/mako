import { afterAll, beforeEach, describe, expect, inject, it, vi } from "vitest"
import type { Payload } from "../src/cards/card"
import type { ChainReader, Inspected } from "../src/chain"
import type { Sql } from "../src/db"
import { pollOnce } from "../src/delivery/poller"
import { createSender } from "../src/delivery/sender"
import { CONFIRM_TTL_S } from "../src/menus/live"
import { createSend } from "../src/platforms/telegram/send"
import { allOff, basicPreset } from "../src/settings"
import { saveUpcoming } from "../src/upcoming"
import { confirmLaunch, IMAGE_WAIT_MS } from "../src/upcoming-live"
import { addChat, addUser, feedsOn, listDeliveries, subscribe } from "./helpers/bot"
import { insertEvents, resetDb } from "./helpers/db"
import { addr, launch, nftCollection } from "./helpers/events"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness } from "./helpers/tg"
import { OPERATOR, prices, upcomingBot } from "./helpers/upcoming"

let sql: Sql
let h: Awaited<ReturnType<typeof upcomingBot>>["h"]
let now = 1_000_000
const X = "https://x.com/ExampleWorlds"
const POST = "https://x.com/ExampleWorlds/status/123"
const TOKEN = addr(0xd1)
const NFT = addr(0xd2)
const OTHER_TOKEN = addr(0xd3)
const OTHER_NFT = addr(0xd4)
const NO_CODE = addr(0xd5)
const PLAIN = addr(0xd6)
const GROUP = -1001

const chain: Record<string, Inspected> = {}
const reader: ChainReader = { inspect: async (a) => chain[a] ?? { kind: "none" } }
const token = (name: string, symbol: string, nft: string | null = null): Inspected => ({
  kind: "token",
  name,
  symbol,
  nft,
})
const nft = (name: string, symbol: string, tok: string | null = null): Inspected => ({
  kind: "nft",
  name,
  symbol,
  token: tok,
})

type B = { text: string; url?: string; callback_data?: string; style?: string }
const kbOf = (p: Record<string, any> | undefined) =>
  (p?.reply_markup?.inline_keyboard ?? []) as B[][]
const rows = async (alert = "golive") =>
  (await listDeliveries(sql)).filter((r) => r.alert === alert)
const upcoming = async () => (await sql`select * from bot.upcoming`)[0]!
const watches = async () => ({
  tokens: (
    await sql`select user_id::text as u, target from bot.subscriptions where kind = 'watch' order by 1`
  ).map((r) => r.target),
  chatTokens: (await sql`select chat_id::text as c, target from bot.chat_token_watches`).map(
    (r) => `${r.c}:${r.target}`,
  ),
  nfts: (await sql`select contract from bot.nft_watches order by id`).map((r) => r.contract),
})
const tapId = (kb: B[][], which: "ok" | "no") =>
  kb[0]!.find((b) => b.callback_data!.startsWith(`ul:${which}:`))!.callback_data!

async function setup(over: Parameters<typeof upcomingBot>[1] = {}) {
  h = (await upcomingBot(sql, { chain: reader, now: () => now, ...over })).h
}
/** Sends /live and returns the preview's buttons. */
async function preview(args: string) {
  h.clear()
  await h.text(`/live ${args}`, { from: OPERATOR })
  return h.last("sendMessage")!
}
async function confirm(args = `Example Worlds ${POST} ${TOKEN} ${NFT}`) {
  const p = await preview(args)
  await h.tap(tapId(kbOf(p), "ok"), { from: OPERATOR })
  return p
}

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(inject("databaseUrl"))
  now = 1_000_000
  for (const k of Object.keys(chain)) delete chain[k]
  chain[TOKEN] = token("Example Token", "EXW", NFT)
  chain[NFT] = nft("Example Worlds", "EXWN", TOKEN)
  chain[OTHER_TOKEN] = token("Other Token", "OTH")
  chain[OTHER_NFT] = nft("Other Worlds", "OTHN")
  chain[PLAIN] = { kind: "other" }
  await saveUpcoming(sql, {
    slug: "example_worlds",
    name: "Example Worlds",
    description: null,
    imageFileId: "FILE1",
    x: X,
    website: "https://example.org/",
  })
  await setup()
})
afterAll(() => sql.end())

describe("/live preview", () => {
  it("shows both addresses, the announcement and who gets it, with Confirm and Cancel", async () => {
    const u1 = await addUser(sql, 201)
    await sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${u1})`
    await addChat(sql, GROUP, "supergroup")
    await sql`insert into bot.upcoming_watches (slug, chat_id) values ('example_worlds', ${GROUP})`
    const m = await preview(`Example Worlds ${POST} ${TOKEN}`)
    expect(m.text).toBe(
      `<b>Confirm Example Worlds?</b>\nAnnouncement: <a href="${POST}">@ExampleWorlds's post</a>\n\nToken · Example Token · $EXW\n<code>${TOKEN}</code>\nNFT · Example Worlds · EXWN\n<code>${NFT}</code>\n\nThis goes to 1 user and 1 group.`,
    )
    expect(kbOf(m)[0]!.map((b) => b.text)).toEqual(["Confirm", "Cancel"])
    expect(await watches()).toEqual({ tokens: [], chatTokens: [], nfts: [] })
  })

  it("a token, an NFT, a DN404 pair from either side, and two unrelated addresses", async () => {
    expect((await preview(`Example Worlds ${POST} ${OTHER_TOKEN}`)).text).toMatch(
      /^<b>Confirm Example Worlds\?<\/b>\n.*\n\nToken · Other Token · \$OTH\n.*\n\nThis goes/s,
    )
    expect((await preview(`Example Worlds ${POST} ${OTHER_NFT}`)).text).not.toContain("Token ·")
    for (const a of [TOKEN, NFT]) {
      const t = (await preview(`Example Worlds ${POST} ${a}`)).text
      expect(t).toContain(
        `Token · Example Token · $EXW\n<code>${TOKEN}</code>\nNFT · Example Worlds · EXWN\n<code>${NFT}</code>`,
      )
    }
    const both = (await preview(`Example Worlds ${POST} ${OTHER_TOKEN} ${OTHER_NFT}`)).text
    expect(both).toContain(OTHER_TOKEN)
    expect(both).toContain(OTHER_NFT)
  })

  it("refuses bad links, bad addresses and mismatched pairs, and stores nothing", async () => {
    const bad = [
      "",
      "Example Worlds",
      `Example Worlds http://x.com/a/status/1 ${TOKEN}`,
      `Example Worlds https://example.org/a ${TOKEN}`,
      `Example Worlds ${POST}`,
      `Example Worlds ${POST} 0x1234`,
      `Example Worlds ${POST} ${TOKEN} ${NFT} ${OTHER_NFT}`,
      `Unknown Name ${POST} ${TOKEN}`,
      `Example Worlds ${POST} ${NO_CODE}`,
      `Example Worlds ${POST} ${PLAIN}`,
      `Example Worlds ${POST} ${OTHER_TOKEN} ${TOKEN}`,
      `Example Worlds ${POST} ${TOKEN} ${OTHER_NFT}`,
    ]
    for (const b of bad) {
      const m = await preview(b)
      expect(m.reply_markup, b).toBeUndefined()
    }
    expect((await preview(`Example Worlds ${POST} ${NO_CODE}`)).text).toBe(
      `${NO_CODE} has no contract code.`,
    )
    expect((await preview(`Example Worlds ${POST} ${PLAIN}`)).text).toBe(
      `${PLAIN} is neither a token nor an NFT.`,
    )
    expect((await preview(`Example Worlds ${POST} ${TOKEN} ${OTHER_NFT}`)).text).toBe(
      "Those two addresses are not a pair.",
    )
    expect((await preview(`Example Worlds ${POST} ${OTHER_TOKEN} ${TOKEN}`)).text).toBe(
      "Send one token and one NFT at most.",
    )
    expect((await upcoming()).live_at).toBeNull()
  })

  it("names and symbols from the contract are escaped", async () => {
    chain[OTHER_TOKEN] = token("<b>Bad</b> & Co", "<X>")
    const t = (await preview(`Example Worlds ${POST} ${OTHER_TOKEN}`)).text
    expect(t).toContain("Token · &lt;b&gt;Bad&lt;/b&gt; &amp; Co · $&lt;X&gt;")
  })

  it("answers nobody else, in a group, or with the setting empty", async () => {
    h.clear()
    await h.text(`/live Example Worlds ${POST} ${TOKEN}`, { from: 5 })
    await h.text(`/live Example Worlds ${POST} ${TOKEN}`, {
      from: OPERATOR,
      chat: { id: GROUP, type: "supergroup", title: "G" },
    })
    const none = () => h.calls.filter((c) => JSON.stringify(c.payload).match(/Confirm|ul:ok/))
    expect(none()).toHaveLength(0)
    await setup({ operatorId: undefined })
    await h.text(`/live Example Worlds ${POST} ${TOKEN}`, { from: OPERATOR })
    expect(none()).toHaveLength(0)
  })
})

describe("Confirm", () => {
  async function watchers() {
    const u1 = await addUser(sql, 201)
    const u2 = await addUser(sql, 202)
    const blocked = await addUser(sql, 203)
    await sql`update bot.users set blocked_at = now() where id = ${blocked}`
    for (const id of [u1, u2, blocked])
      await sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${id})`
    await addChat(sql, GROUP, "supergroup")
    await addChat(sql, -1002, "group", undefined, { active: false })
    await sql`update bot.chats set paused_reason = 'rights' where chat_id = -1002`
    await addChat(sql, -1003, "group")
    await sql`update bot.chats set removed_at = now() where chat_id = -1003`
    for (const c of [GROUP, -1002, -1003])
      await sql`insert into bot.upcoming_watches (slug, chat_id) values ('example_worlds', ${c})`
    return { u1, u2 }
  }

  it("stores the addresses and queues one card per watcher, none for blocked, paused or removed ones", async () => {
    await watchers()
    await confirm()
    const u = await upcoming()
    expect(u).toMatchObject({ token: TOKEN, nft: NFT, announcement_url: POST })
    expect(u.live_at).not.toBeNull()
    const d = await rows()
    expect(d.map((r) => `${r.chat_id}:${r.chat_type}:${r.priority}:${r.status}`).sort()).toEqual([
      "-1001:supergroup:0:pending",
      "201:private:0:pending",
      "202:private:0:pending",
    ])
    const dm = d.find((r) => r.chat_id === "201")!.card as Extract<Payload, { type: "photo" }>
    expect(dm.type).toBe("photo")
    expect(dm.image).toEqual({ fileId: "FILE1" })
    expect(dm.html).toBe(
      `<b>EXAMPLE WORLDS IS LIVE</b>\n\nThe official collection just launched on Ink, announced by <a href="${POST}">@ExampleWorlds</a>.\n\n<b>⚠ Other contracts may use this name. Check the address before you buy.</b>\n\nNFT\n<code>${NFT}</code>\n\nToken\n<code>${TOKEN}</code>`,
    )
    expect(dm.buttons).toEqual([
      [
        { text: "Watching", data: "uw:example_worlds", on: true },
        { text: "Explorer", url: `https://go.makobot.xyz/n/a/${NFT}` },
        { text: "Token", url: `https://go.makobot.xyz/t/${TOKEN}?new=1` },
      ],
      [
        { text: "Official X", url: X },
        { text: "Website", url: "https://example.org/" },
      ],
    ])
    const grp = d.find((r) => r.chat_id === String(GROUP))!.card as Extract<
      Payload,
      { type: "photo" }
    >
    expect(grp.buttons![0]![0]).toEqual({
      text: "Watch",
      url: "https://t.me/makoinkbot?start=u_example_worlds",
    })
    // Both watches exist for every watcher, blocked or not, and for the chats.
    const w = await watches()
    expect(w.tokens).toHaveLength(3)
    expect(w.nfts).toHaveLength(3 + 3)
    expect(w.chatTokens).toHaveLength(3)
    expect(h.last("sendMessage")!.text).toBe("Confirmed. Sent to 2 users and 1 group.")
  })

  it("a token alone says token and has no OpenSea button; an NFT alone has no Token button", async () => {
    const { u1 } = await watchers()
    void u1
    await confirm(`Example Worlds ${POST} ${OTHER_TOKEN}`)
    const dm = async () =>
      (await rows()).find((r) => r.chat_id === "201")!.card as Extract<Payload, { type: "photo" }>
    let c = await dm()
    expect(c.html).toContain("The official token just launched on Ink")
    expect(c.html).not.toContain("NFT\n")
    expect(c.buttons![0]!.map((b) => b.text)).toEqual(["Watching", "Token"])
    await sql`delete from bot.deliveries`
    await sql`update bot.upcoming set live_at = null, token = null, nft = null`
    await confirm(`Example Worlds ${POST} ${OTHER_NFT}`)
    c = await dm()
    expect(c.html).not.toContain("Token\n")
    expect(c.buttons![0]!.map((b) => b.text)).toEqual(["Watching", "Explorer"])
  })

  it("a launch without an image sends text, and one without a website has no Website button", async () => {
    await saveUpcoming(sql, {
      slug: "example_worlds",
      name: "Example Worlds",
      description: null,
      imageFileId: null,
      x: X,
      website: null,
    })
    await sql`update bot.upcoming set image_file_id = null, website = null`
    await watchers()
    await confirm()
    const c = (await rows()).find((r) => r.chat_id === "201")!.card as Extract<
      Payload,
      { type: "text" }
    >
    expect(c.type).toBe("text")
    expect(c.buttons![1]).toEqual([{ text: "Official X", url: X }])
  })

  it("a second tap, and a repeated /live, send nothing twice", async () => {
    await watchers()
    const p = await confirm()
    const before = await listDeliveries(sql)
    await h.tap(tapId(kbOf(p), "ok"), { from: OPERATOR })
    expect(h.last("answerCallbackQuery")!.text).toMatch(/expired/)
    await confirm()
    expect(h.last("sendMessage")!.text).toBe("Nothing changed: those addresses are already stored.")
    expect((await listDeliveries(sql)).map((r) => r.id)).toEqual(before.map((r) => r.id))
  })

  it("a restart between the tap and the send leaves one card each", async () => {
    await watchers()
    await confirm()
    await sql`update bot.deliveries set status = 'sent' where chat_id = 201`
    // The process starts over and the launch is confirmed again with the same addresses.
    const again = await confirmLaunch({ sql, linksBase: "https://go.makobot.xyz" }, "makoinkbot", {
      slug: "example_worlds",
      announcementUrl: POST,
      token: TOKEN,
      nft: NFT,
    })
    expect(again.result).toBe("same")
    expect(await rows()).toHaveLength(3)
  })

  it("expires after 10 minutes", async () => {
    await watchers()
    const p = await preview(`Example Worlds ${POST} ${TOKEN}`)
    now += CONFIRM_TTL_S + 1
    await h.tap(tapId(kbOf(p), "ok"), { from: OPERATOR })
    expect(h.last("answerCallbackQuery")!.text).toMatch(/expired/)
    expect((await upcoming()).live_at).toBeNull()
    expect(await rows()).toHaveLength(0)
    // Just inside the window it works.
    const q = await preview(`Example Worlds ${POST} ${TOKEN}`)
    now += CONFIRM_TTL_S
    await h.tap(tapId(kbOf(q), "ok"), { from: OPERATOR })
    expect((await upcoming()).live_at).not.toBeNull()
  })

  it("Cancel confirms nothing, and only the operator's tap counts", async () => {
    await watchers()
    const p = await preview(`Example Worlds ${POST} ${TOKEN}`)
    await h.tap(tapId(kbOf(p), "ok"), { from: 5 })
    await h.tap(tapId(kbOf(p), "ok"), {
      from: OPERATOR,
      chat: { id: GROUP, type: "supergroup", title: "G" },
    })
    expect((await upcoming()).live_at).toBeNull()
    await h.tap(tapId(kbOf(p), "no"), { from: OPERATOR })
    expect((await upcoming()).live_at).toBeNull()
    await h.tap(tapId(kbOf(p), "ok"), { from: OPERATOR })
    expect((await upcoming()).live_at).toBeNull()
    expect(await rows()).toHaveLength(0)
  })

  it("someone who already watched or muted an address ends up watching it once, and gets the card", async () => {
    const { u1, u2 } = await watchers()
    await subscribe(sql, u1, "watch", TOKEN)
    await subscribe(sql, u2, "mute", TOKEN)
    await sql`insert into bot.nft_watches (user_id, contract) values (${u1}, ${NFT})`
    await sql`insert into bot.collection_mutes (user_id, contract) values (${u2}, ${NFT})`
    await confirm()
    expect(
      await sql`select user_id::text from bot.subscriptions where target = ${TOKEN} and kind = 'watch' and user_id in (${u1}, ${u2})`,
    ).toHaveLength(2)
    expect(await sql`select 1 from bot.subscriptions where kind = 'mute'`).toHaveLength(0)
    expect(await sql`select 1 from bot.collection_mutes`).toHaveLength(0)
    expect(
      await sql`select 1 from bot.nft_watches where user_id = ${u1} and contract = ${NFT}`,
    ).toHaveLength(1)
    expect((await rows()).map((r) => r.chat_id)).toContain("201")
    expect((await rows()).map((r) => r.chat_id)).toContain("202")
  })

  it("copied watches ignore the limits", async () => {
    const { u1 } = await watchers()
    for (let i = 0; i < 50; i++) {
      await sql`insert into bot.nft_watches (user_id, contract) values (${u1}, ${addr(0x2000 + i)})`
      await sql`insert into bot.subscriptions (user_id, kind, target) values (${u1}, 'watch', ${addr(0x3000 + i)})`
    }
    await confirm()
    expect(await sql`select 1 from bot.nft_watches where user_id = ${u1}`).toHaveLength(51)
    expect(
      await sql`select 1 from bot.subscriptions where user_id = ${u1} and kind = 'watch'`,
    ).toHaveLength(51)
  })

  it("the card goes first in the queue and is not dropped as late", async () => {
    const u1 = await addUser(sql, 201)
    await sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${u1})`
    await sql`insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card)
      values (201, 'private', 'new', 'n1', 5, now() - interval '1 minute', '{"type":"text","html":"x"}')`
    await confirm()
    await sql`update bot.deliveries set event_ts = now() - interval '20 minutes' where alert = 'golive'`
    const sent: string[] = []
    const sender = createSender({
      sql,
      send: async (r) => (sent.push(r.alert), { ok: true }),
      notify: async () => {},
      log: () => {},
      report: vi.fn(),
    })
    await sender.tick()
    expect(sent).toEqual(["golive"])
  })
})

describe("a group that never ran /setup", () => {
  it("gets the card and the count, while a paused group does not", async () => {
    await addChat(sql, -1004, "group", undefined, { active: false })
    await addChat(sql, -1005, "group", undefined, { active: false })
    await sql`update bot.chats set paused_reason = 'topic' where chat_id = -1005`
    for (const c of [-1004, -1005])
      await sql`insert into bot.upcoming_watches (slug, chat_id) values ('example_worlds', ${c})`
    await confirm()
    expect((await rows()).map((r) => r.chat_id)).toEqual(["-1004"])
    expect(h.last("sendMessage")!.text).toBe("Confirmed. Sent to 0 users and 1 group.")
  })
})

describe("the card's image", () => {
  const items = (impl: () => Promise<unknown>) => ({ collection: vi.fn(impl) }) as never

  it("uses the collection's own image and OpenSea page when OpenSea has them", async () => {
    await setup({
      items: items(async () => ({
        slug: "example-worlds",
        imageUrl: "https://img.example/c.png",
        name: "x",
      })),
    })
    const u1 = await addUser(sql, 201)
    await sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${u1})`
    await confirm()
    const c = (await rows())[0]!.card as Extract<Payload, { type: "photo" }>
    expect(c.image).toEqual({ url: "https://img.example/c.png" })
    expect(c.fallback).toEqual({ fileId: "FILE1" })
    expect(c.buttons![0]![1]).toEqual({
      text: "OpenSea",
      url: `https://go.makobot.xyz/n/c/example-worlds`,
    })
  })

  it("falls back to the launch's image when OpenSea has none or fails", async () => {
    const u1 = await addUser(sql, 201)
    await sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${u1})`
    await setup({ items: items(async () => "unavailable") })
    await confirm()
    expect(((await rows())[0]!.card as Extract<Payload, { type: "photo" }>).image).toEqual({
      fileId: "FILE1",
    })
  })

  it("never waits more than 3 seconds for OpenSea", async () => {
    const u1 = await addUser(sql, 201)
    await sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${u1})`
    await setup({ items: items(() => new Promise(() => {})) })
    const t0 = Date.now()
    await confirm()
    const took = Date.now() - t0
    expect(took).toBeGreaterThanOrEqual(IMAGE_WAIT_MS - 50)
    expect(took).toBeLessThan(IMAGE_WAIT_MS + 1500)
    expect(((await rows())[0]!.card as Extract<Payload, { type: "photo" }>).image).toEqual({
      fileId: "FILE1",
    })
  })
})

describe("after the launch", () => {
  it("/t, the link and /watch show the live card, and Watch adds the normal watches", async () => {
    await watchers2()
    await confirm()
    h.clear()
    await h.text("/t example worlds", { from: 300 })
    const p = h.last("sendPhoto")!
    expect(p.caption).toContain("EXAMPLE WORLDS IS LIVE")
    expect(kbOf(p)[0]![0]).toEqual({ text: "Watch", callback_data: "uw:example_worlds" })
    await addUser(sql, 300)
    await h.tap("uw:example_worlds", { from: 300, keyboard: kbOf(p) })
    expect(h.last("answerCallbackQuery")!.text).toMatch(/^Watching/)
    expect((await watches()).nfts).toContain(NFT)
    expect(
      await sql`select 1 from bot.subscriptions u join bot.users x on x.id = u.user_id where x.platform_user_id = 300 and u.target = ${TOKEN}`,
    ).toHaveLength(1)
    // The watch after the launch is a normal one: nothing is added to the upcoming list.
    expect(
      await sql`select 1 from bot.upcoming_watches w join bot.users x on x.id = w.user_id where x.platform_user_id = 300`,
    ).toHaveLength(0)
    await h.tap("uw:example_worlds", { from: 300, keyboard: kbOf(p) })
    expect((await watches()).nfts).toEqual([NFT])
    await h.text("/start u_example_worlds", { from: 301 })
    expect(h.calls.some((c) => c.payload.caption?.includes("IS LIVE"))).toBe(true)
    expect((await watches()).nfts).toContain(NFT)
    // Watched NFTs no longer lists the launch as upcoming.
    await h.tap("nwl", { from: 301 })
    expect(JSON.stringify(h.last("editMessageText"))).not.toContain("upcoming")
  })

  it("/t sends the launch's image when the collection's image is refused", async () => {
    await setup({
      items: {
        collection: async () => ({ slug: "ew", imageUrl: "https://img.example/c.svg", name: "x" }),
      } as never,
    })
    await watchers2()
    await confirm()
    h.clear()
    h.on("sendPhoto", (p: Record<string, any>) =>
      p.photo === "https://img.example/c.svg"
        ? { error: "Bad Request: WEBPAGE_CURL_FAILED" }
        : { message_id: 1 },
    )
    await h.text("/t example worlds", { from: 300 })
    expect(h.calls.filter((c) => c.method === "sendPhoto").map((c) => c.payload.photo)).toEqual([
      "https://img.example/c.svg",
      "FILE1",
    ])
    expect(h.last("sendMessage")).toBeUndefined()
  })

  async function watchers2() {
    const u1 = await addUser(sql, 201)
    await sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${u1})`
  }
})

describe("verification", () => {
  const verified = async () =>
    (
      await sql<{ kind: string; address: string }[]>`
        select kind, address from bot.verified where address = any(${[TOKEN, NFT, OTHER_TOKEN, OTHER_NFT]})
        order by address, kind`
    ).map((r) => `${r.kind}:${r.address}`)

  it("/live verifies both addresses, and only on Confirm", async () => {
    await preview(`Example Worlds ${POST} ${TOKEN} ${NFT}`)
    expect(await verified()).toEqual([])
    await confirm()
    expect(await verified()).toEqual([`token:${TOKEN}`, `nft:${NFT}`])
  })

  it("/live saves the names and tickers it read from the chain", async () => {
    await confirm()
    const rows = await sql`
      select address, name, ticker from bot.verified where address = any(${[TOKEN, NFT]})
      order by kind`
    expect(rows.map((r) => [r.address, r.name, r.ticker])).toEqual([
      [NFT, "Example Worlds", "EXWN"],
      [TOKEN, "Example Token", "EXW"],
    ])
  })

  it("a correction verifies the new address and removes the one it replaces", async () => {
    await confirm(`Example Worlds ${POST} ${TOKEN}`)
    await confirm(`Example Worlds ${POST} ${OTHER_TOKEN} ${OTHER_NFT}`)
    expect(await verified()).toEqual([`token:${OTHER_TOKEN}`, `nft:${OTHER_NFT}`])
  })
})

describe("correction", () => {
  it("a new address replaces the stored one and sends ADDRESS CORRECTED", async () => {
    const u1 = await addUser(sql, 201)
    await sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${u1})`
    await confirm(`Example Worlds ${POST} ${TOKEN}`)
    expect((await upcoming()).token).toBe(TOKEN)
    const p = await preview(`Example Worlds ${POST} ${OTHER_TOKEN} ${OTHER_NFT}`)
    expect(p.text).toMatch(/^<b>Correct Example Worlds\?<\/b>/)
    await h.tap(tapId(kbOf(p), "ok"), { from: OPERATOR })
    expect(await upcoming()).toMatchObject({ token: OTHER_TOKEN, nft: OTHER_NFT })
    const d = await rows()
    expect(d).toHaveLength(2)
    const fix = d.find((r) => r.dedupe_key.includes(OTHER_NFT))!.card as Extract<
      Payload,
      { type: "photo" }
    >
    expect(fix.html.startsWith("<b>ADDRESS CORRECTED</b>")).toBe(true)
    expect(fix.html).toContain(OTHER_TOKEN)
    expect(fix.html).not.toContain(TOKEN)
    const w = await watches()
    expect(w.tokens).toEqual([OTHER_TOKEN])
    expect(w.nfts).toEqual([OTHER_NFT])
    expect(h.last("sendMessage")!.text).toBe("Corrected. Sent to 1 user and 0 groups.")
  })
})

describe("watches Confirm makes", () => {
  const follow = (id: string | number) =>
    sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${id})`
  const count = async (q: PromiseLike<ArrayLike<unknown>>) => (await q).length

  it("turn the upcoming watch into normal watches and delete it, so the launch is listed once", async () => {
    const u1 = await addUser(sql, 201)
    await follow(u1)
    await addChat(sql, GROUP, "supergroup")
    await sql`insert into bot.upcoming_watches (slug, chat_id) values ('example_worlds', ${GROUP})`
    await confirm()
    expect(await sql`select 1 from bot.upcoming_watches`).toHaveLength(0)
    expect(await sql`select 1 from bot.nft_watches where user_id = ${u1}`).toHaveLength(1)
    expect(await sql`select 1 from bot.nft_watches where chat_id = ${GROUP}`).toHaveLength(1)
    expect(await sql`select 1 from bot.chat_token_watches where chat_id = ${GROUP}`).toHaveLength(1)
    h.clear()
    await h.tap("nwl", { from: 201 })
    const list = JSON.stringify(h.last("editMessageText"))
    expect(list).not.toContain("upcoming")
    expect(list.match(/nwl:rm:/g)).toHaveLength(1)
    expect((await rows()).map((r) => r.chat_id).sort()).toEqual(["-1001", "201"])
  })

  it("leave a watch the person already had as it is: one row, no second alert, still the card", async () => {
    const u1 = await addUser(sql, 201)
    await follow(u1)
    await sql`insert into bot.nft_watches (user_id, contract) values (${u1}, ${NFT})`
    await subscribe(sql, u1, "watch", TOKEN)
    await confirm()
    expect(await sql`select 1 from bot.nft_watches where user_id = ${u1}`).toHaveLength(1)
    expect(
      await sql`select 1 from bot.subscriptions where user_id = ${u1} and kind = 'watch'`,
    ).toHaveLength(1)
    expect(await rows()).toHaveLength(1)
  })

  it("are the only ones a correction removes from the wrong address", async () => {
    const made = await addUser(sql, 201)
    const own = await addUser(sql, 202)
    await follow(made)
    await follow(own)
    await sql`insert into bot.nft_watches (user_id, contract) values (${own}, ${NFT})`
    await subscribe(sql, own, "watch", TOKEN)
    await addChat(sql, GROUP, "supergroup")
    await sql`insert into bot.upcoming_watches (slug, chat_id) values ('example_worlds', ${GROUP})`
    await confirm()
    const p = await preview(`Example Worlds ${POST} ${OTHER_TOKEN} ${OTHER_NFT}`)
    await h.tap(tapId(kbOf(p), "ok"), { from: OPERATOR })
    const has = (col: string, id: string | number, target: string) =>
      col === "nft"
        ? count(
            sql`select 1 from bot.nft_watches where (user_id = ${id} or chat_id = ${id}) and contract = ${target}`,
          )
        : count(
            sql`select 1 from bot.subscriptions where user_id = ${id} and kind = 'watch' and target = ${target}`,
          )
    expect(await has("nft", made, NFT)).toBe(0)
    expect(await has("tok", made, TOKEN)).toBe(0)
    expect(await has("nft", made, OTHER_NFT)).toBe(1)
    expect(await has("tok", made, OTHER_TOKEN)).toBe(1)
    // The person's own watches stay on the old address and they also get the new one.
    expect(await has("nft", own, NFT)).toBe(1)
    expect(await has("tok", own, TOKEN)).toBe(1)
    expect(await has("nft", own, OTHER_NFT)).toBe(1)
    // The group's watches came from Confirm: gone from the old address, on the new one.
    expect(await has("nft", GROUP, NFT)).toBe(0)
    expect(await has("nft", GROUP, OTHER_NFT)).toBe(1)
    expect(
      await sql`select 1 from bot.chat_token_watches where chat_id = ${GROUP} and target = ${TOKEN}`,
    ).toHaveLength(0)
    expect(
      await sql`select 1 from bot.chat_token_watches where chat_id = ${GROUP} and target = ${OTHER_TOKEN}`,
    ).toHaveLength(1)
    expect((await rows()).filter((r) => r.dedupe_key.includes(OTHER_NFT))).toHaveLength(3)
  })
})

describe("a name is not an address", () => {
  it("a token or collection that only shares the name sends no alert and changes no address", async () => {
    const u1 = await addUser(sql, 201, allOff(feedsOn("private")))
    await sql`insert into bot.upcoming_watches (slug, user_id) values ('example_worlds', ${u1})`
    await insertEvents(sql, [
      launch({ token: addr(0xe1), ticker: "EXW", name: "Example Worlds", blockNumber: "1000" }),
      nftCollection({ slug: "example-worlds", name: "Example Worlds" }),
    ])
    await sql`insert into bot.state (key, value) values ('events_cursor', '0') on conflict do nothing`
    await pollOnce({ sql, prices, log: () => {}, report: vi.fn(), readHolds: async () => null })
    expect(await rows("new")).toHaveLength(0)
    expect((await listDeliveries(sql)).filter((r) => r.chat_id === "201")).toHaveLength(0)
    expect(await upcoming()).toMatchObject({ token: null, nft: null, live_at: null })
    expect(await watches()).toEqual({ tokens: [], chatTokens: [], nfts: [] })
  })
})

describe("sending the card", () => {
  async function send(payload: Payload, respond?: Parameters<ReturnType<typeof harness>["on"]>[1]) {
    const { bot } = await botWithApi()
    const calls = bot.calls
    if (respond) bot.on("sendPhoto", respond)
    const s = createSend(bot.api, {
      linksBase: "https://go.makobot.xyz",
      botUsername: "makoinkbot",
      images: testImages().images,
    })
    const r = await s({
      id: "i",
      chat_id: "201",
      chat_type: "private",
      thread_id: null,
      alert: "golive",
      token: null,
      card: payload,
      attempts: 0,
    })
    return { r, calls }
  }
  async function botWithApi() {
    const { createBot } = await import("../src/platforms/telegram/bot")
    const b = createBot({
      token: "1:t",
      botInfo: BOT_INFO,
      sql,
      prices,
      log: () => {},
      report: vi.fn(),
      linksBase: "x",
      images: testImages().images,
    })
    const hh = harness(b)
    return { bot: { ...hh, api: b.api } }
  }
  const photo: Payload = {
    type: "photo",
    html: "<b>x</b>",
    image: { fileId: "F" },
    buttons: [
      [
        { text: "Watching", data: "uw:a", on: true },
        { text: "Official X", url: X },
      ],
    ],
  }

  it("sends a photo with the card as caption and the green button", async () => {
    const { r, calls } = await send(photo)
    expect(r).toEqual({ ok: true, photo: true })
    const p = calls.find((c) => c.method === "sendPhoto")!.payload
    expect(p.photo).toBe("F")
    expect(p.caption).toBe("<b>x</b>")
    expect(p.reply_markup.inline_keyboard[0][0]).toEqual({
      text: "Watching",
      callback_data: "uw:a",
      style: "success",
    })
  })

  const withBackup: Payload = {
    ...photo,
    image: { url: "https://img.example/c.svg" },
    fallback: { fileId: "FILE1" },
  }
  const refuseSvg = (p: Record<string, any>) =>
    p.photo === "https://img.example/c.svg"
      ? { error: "Bad Request: WEBPAGE_CURL_FAILED" }
      : { message_id: 1 }

  it("tries the launch's image when the collection's is refused, even for an unlisted rejection", async () => {
    const { r, calls } = await send(withBackup, refuseSvg)
    expect(r).toEqual({ ok: true, photo: true })
    expect(calls.filter((c) => c.method === "sendPhoto").map((c) => c.payload.photo)).toEqual([
      "https://img.example/c.svg",
      "FILE1",
    ])
    expect(calls.some((c) => c.method === "sendMessage")).toBe(false)
  })

  it("goes as text when both images are refused, and stops at a failure about the recipient", async () => {
    const both = await send(withBackup, () => ({ error: "Bad Request: WEBPAGE_CURL_FAILED" }))
    expect(both.r).toEqual({ ok: true })
    expect(both.calls.some((c) => c.method === "sendMessage")).toBe(true)
    const blocked = await send(withBackup, () => ({
      error: "Forbidden: bot was blocked by the user",
    }))
    expect(blocked.r).toMatchObject({ ok: false, kind: "blocked" })
    expect(blocked.calls.filter((c) => c.method === "sendPhoto")).toHaveLength(1)
  })

  it("sends the card as text when Telegram rejects the image, and keeps real failures failing", async () => {
    const bad = await send(photo, () => ({
      error: "Bad Request: wrong file identifier/HTTP URL specified",
    }))
    expect(bad.r).toEqual({ ok: true })
    expect(bad.calls.some((c) => c.method === "sendMessage" && c.payload.text === "<b>x</b>")).toBe(
      true,
    )
    const blocked = await send(photo, () => ({ error: "Forbidden: bot was blocked by the user" }))
    expect(blocked.r).toMatchObject({ ok: false, kind: "blocked" })
    expect(blocked.calls.some((c) => c.method === "sendMessage")).toBe(false)
  })
})
