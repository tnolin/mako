import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import type postgres from "postgres"
import { afterAll, beforeEach, describe, expect, inject, it, vi } from "vitest"
import {
  announcementHtml,
  buttonTargets,
  countRecipients,
  parseAnnouncement,
} from "../src/announcements"
import type { Sql } from "../src/db"
import { createSender } from "../src/delivery/sender"
import { withReferral } from "../src/launchpads"
import { createLinkServer, logAnnounceClick } from "../src/links"
import { createSend } from "../src/platforms/telegram/send"
import { basicPreset, PRIORITY, readSettings } from "../src/settings"
import { RESERVED_SLUGS } from "../src/upcoming"
import { addChat, addUser, listDeliveries } from "./helpers/bot"
import { resetDb } from "./helpers/db"
import { testImages } from "./helpers/images"
import { BOT_INFO, type Payload } from "./helpers/tg"
import { OPERATOR, upcomingBot } from "./helpers/upcoming"

let sql: Sql
let h: Awaited<ReturnType<typeof upcomingBot>>["h"]
let api: Awaited<ReturnType<typeof upcomingBot>>["api"]
let now = 2_000_000_000
let t = 1_000_000
const GROUP = -1001
const CHANNEL = -1002
const LINKS = "https://go.makobot.xyz"

const json = (v: unknown) => sql.json(v as postgres.JSONValue)
const off = (kind: "private" | "supergroup" | "channel") => ({
  ...basicPreset(kind),
  announcements: false,
})

async function setup() {
  ;({ h, api } = await upcomingBot(sql, { now: () => now }))
}

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(inject("databaseUrl"))
  now = 2_000_000_000
  t = 1_000_000
  await setup()
})
afterAll(() => sql.end())

type B = { text: string; url?: string; callback_data?: string }
const kbOf = (p: Payload | undefined) => (p?.reply_markup?.inline_keyboard ?? []) as B[][]
const tapData = (p: Payload | undefined, label: string) =>
  kbOf(p)
    .flat()
    .find((b) => b.text === label)!.callback_data!

/** Sends /announce and returns the control message, which carries Send test to me, Send and Cancel. */
async function announce(body: string, audience = "all") {
  h.clear()
  await h.text(`/announce ${audience}\n${body}`, { from: OPERATOR })
  return h.last("sendMessage")!
}
const send = async (control: Payload) => h.tap(tapData(control, "Send"), { from: OPERATOR })

/** Runs the real sender against the harness until nothing is left to send. */
async function drain() {
  const sender = createSender({
    sql,
    send: createSend(api, {
      linksBase: LINKS,
      botUsername: BOT_INFO.username,
      images: testImages().images,
    }),
    notify: async () => {},
    log: () => {},
    report: () => {},
    now: () => t,
  })
  for (let i = 0; i < 8; i++) {
    await sender.tick()
    t += 4000
  }
}

const sends = (method = "sendMessage") => h.calls.filter((c) => c.method === method)
const chatsSent = () =>
  [...sends("sendMessage"), ...sends("sendPhoto")].map((c) => c.payload.chat_id as number)
const rows = async () => (await listDeliveries(sql)).filter((r) => r.alert === "announce")

async function seed() {
  await addUser(sql, 1)
  await addUser(sql, 2, off("private"))
  const gone = await addUser(sql, 3)
  await sql`update bot.users set blocked_at = now() where id = ${gone}`
  await addChat(sql, GROUP, "supergroup")
  await addChat(sql, -1003, "group", off("supergroup"))
  await addChat(sql, -1004, "group", basicPreset("group"), { active: false })
  await addChat(sql, -1005, "supergroup")
  await sql`update bot.chats set removed_at = now() where chat_id = -1005`
  await addChat(sql, CHANNEL, "channel")
  await addChat(sql, -1006, "channel", off("channel"))
}

describe("parsing", () => {
  const ok = (first: string, rest = "Hello") => {
    const text = `/announce ${first}\n${rest}`
    const r = parseAnnouncement(text, undefined, "/announce".length, false)
    if (typeof r === "string") throw new Error(r)
    return r
  }
  const no = (text: string, photo = false) => {
    const r = parseAnnouncement(text, undefined, "/announce".length, photo)
    expect(typeof r).toBe("string")
    return r as string
  }

  it("reads each audience word, comma-joined audiences and pin", () => {
    expect(ok("dm").audience).toEqual(["dm"])
    expect(ok("groups").audience).toEqual(["groups"])
    expect(ok("channels").audience).toEqual(["channels"])
    expect(ok("all").audience).toEqual(["dm", "groups", "channels"])
    expect(ok("channels,DM").audience).toEqual(["dm", "channels"])
    expect(ok("dm").pin).toBe(false)
    expect(ok("dm,groups pin").pin).toBe(true)
    expect(ok("dm").html).toBe("Hello")
  })

  it("refuses a bad audience, a bad option and an empty message", () => {
    no("/announce\nHello")
    no("/announce everyone\nHello")
    no("/announce dm,x\nHello")
    no("/announce dm loud\nHello")
    no("/announce dm")
    no("/announce dm Hello")
  })

  it("takes a photo without a message", () => {
    const r = parseAnnouncement("/announce dm", undefined, "/announce".length, true)
    expect(r).toMatchObject({ html: "", buttons: [] })
  })

  it("turns trailing button lines into at most two buttons", () => {
    expect(ok("dm").buttons).toEqual([])
    expect(ok("dm", "Hi\nbutton: One | https://a.example/x").buttons).toEqual([
      { label: "One", url: "https://a.example/x" },
    ])
    const two = ok(
      "dm",
      "Hi\n\nbutton: One | https://a.example/\nButton: Two | https://b.example/\n",
    )
    expect(two.buttons.map((b) => b.label)).toEqual(["One", "Two"])
    expect(two.html).toBe("Hi")
    // Only trailing lines are buttons.
    expect(ok("dm", "button: x | https://a.example/\nmore").buttons).toEqual([])
  })

  it("refuses a third button, a non-https link, a long label and a malformed line", () => {
    const b = "button: A | https://a.example/"
    no(`/announce dm\nHi\n${b}\n${b}\n${b}`)
    no("/announce dm\nHi\nbutton: A | http://a.example/")
    no("/announce dm\nHi\nbutton: A | tg://resolve?domain=x")
    no(`/announce dm\nHi\nbutton: ${"x".repeat(25)} | https://a.example/`)
    no("/announce dm\nHi\nbutton: A https://a.example/")
    no("/announce dm\nHi\nbutton:  | https://a.example/")
    expect(ok("dm", `Hi\nbutton: ${"x".repeat(24)} | https://a.example/`).buttons).toHaveLength(1)
  })

  it("limits a text to 4096 characters and a caption to 1024", () => {
    const at = (n: number, photo: boolean) =>
      parseAnnouncement(`/announce dm\n${"é".repeat(n)}`, undefined, "/announce".length, photo)
    expect(typeof at(4096, false)).toBe("object")
    expect(typeof at(4097, false)).toBe("string")
    expect(typeof at(1024, true)).toBe("object")
    expect(typeof at(1025, true)).toBe("string")
  })

  it("keeps bold, italic, underline, code and inline links, and escapes the rest", () => {
    const text = "<a&b> bold ital under code link done"
    const e = (type: string, word: string, extra: object = {}) => ({
      type,
      offset: text.indexOf(word),
      length: word.length,
      ...extra,
    })
    expect(
      announcementHtml(
        text,
        [
          e("bold", "bold ital"),
          e("italic", "ital under"),
          e("underline", "under"),
          e("code", "code"),
          e("text_link", "link", { url: 'https://a.example/?q="1"&r=2' }),
          e("strikethrough", "done"),
        ],
        0,
        text.length,
      ),
    ).toBe(
      '&lt;a&amp;b&gt; <b>bold </b><b><i>ital</i></b><i> </i><i><u>under</u></i> <code>code</code> <a href="https://a.example/?q=&quot;1&quot;&amp;r=2">link</a> done',
    )
  })

  it("adds the referral code to a bare link in the message", () => {
    vi.stubEnv("INKYPUMP_REF_CODE", "MAKO")
    const url = (text: string, word: string) =>
      announcementHtml(
        text,
        [{ type: "url", offset: text.indexOf(word), length: word.length }],
        0,
        text.length,
      )
    const full = "https://inkypump.com/ink/trade/0x1"
    expect(url(`Buy ${full} now`, full)).toBe(`Buy <a href="${full}?ref=MAKO">${full}</a> now`)
    // Telegram also marks a link typed without its scheme.
    expect(url("inkypump.com/ink", "inkypump.com/ink")).toBe(
      '<a href="https://inkypump.com/ink?ref=MAKO">inkypump.com/ink</a>',
    )
    vi.unstubAllEnvs()
  })

  it("adds the referral code to a link on a platform that has one", () => {
    const env = { INKYPUMP_REF_CODE: "MAKO" }
    expect(withReferral("https://inkypump.com/ink/trade/0x1", env)).toBe(
      "https://inkypump.com/ink/trade/0x1?ref=MAKO",
    )
    expect(withReferral("https://ink.fun/x", env)).toBe("https://ink.fun/x")
    expect(withReferral("https://inkypump.com/x", {})).toBe("https://inkypump.com/x")
  })

  it("reserves the /a path", () => {
    expect(RESERVED_SLUGS).toContain("a")
  })
})

describe("preview and send", () => {
  beforeEach(async () => {
    await seed()
  })

  it("previews the message and counts each audience without opted out, paused and removed chats", async () => {
    const control = await announce("Big news")
    const preview = sends()[0]!.payload
    expect(preview).toMatchObject({ chat_id: OPERATOR, text: "Big news", parse_mode: "HTML" })
    expect(control.text).toContain("1 DM, 1 group and 1 channel")
    expect(
      kbOf(control)
        .flat()
        .map((b) => b.text),
    ).toEqual(["Send test to me", "Send", "Cancel"])
    expect(await countRecipients(sql, ["dm", "groups", "channels"])).toEqual({
      dm: 1,
      groups: 1,
      channels: 1,
    })
    expect(await countRecipients(sql, ["groups"])).toEqual({ dm: 0, groups: 1, channels: 0 })
    const only = await announce("x", "dm")
    expect(only.text).toContain("1 DM")
    expect(only.text).not.toContain("group")
    expect(await rows()).toEqual([])
  })

  it("sends one message to each chat, however often Send is tapped, also after a restart", async () => {
    const control = await announce("Big news")
    await send(control)
    now += 60
    h.clear()
    await send(control)
    expect(h.last("answerCallbackQuery")!.text).toContain("already sent")
    expect(sends()).toEqual([])
    await setup()
    await send(control)
    // A later tap leaves the send time, which the 48-hour limit counts from.
    const [a] = await sql`select extract(epoch from sent_at)::int as at from bot.announcements`
    expect(a!.at).toBe(now - 60)
    expect(
      (await rows()).map((r) => [Number(r.chat_id), r.priority, r.dedupe_key, r.thread_id]),
    ).toEqual(
      expect.arrayContaining([
        [1, PRIORITY.announce, "announce:1", null],
        [GROUP, PRIORITY.announce, "announce:1", null],
        [CHANNEL, PRIORITY.announce, "announce:1", null],
      ]),
    )
    expect(await rows()).toHaveLength(3)
    h.clear()
    await drain()
    expect(chatsSent().sort()).toEqual([1, GROUP, CHANNEL].sort())
  })

  it("sends a preview made before a restart", async () => {
    const control = await announce("Big news", "dm")
    await setup()
    await send(control)
    expect(await rows()).toHaveLength(1)
  })

  it("expires Send after 10 minutes", async () => {
    const control = await announce("Big news")
    now += 601
    h.clear()
    await send(control)
    expect(await rows()).toEqual([])
    expect(h.last("answerCallbackQuery")!.text).toContain("expired")
  })

  it("sends nothing after Cancel", async () => {
    const control = await announce("Big news")
    await h.tap(tapData(control, "Cancel"), { from: OPERATOR })
    await send(control)
    expect(await rows()).toEqual([])
  })

  it("sends a test to the operator only", async () => {
    const control = await announce("Big news\nbutton: Go | https://a.example/")
    h.clear()
    await h.tap(tapData(control, "Send test to me"), { from: OPERATOR })
    expect(chatsSent()).toEqual([OPERATOR])
    expect(kbOf(h.last("sendMessage"))).toEqual([[{ text: "Go", url: `${LINKS}/a/1/1` }]])
    expect(await rows()).toEqual([])
  })

  it("sends a photo with a caption", async () => {
    h.clear()
    await h.update({
      message: {
        message_id: 9,
        date: 0,
        chat: { id: OPERATOR, type: "private" },
        from: { id: OPERATOR, is_bot: false, first_name: "O" },
        photo: [{ file_id: "PIC", width: 640, height: 640 }],
        caption: "/announce dm\nBig news",
        caption_entities: [
          { type: "bot_command", offset: 0, length: 9 },
          { type: "bold", offset: 13, length: 3 },
        ],
      },
    })
    expect(sends("sendPhoto")[0]!.payload).toMatchObject({
      photo: "PIC",
      caption: "<b>Big</b> news",
    })
    await send(h.last("sendMessage")!)
    h.clear()
    await drain()
    expect(sends("sendPhoto")[0]!.payload).toMatchObject({ chat_id: 1, photo: "PIC" })
    expect((await sql`select message_id::int as m from bot.deliveries`)[0]!.m).toBe(77)
  })

  it("sends after every pending alert, and is never dropped as late", async () => {
    await send(await announce("Big news", "dm"))
    await sql`
      insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card)
      values (1, 'private', 'new', 'n', ${PRIORITY.new}, now() + interval '1 second', ${json({ type: "text", html: "alert" })})`
    await sql`update bot.deliveries set event_ts = now() - interval '2 hours' where alert = 'announce'`
    h.clear()
    await drain()
    expect(sends().map((c) => c.payload.text)).toEqual(["alert", "Big news"])
  })

  it("marks a blocked user as the sender does and counts it", async () => {
    await send(await announce("Big news", "dm"))
    h.on("sendMessage", (p) =>
      p.chat_id === 1 ? { error: "Forbidden: bot was blocked by the user" } : { message_id: 5 },
    )
    await drain()
    const [u] = await sql`select blocked_at from bot.users where platform_user_id = 1`
    expect(u!.blocked_at).not.toBeNull()
    h.clear()
    await h.text("/announcements", { from: OPERATOR })
    expect(h.last("sendMessage")!.text).toContain("0 sent · 0 failed · 1 blocked")
  })

  it("leaves a group active when its main thread is closed", async () => {
    await sql`update bot.chats set settings = jsonb_set(settings, '{thread}', '5') where chat_id = ${GROUP}`
    await send(await announce("Big news", "groups"))
    h.on("sendMessage", () => ({ error: "Bad Request: TOPIC_CLOSED" }))
    await drain()
    const [c] = await sql`select active, settings from bot.chats where chat_id = ${GROUP}`
    expect(c!.active).toBe(true)
    expect(c!.settings.pausedRoutes).toBeUndefined()
    expect((await rows())[0]!.status).toBe("skipped")
  })

  it("pins silently in groups only, and ignores a failed pin", async () => {
    await send(await announce("Big news", "all pin"))
    h.clear()
    h.on("pinChatMessage", () => ({ error: "Bad Request: not enough rights to pin a message" }))
    await drain()
    expect(sends("pinChatMessage").map((c) => c.payload)).toEqual([
      { chat_id: GROUP, message_id: 77, disable_notification: true },
    ])
    expect((await rows()).every((r) => r.status === "sent")).toBe(true)
    expect((await sql`select active from bot.chats where chat_id = ${GROUP}`)[0]!.active).toBe(true)
  })

  it("does nothing for anyone but the operator", async () => {
    const control = await announce("Big news")
    await send(control)
    h.clear()
    for (const cmd of ["/announce all\nHi", "/announcements", "/unannounce 1"])
      await h.text(cmd, { from: 1 })
    await h.text("/announce all\nHi", { from: OPERATOR, chat: { id: GROUP, type: "supergroup" } })
    expect(h.calls.filter((c) => String(c.payload.text).includes("Big news"))).toEqual([])
    const before = (await sql`select count(*)::int as n from bot.announcements`)[0]!.n
    expect(before).toBe(1)
    const fresh = await announce("Second")
    for (const data of [tapData(fresh, "Send"), tapData(fresh, "Cancel"), "ann:del:1"])
      await h.tap(data, { from: 1 })
    expect(await rows()).toHaveLength(3)
    expect((await sql`select count(*)::int as n from bot.announcements`)[0]!.n).toBe(2)
    expect(
      (await sql`select deleted_at from bot.announcements where id = 1`)[0]!.deleted_at,
    ).toBeNull()
  })

  async function sentAll(extra = "") {
    await send(await announce(`Big news${extra}`, "all pin"))
    await drain()
    h.clear()
  }
  const unannounce = async (id = 1) => {
    await h.text(`/unannounce ${id}`, { from: OPERATOR })
    return h.last("sendMessage")!
  }

  it("deletes and unpins within 48 hours", async () => {
    await sentAll()
    const ask = await unannounce()
    expect(ask.text).toContain("3 chats")
    expect(sends("deleteMessage")).toEqual([])
    now += 47 * 3600
    await h.tap(tapData(ask, "Confirm"), { from: OPERATOR })
    await vi.waitFor(() => expect(h.last("sendMessage")!.text).toContain("Deleted from 3 chats"))
    expect(
      sends("deleteMessage")
        .map((c) => c.payload.chat_id)
        .sort(),
    ).toEqual([1, GROUP, CHANNEL].sort())
    expect(sends("unpinChatMessage").map((c) => c.payload)).toEqual([
      { chat_id: GROUP, message_id: 77 },
    ])
    h.clear()
    await h.text("/announcements", { from: OPERATOR })
    expect(h.last("sendMessage")!.text).toContain("3 sent")
    expect(h.last("sendMessage")!.text).toContain("deleted")
    expect((await unannounce()).text).toContain("already deleted")
  })

  it("keeps a message that could not be deleted for another try", async () => {
    await sentAll()
    const ask = await unannounce()
    h.on("deleteMessage", (p) => (p.chat_id === 1 ? { error: "Bad Request: chat is busy" } : true))
    await h.tap(tapData(ask, "Confirm"), { from: OPERATOR })
    await vi.waitFor(() => expect(h.last("sendMessage")!.text).toContain("1 could not be deleted"))
    expect((await unannounce()).text).toContain("1 chat")
  })

  it("treats a chat it can no longer reach as done, not as a failure", async () => {
    await sentAll()
    const ask = await unannounce()
    h.on("deleteMessage", (p) => {
      if (p.chat_id === 1) return { error: "Forbidden: bot was blocked by the user" }
      if (p.chat_id === CHANNEL) return { error: "Bad Request: chat not found" }
      return {
        error: "Bad Request: group chat was upgraded to a supergroup chat",
        parameters: { migrate_to_chat_id: -100999 },
      }
    })
    await h.tap(tapData(ask, "Confirm"), { from: OPERATOR })
    await vi.waitFor(() =>
      expect(h.last("sendMessage")!.text).toBe(
        "Deleted from 0 chats. 3 chats can no longer be reached.",
      ),
    )
    expect((await unannounce()).text).toContain("already deleted")
  })

  it("counts an announcement dropped because another alert found the chat unreachable", async () => {
    await send(await announce("Big news", "all"))
    for (const [chat, kind] of [
      [1, "private"],
      [GROUP, "supergroup"],
      [CHANNEL, "channel"],
    ] as const)
      await sql`
        insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card)
        values (${chat}, ${kind}, 'new', ${`n${chat}`}, ${PRIORITY.new}, now(), ${json({ type: "text", html: "alert" })})`
    const errors: Record<number, string> = {
      1: "Forbidden: bot was blocked by the user",
      [GROUP]: "Forbidden: bot was kicked from the supergroup chat",
      [CHANNEL]: "Bad Request: not enough rights to send text messages to the chat",
    }
    h.on("sendMessage", (p) =>
      p.text === "alert" ? { error: errors[p.chat_id as number]! } : { message_id: 5 },
    )
    await drain()
    h.clear()
    await h.text("/announcements", { from: OPERATOR })
    expect(h.last("sendMessage")!.text).toContain("0 sent · 2 failed · 1 blocked")
  })

  it("counts an announcement dropped because a closed topic paused the chat", async () => {
    await send(await announce("Big news", "groups"))
    await sql`
      insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card)
      values (${GROUP}, 'supergroup', 'new', 'n', ${PRIORITY.new}, now(), ${json({ type: "text", html: "alert" })})`
    h.on("sendMessage", (p) =>
      p.text === "alert" ? { error: "Bad Request: TOPIC_CLOSED" } : { message_id: 5 },
    )
    await drain()
    h.clear()
    await h.text("/announcements", { from: OPERATOR })
    expect(h.last("sendMessage")!.text).toContain("0 sent · 1 failed · 0 blocked")
  })

  it("counts an announcement still queued when MAKO is removed from the chat", async () => {
    await send(await announce("Big news", "groups"))
    await h.update({
      my_chat_member: {
        chat: { id: GROUP, type: "supergroup", title: "G" },
        from: { id: 1, is_bot: false, first_name: "A" },
        date: 0,
        old_chat_member: { status: "member", user: BOT_INFO },
        new_chat_member: { status: "left", user: BOT_INFO },
      },
    })
    h.clear()
    await h.text("/announcements", { from: OPERATOR })
    expect(h.last("sendMessage")!.text).toContain("0 sent · 1 failed · 0 blocked")
  })

  it("leaves skipped announcements out of the throttled notice", async () => {
    for (const age of [20, 30, 40])
      await sql`
        insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card, status, created_at)
        values (${GROUP}, 'supergroup', 'summary', ${`s${age}`}, ${PRIORITY.summary}, now(), ${json({ type: "text", html: "s" })},
                'sent', now() - ${age} * interval '1 minute')`
    for (const [alert, key] of [
      ["announce", "announce:8"],
      ["announce", "announce:9"],
      ["new", "n"],
    ])
      await sql`
        insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card, status, summarized)
        values (${GROUP}, 'supergroup', ${alert!}, ${key!}, 5, now(), ${json({ type: "text", html: "x" })},
                'skipped', ${alert === "announce"})`
    const notify = vi.fn(async () => {})
    await createSender({
      sql,
      send: async () => ({ ok: true }),
      notify,
      log: () => {},
      report: () => {},
    }).tick()
    expect(notify.mock.calls).toEqual([
      [String(GROUP), "throttled", expect.objectContaining({ top: "new", total: 1 })],
    ])
  })

  it("cancels what is still queued", async () => {
    await send(await announce("Big news", "dm"))
    const ask = await unannounce()
    await h.tap(tapData(ask, "Confirm"), { from: OPERATOR })
    await vi.waitFor(() => expect(h.last("sendMessage")!.text).toContain("Deleted from 0 chats"))
    h.clear()
    await drain()
    expect(chatsSent()).toEqual([])
  })

  it("refuses after 48 hours", async () => {
    await sentAll()
    const ask = await unannounce()
    now += 48 * 3600 + 1
    expect((await unannounce()).text).toContain("too old to delete")
    h.clear()
    await h.tap(tapData(ask, "Confirm"), { from: OPERATOR })
    expect(sends("deleteMessage")).toEqual([])
    expect((await sql`select deleted_at from bot.announcements`)[0]!.deleted_at).toBeNull()
  })

  it("counts taps per button through the short link, with no user data", async () => {
    await sentAll("\nbutton: Go | https://a.example/go\nbutton: Buy | https://inkypump.com/ink")
    const links = buttonTargets(sql, { INKYPUMP_REF_CODE: "MAKO" })
    const server: Server = createLinkServer({
      target: () => "",
      join: () => "",
      onClick: async () => {},
      announce: { target: links, onClick: (id, n) => logAnnounceClick(sql, id, n) },
      log: () => {},
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const get = async (path: string, ua = "Mozilla/5.0") => {
      const res = await fetch(base + path, { redirect: "manual", headers: { "user-agent": ua } })
      return [res.status, res.headers.get("location")]
    }
    try {
      expect(await get("/a/1/1")).toEqual([302, "https://a.example/go"])
      expect(await get("/a/1/2")).toEqual([302, "https://inkypump.com/ink?ref=MAKO"])
      expect(await get("/a/1/2", "TelegramBot (like TwitterBot)")).toEqual([
        302,
        "https://inkypump.com/ink?ref=MAKO",
      ])
      expect((await get("/a/9/1"))[0]).toBe(404)
      expect((await get("/a/1/3"))[0]).toBe(404)
      expect((await get("/a/99999999999999999999/1"))[0]).toBe(404)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    }
    await vi.waitFor(async () =>
      expect(
        await sql`select chat_type, chat_id, action, token, params from bot.user_actions order by id`,
      ).toEqual([
        {
          chat_type: "private",
          chat_id: null,
          action: "announce_click",
          token: "1",
          params: { b: 1 },
        },
        {
          chat_type: "private",
          chat_id: null,
          action: "announce_click",
          token: "1",
          params: { b: 2 },
        },
      ]),
    )
    await h.text("/announcements", { from: OPERATOR })
    expect(h.last("sendMessage")!.text).toContain("Taps: Go 1 · Buy 1")
  })
})

describe("indexes", () => {
  it("finds an announcement's messages and taps without reading the whole tables", async () => {
    await sql`
      insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card)
      select g, 'private', 'new', 'n' || g, 1, now(), '{}' from generate_series(1, 20000) g`
    await sql`
      insert into bot.user_actions (chat_type, action, token)
      select 'private', 'nft_click', g::text from generate_series(1, 20000) g`
    await sql`analyze bot.deliveries, bot.user_actions`
    const plan = async (query: string) =>
      (await sql.unsafe(`explain ${query}`)).map((r) => r["QUERY PLAN"]).join("\n")
    const mine = "from bot.deliveries where alert = 'announce' and dedupe_key = 'announce:1'"
    expect(await plan(`select status, count(*) ${mine} group by status`)).toContain(
      "deliveries_announce",
    )
    expect(
      await plan(`select id ${mine} and status = 'sent' and message_id is not null`),
    ).toContain("deliveries_announce")
    expect(
      await plan(
        "select count(*) from bot.user_actions where action = 'announce_click' and token = '1'",
      ),
    ).toContain("user_actions_announce")
  })
})

describe("the setting", () => {
  const row = (p: Payload | undefined) =>
    kbOf(p)
      .flat()
      .find((b) => b.text.startsWith("Announcements"))

  it("reads as On for a chat saved without it", () => {
    const { announcements: _, ...old } = basicPreset("private")
    expect(readSettings(old, "private").announcements).toBe(true)
    expect(readSettings({ ...old, announcements: false }, "private").announcements).toBe(false)
  })

  it("counts a chat saved without it", async () => {
    await sql`insert into bot.users (platform_user_id, settings) values (1, ${json({})})`
    expect((await countRecipients(sql, ["dm"])).dm).toBe(1)
  })

  it("is a row in the DM settings that turns announcements off and skips queued ones", async () => {
    await addUser(sql, 1)
    await h.tap("st", { from: 1 })
    expect(row(h.last("editMessageText"))).toEqual({
      text: "Announcements: On",
      callback_data: "as:u",
    })
    await send(await announce("Big news", "dm"))
    await h.tap("as:u", { from: 1 })
    expect(row(h.last("editMessageText"))!.text).toBe("Announcements: Off")
    expect((await countRecipients(sql, ["dm"])).dm).toBe(0)
    expect((await rows())[0]!.status).toBe("skipped")
    await h.tap("as:u", { from: 1 })
    expect((await countRecipients(sql, ["dm"])).dm).toBe(1)
  })

  it("is a row in the group settings, for admins only", async () => {
    await addChat(sql, GROUP, "supergroup")
    await h.tap(`gc:${GROUP}`, { from: 1 })
    expect(row(h.last("editMessageText"))!.text).toBe("Announcements: On")
    await h.tap(`as:${GROUP}`, { from: 1 })
    expect(row(h.last("editMessageText"))!.text).toBe("Announcements: Off")
    expect((await countRecipients(sql, ["groups"])).groups).toBe(0)
    h.on("getChatMember", (p) => ({ status: "member", user: { id: p.user_id } }))
    await h.tap(`as:${GROUP}`, { from: 2 })
    expect((await countRecipients(sql, ["groups"])).groups).toBe(0)
  })
})
