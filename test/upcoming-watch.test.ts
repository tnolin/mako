import type { AddressInfo } from "node:net"
import { afterAll, beforeEach, describe, expect, inject, it } from "vitest"
import { moveChat } from "../src/chat-move"
import type { Sql } from "../src/db"
import { createLinkServer, logUpcomingClick } from "../src/links"
import { NOT_FOUND, popup, WATCH_LIMIT } from "../src/menus/copy"
import { deleteUserData } from "../src/menus/users"
import { loadNftState } from "../src/nft/state"
import { watch } from "../src/nft/watches"
import { saveUpcoming } from "../src/upcoming"
import { addChat, addUser } from "./helpers/bot"
import { insertEvents, resetDb } from "./helpers/db"
import { addr, launch, nftCollection } from "./helpers/events"
import { upcomingBot } from "./helpers/upcoming"

let sql: Sql
let h: Awaited<ReturnType<typeof upcomingBot>>["h"]
const X = "https://x.com/ExampleWorlds"
const DM = 100
const GROUP = { id: -1001, type: "supergroup" as const, title: "G" }
const NFT = addr(0xc1)
const TOKEN = addr(0xa1)
type B = { text: string; url?: string; callback_data?: string; style?: string }
const kbOf = (p: Record<string, any> | undefined) =>
  (p?.reply_markup?.inline_keyboard ?? []) as B[][]
const watches = async () =>
  (await sql`select user_id::text, chat_id::text from bot.upcoming_watches order by id`).map((r) =>
    r.user_id ? `u${r.user_id}` : `c${r.chat_id}`,
  )
const add = (name = "Example Worlds", over: Partial<Parameters<typeof saveUpcoming>[1]> = {}) =>
  saveUpcoming(sql, {
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
    name,
    description: null,
    imageFileId: null,
    x: X,
    website: "https://example.org/",
    ...over,
  })

const OFFER = (extra = "") =>
  `<b>Example Worlds</b>\n\n${extra}It hasn't launched yet. <b>Tap Watch so you don't miss it.</b> Once the official collection is live, I'll send you the contract address so you're among the first to get it. You can also follow their official X page below, where they'll announce the launch.\n\nJoin the MAKO community to stay on top of NFTs and tokens moving on Ink: @MakoOnInk`

async function boot() {
  await insertEvents(sql, [
    nftCollection({ slug: "example-worlds", name: "Example Worlds" }),
    launch({ token: TOKEN, ticker: "EXW", name: "Example Worlds" }),
  ])
  h = (await upcomingBot(sql)).h
}

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(inject("databaseUrl"))
  await add()
  await boot()
})
afterAll(() => sql.end())

describe("watching a launch by name", () => {
  it("the watch link watches at once and replies with the card", async () => {
    await h.text("/start u_example_worlds", { from: DM })
    expect(await watches()).toHaveLength(1)
    const m = h.calls.find((c) => c.payload.text?.startsWith("<b>Watching"))!.payload
    expect(m.text).toBe(
      OFFER()
        .replace("<b>Example Worlds</b>\n\n", "<b>Watching Example Worlds</b>\n\n")
        .replace(" <b>Tap Watch so you don't miss it.</b>", ""),
    )
    expect(m.parse_mode).toBe("HTML")
    expect(kbOf(m)).toEqual([
      [{ text: "Watching", callback_data: "uw:example_worlds", style: "success" }],
      [
        { text: "Official X", url: X },
        { text: "Website", url: "https://example.org/" },
      ],
    ])
    // The same link again is not a second watch.
    await h.text("/start u_example_worlds", { from: DM })
    expect(await watches()).toHaveLength(1)
  })

  it("an unknown slug says nothing was found", async () => {
    await h.text("/start u_nothing_here", { from: DM })
    expect(h.calls.some((c) => c.payload.text === NOT_FOUND)).toBe(true)
    expect(await watches()).toEqual([])
  })

  it("/watch takes the launch before the token and the collection of the same name", async () => {
    for (const t of ["Example Worlds", "example-worlds", "EXAMPLE  worlds!"]) {
      await h.text(`/watch ${t}`, { from: DM })
    }
    expect(await watches()).toHaveLength(1)
    expect(await sql`select 1 from bot.subscriptions`).toHaveLength(0)
    expect(await sql`select 1 from bot.nft_watches`).toHaveLength(0)
  })

  it("a name that only shares the name, $TICKER and addresses work as before", async () => {
    await h.text("/watch $EXW", { from: DM })
    expect(await sql`select target from bot.subscriptions where kind = 'watch'`).toEqual([
      expect.objectContaining({ target: TOKEN }),
    ])
    expect(await watches()).toEqual([])
    await h.text(`/watch ${NFT}`, { from: DM })
    expect(await watches()).toEqual([])
    await h.text("/watch Example Worlds Two", { from: DM })
    expect(await watches()).toEqual([])
  })

  it("an admin's /watch watches for the group, anyone else is refused", async () => {
    await addChat(sql, GROUP.id, "supergroup")
    h.on("getChatMember", (p) => ({
      status: p.user_id === 5 ? "member" : "administrator",
      user: { id: p.user_id, is_bot: false, first_name: "A" },
    }))
    await h.text("/watch Example Worlds", { from: 5, chat: GROUP })
    expect(await watches()).toEqual([])
    await h.text("/watch Example Worlds", { from: 6, chat: GROUP })
    expect(await watches()).toEqual([`c${GROUP.id}`])
    const m = h.last("sendMessage")!
    expect(m.text).toContain("<b>This group is watching Example Worlds</b>")
    expect(m.text).toContain("I'll post the contract address here")
    expect(kbOf(m)[0]).toEqual([
      { text: "Watch in DM", url: "https://t.me/makoinkbot?start=u_example_worlds" },
    ])
  })

  it("/t and /nft show the card: Watch for a stranger, the watching card for a watcher", async () => {
    for (const c of ["/t Example Worlds", "/nft example worlds"]) {
      h.clear()
      await h.text(c, { from: DM })
      expect(h.last("sendMessage")!.text).toBe(OFFER())
      expect(kbOf(h.last("sendMessage"))[0]).toEqual([
        { text: "Watch", callback_data: "uw:example_worlds" },
      ])
    }
    await addUser(sql, DM)
    await h.tap("uw:example_worlds", {
      from: DM,
      keyboard: [[{ text: "Watch", callback_data: "uw:example_worlds" }]],
    })
    expect(h.last("answerCallbackQuery")!.text).toBe(popup.watch("Example Worlds"))
    expect(kbOf(h.last("editMessageText"))[0]).toEqual([
      { text: "Watching", callback_data: "uw:example_worlds", style: "success" },
    ])
    expect(await watches()).toHaveLength(1)
    await h.text("/t Example Worlds", { from: DM })
    expect(h.last("sendMessage")!.text).toContain("<b>Watching Example Worlds</b>")
    await h.tap("uw:example_worlds", { from: DM })
    expect(h.last("answerCallbackQuery")!.text).toBe(popup.stop("Example Worlds"))
    expect(await watches()).toEqual([])
  })

  it.each([
    ["a text card", false, "editMessageText", "text"],
    ["a photo card", true, "editMessageCaption", "caption"],
  ] as const)(
    "a tap on %s changes its text with the button, on and off",
    async (_n, photo, method, field) => {
      await addUser(sql, DM)
      const watchingHtml = OFFER()
        .replace("<b>Example Worlds</b>\n\n", "<b>Watching Example Worlds</b>\n\n")
        .replace(" <b>Tap Watch so you don't miss it.</b>", "")
      const keyboard = [[{ text: "Watch", callback_data: "uw:example_worlds" }]]
      await h.tap("uw:example_worlds", { from: DM, photo, keyboard })
      const on = h.last(method)!
      expect(on[field]).toBe(watchingHtml)
      expect(on.parse_mode).toBe("HTML")
      expect(kbOf(on)[0]).toEqual([
        { text: "Watching", callback_data: "uw:example_worlds", style: "success" },
      ])
      h.clear()
      await h.tap("uw:example_worlds", {
        from: DM,
        photo,
        keyboard: [[{ text: "Watching", callback_data: "uw:example_worlds" }]],
      })
      const off = h.last(method)!
      expect(off[field]).toBe(OFFER())
      expect(kbOf(off)[0]).toEqual([{ text: "Watch", callback_data: "uw:example_worlds" }])
    },
  )

  it("a tap from someone with no user row creates none", async () => {
    await h.tap("uw:example_worlds", { from: 999 })
    expect(await sql`select 1 from bot.users`).toHaveLength(0)
    expect(await watches()).toEqual([])
  })

  it("the card is a photo with a caption when the launch has an image", async () => {
    await add("Example Worlds", { description: "A <b>world</b>", imageFileId: "FILE1" })
    await h.text("/t Example Worlds", { from: DM })
    const p = h.last("sendPhoto")!
    expect(p.photo).toBe("FILE1")
    expect(p.caption).toBe(OFFER("A <b>world</b>\n\n"))
    expect(p.caption.length).toBeLessThan(1024)
    expect(h.last("sendMessage")).toBeUndefined()
  })

  it("a photo that cannot be sent goes as text", async () => {
    await add("Example Worlds", { imageFileId: "BAD" })
    h.on("sendPhoto", () => ({ error: "Bad Request: wrong file identifier/HTTP URL specified" }))
    await h.text("/t Example Worlds", { from: DM })
    expect(h.last("sendMessage")!.text).toBe(OFFER())
  })

  it("names are escaped", async () => {
    await add("A <i>&Co", { description: null })
    await h.text("/t a i co", { from: DM })
    expect(h.last("sendMessage")!.text).toMatch(/^<b>A &lt;i&gt;&amp;Co<\/b>/)
  })
})

describe("lists, limits and cleanup", () => {
  it("Watched NFTs lists the launch first with Remove, for a user and for a group", async () => {
    const uid = await addUser(sql, DM)
    await watch(sql, { userId: uid }, NFT)
    await h.text("/start u_example_worlds", { from: DM })
    await h.tap("nwl", { from: DM })
    let kb = kbOf(h.last("editMessageText"))
    expect(kb[0]!.map((b) => b.text)).toEqual(["Example Worlds · upcoming", "Remove"])
    expect(kb[0]![0]!.callback_data).toBe("ucd:example_worlds")
    expect(kb[1]![1]!.callback_data).toBe(`nwl:rm:${NFT}`)
    await h.tap("nwl:ru:example_worlds", { from: DM })
    expect(await watches()).toEqual([])
    kb = kbOf(h.last("editMessageText"))
    expect(kb.flat().map((b) => b.text)).not.toContain("Example Worlds · upcoming")

    await addChat(sql, GROUP.id, "supergroup")
    await h.text("/watch Example Worlds", { from: 6, chat: GROUP })
    await h.tap(`gl:${GROUP.id}:n`, { from: 6 })
    kb = kbOf(h.last("editMessageText"))
    expect(kb[0]![0]!.text).toBe("Example Worlds · upcoming")
    await h.tap(`gl:${GROUP.id}:u:example_worlds`, { from: 6 })
    expect(await watches()).toEqual([])
  })

  it("a launch counts toward the 50 watched NFTs", async () => {
    const uid = await addUser(sql, DM)
    for (let i = 0; i < 49; i++) await watch(sql, { userId: uid }, addr(0x1000 + i))
    await h.text("/watch Example Worlds", { from: DM })
    expect(await watches()).toHaveLength(1)
    expect(await watch(sql, { userId: uid }, NFT)).toBe("limit")
    await add("Other Launch")
    h.clear()
    await h.text("/watch Other Launch", { from: DM })
    expect(h.last("sendMessage")!.text).toBe(WATCH_LIMIT)
    expect(await watches()).toHaveLength(1)
  })

  it("Delete my data removes the user's watches, and a group that changes id keeps its own", async () => {
    await h.text("/start u_example_worlds", { from: DM })
    await addChat(sql, GROUP.id, "supergroup")
    await h.text("/watch Example Worlds", { from: 6, chat: GROUP })
    await deleteUserData(sql, DM)
    expect(await watches()).toEqual([`c${GROUP.id}`])
    await sql.begin((tx) => moveChat(tx, GROUP.id, -1009))
    expect(await watches()).toEqual(["c-1009"])
  })
})

describe("short links", () => {
  async function serve(slugs: string[]) {
    const clicks: string[] = []
    const server = createLinkServer({
      target: () => "https://x.test",
      join: () => "https://x.test",
      onClick: async () => {},
      upcoming: {
        has: (s) => slugs.includes(s),
        target: (s) => `https://t.me/makoinkbot?start=u_${s}`,
        onClick: async (s) => void clicks.push(s),
      },
      log: () => {},
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return {
      clicks,
      get: (path: string, ua = "Mozilla/5.0") =>
        fetch(base + path, { redirect: "manual", headers: { "user-agent": ua } }),
      stop: async () => {
        server.closeAllConnections()
        await new Promise<void>((r) => server.close(() => r()))
      },
    }
  }

  it("redirects a known slug, 404s every other path and does not count bots", async () => {
    const s = await serve(["example_worlds"])
    try {
      const ok = await s.get("/example_worlds")
      expect(ok.status).toBe(302)
      expect(ok.headers.get("location")).toBe("https://t.me/makoinkbot?start=u_example_worlds")
      expect((await s.get("/Example_Worlds")).status).toBe(302)
      await s.get("/example_worlds", "TelegramBot (like TwitterBot)")
      await new Promise((r) => setTimeout(r, 20))
      expect(s.clicks).toEqual(["example_worlds", "example_worlds"])
      for (const p of ["/unknown", "/", "/example_worlds/x", "/t", "/inkypump2"])
        expect((await s.get(p)).status, p).toBe(404)
    } finally {
      await s.stop()
    }
  })

  it("the click is logged with the slug and no user data", async () => {
    await logUpcomingClick(sql, "example_worlds")
    const [r] = await sql`select chat_type, chat_id, action, token, params from bot.user_actions`
    expect(r).toMatchObject({
      chat_type: "private",
      chat_id: null,
      action: "upcoming_click",
      token: "example_worlds",
    })
    expect(r!.params).toEqual({})
  })
})
