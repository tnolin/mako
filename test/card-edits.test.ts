import { setTimeout as sleep } from "node:timers/promises"
import type { Api } from "grammy"
import { afterAll, beforeEach, expect, it, vi } from "vitest"
import type { Card } from "../src/cards/card"
import type { Sql } from "../src/db"
import { applyPatch } from "../src/delivery/details"
import { pollOnce } from "../src/delivery/poller"
import { createSender } from "../src/delivery/sender"
import { createViewer } from "../src/delivery/viewer"
import { createSend } from "../src/platforms/telegram/send"
import type { Prices } from "../src/prices"
import { allOff, basicPreset } from "../src/settings"
import { addChat, addUser, feedsOn, listDeliveries, subscribe } from "./helpers/bot"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, launch, NATIVE, T0 } from "./helpers/events"
import { okFetch, photoResult, testImages } from "./helpers/images"
import { sentryLaunch } from "./helpers/sentrylauncher"

const prices: Prices = { usd: () => 2500, symbol: (q) => (q === NATIVE ? "ETH" : "xStock") }
const TOKEN = addr(0xd1)
const L = sentryLaunch({ imageUrl: null })
const details = (o: Record<string, unknown> = {}) =>
  ({
    v: 2,
    type: "launchpad.details",
    chainId: 57073,
    launchpad: "sentrylauncher",
    token: TOKEN,
    txHash: `launchpad:details:${TOKEN}`,
    logIndex: 0,
    blockNumber: "5000",
    blockTimestamp: T0 + 60,
    imageUrl: "https://img.example/rekt.png",
    links: { twitter: "https://x.com/rektink", website: null, telegram: null },
    ...o,
  }) as never

let sql: Sql
let t = 0
const logs: string[] = []
let message = 100
const api = {
  sendMessage: vi.fn(async () => ({ message_id: ++message })),
  sendPhoto: vi.fn(async () => ({ ...photoResult(), message_id: ++message })),
  editMessageText: vi.fn(async () => true),
  editMessageCaption: vi.fn(async () => true),
  editMessageMedia: vi.fn(async () => ({ ...photoResult("EDITED"), message_id: 1 })),
}
beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
  vi.clearAllMocks()
  logs.length = 0
  t = 1_000_000
})
afterAll(() => sql.end())

const poll = () =>
  pollOnce({
    sql,
    prices,
    log: () => {},
    report: () => {},
    readHolds: async () => ({ pct: 0, now: false }),
  })
function sender(fetchFn = okFetch() as unknown as typeof fetch) {
  const { images } = testImages(fetchFn)
  const send = createSend(api as unknown as Api, {
    linksBase: "https://go.test",
    botUsername: "bot",
    images,
    viewer: createViewer(sql),
  })
  const s = createSender({
    sql,
    send,
    notify: async () => {},
    log: (_l, msg) => void logs.push(msg),
    report: () => {},
    now: () => t,
  })
  return async (ms = 5000) => {
    t += ms
    await s.tick()
  }
}
/** A DM user (1) and a forum (-1001) with the NEW TOKEN feed; `images` sets the forum's setting. */
async function chats(images = true) {
  const feed = (kind: "private" | "supergroup", image: boolean) => {
    const s = feedsOn(kind)
    s.alerts.new = { on: true, image }
    return s
  }
  const user = await addUser(sql, 1, feed("private", true))
  await addChat(sql, -1001, "supergroup", feed("supergroup", images))
  await sql`insert into bot.state (key, value) values ('events_cursor', '0')`
  return user
}
const launchNow = async () => {
  await insertEvents(sql, [{ ...L, blockTimestamp: Math.floor(Date.now() / 1000) }], {
    writtenAt: Math.floor(Date.now() / 1000),
  })
  await poll()
}
const pending = async () =>
  (await sql<{ n: number }[]>`select count(*)::int as n from bot.deliveries where edit_due`)[0]!.n

/** Ticks until no edit is due: an edit goes out on a tick after its image was fetched. */
async function finishEdits(tick: () => Promise<void>) {
  for (let i = 0; i < 5 && (await pending()) > 0; i++) {
    await tick()
    await sleep(250)
  }
}

type EditText = [
  number,
  number,
  string,
  { reply_markup: { inline_keyboard: { text: string }[][] } },
]

it("adds the logo and links to sent cards, keeping the rows and the button state (synthetic)", async () => {
  const user = await chats()
  await launchNow()
  const tick = sender()
  await tick()
  expect(api.sendMessage).toHaveBeenCalledTimes(2)
  await subscribe(sql, user, "watch", TOKEN)
  const before = (api.sendMessage.mock.calls[0] as unknown as [number, string])[1]

  await insertEvents(sql, [details()])
  await poll()
  await finishEdits(tick)

  expect(api.editMessageMedia).toHaveBeenCalledTimes(2)
  const calls = api.editMessageMedia.mock.calls as unknown as [
    number,
    number,
    { type: string; caption: string },
    { reply_markup: { inline_keyboard: { text: string }[][] } },
  ][]
  const dm = calls.find((c) => c[0] === 1)!
  expect(dm[1]).toBeGreaterThan(100)
  expect(dm[2].type).toBe("photo")
  expect(dm[2].caption).toBe(`${before}\n<a href="https://x.com/rektink">X</a>`)
  expect(dm[3].reply_markup.inline_keyboard[0]!.map((b) => b.text)).toEqual([
    "Trade",
    "Watching",
    "Mute",
  ])
  expect(api.sendMessage).toHaveBeenCalledTimes(2)
  expect(await pending()).toBe(0)
})

it("edits the links only in a chat with images off (synthetic)", async () => {
  await chats(false)
  await launchNow()
  const tick = sender()
  await tick()
  await insertEvents(sql, [details()])
  await poll()
  await finishEdits(tick)
  expect(api.editMessageMedia).toHaveBeenCalledTimes(1)
  expect((api.editMessageMedia.mock.calls[0] as unknown as [number])[0]).toBe(1)
  expect(api.editMessageText).toHaveBeenCalledTimes(1)
  const [chat, , text] = api.editMessageText.mock.calls[0] as unknown as EditText
  expect(chat).toBe(-1001)
  expect(text).toContain(">X</a>")
})

it("edits the caption of a card already sent as a photo (synthetic)", async () => {
  await chats()
  await insertEvents(
    sql,
    [
      {
        ...L,
        imageUrl: "https://img.example/old.png",
        blockTimestamp: Math.floor(Date.now() / 1000),
      },
    ],
    { writtenAt: Math.floor(Date.now() / 1000) },
  )
  await poll()
  const tick = sender()
  await tick()
  await insertEvents(sql, [details({ imageUrl: null })])
  await poll()
  await tick()
  expect(api.editMessageCaption).toHaveBeenCalledTimes(2)
  expect(api.editMessageMedia).not.toHaveBeenCalled()
  expect(api.editMessageText).not.toHaveBeenCalled()
})

it("updates a queued card before it is sent, with no edit (synthetic)", async () => {
  await chats()
  await launchNow()
  await insertEvents(sql, [details()])
  await poll()
  await sender()()
  expect(api.sendPhoto).toHaveBeenCalledTimes(2)
  expect(api.sendMessage).not.toHaveBeenCalled()
  expect(await pending()).toBe(0)
})

it("updates the card when launch and details are read in one batch (synthetic)", async () => {
  await chats()
  await insertEvents(sql, [{ ...L, blockTimestamp: Math.floor(Date.now() / 1000) }], {
    writtenAt: Math.floor(Date.now() / 1000),
  })
  await insertEvents(sql, [details()])
  await poll()
  const rows = await listDeliveries(sql)
  expect(rows.map((r) => (r.card as { card: Card }).card.imageUrl)).toEqual([
    "https://img.example/rekt.png",
    "https://img.example/rekt.png",
  ])
})

it("edits a card that changed while it was being sent (synthetic)", async () => {
  await chats()
  await launchNow()
  await insertEvents(sql, [details()])
  api.sendMessage.mockImplementation(async () => {
    await poll()
    return { message_id: ++message }
  })
  const tick = sender()
  await tick()
  api.sendMessage.mockImplementation(async () => ({ message_id: ++message }))
  expect(await pending()).toBe(2)
  await finishEdits(tick)
  expect(api.editMessageMedia).toHaveBeenCalledTimes(2)
})

it("sends new alerts before edits in the same chat (synthetic)", async () => {
  await chats()
  await launchNow()
  const tick = sender()
  await tick()
  await insertEvents(sql, [details({ imageUrl: null })])
  await poll()
  await sql`
    insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card)
    values (1, 'private', 'devsell', 'x', 0, now(), ${sql.json({ type: "text", html: "sell" })})`
  await tick()
  expect((api.editMessageText.mock.calls as unknown as [number][]).map((c) => c[0])).toEqual([
    -1001,
  ])
  await tick()
  expect(api.editMessageText).toHaveBeenCalledTimes(2)
})

it("sends a new alert while a logo is still being fetched for an edit (synthetic)", async () => {
  await chats()
  await launchNow()
  const tick = sender((() => new Promise(() => {})) as unknown as typeof fetch)
  await tick()
  await insertEvents(sql, [details()])
  await poll()
  const start = performance.now()
  await tick()
  await sql`
    insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card)
    values (1, 'private', 'devsell', 'x', 0, now(), ${sql.json({ type: "text", html: "sell" })})`
  await tick(1000)
  expect(performance.now() - start).toBeLessThan(4000)
  expect(api.sendMessage).toHaveBeenLastCalledWith(1, "sell", expect.anything())
  expect(await pending()).toBe(2)
})

it("fetches a logo once for all chats, also when the first edit fails (synthetic)", async () => {
  await chats()
  await launchNow()
  const fetchFn = okFetch()
  const tick = sender(fetchFn as unknown as typeof fetch)
  await tick()
  await insertEvents(sql, [details()])
  await poll()
  api.editMessageMedia.mockRejectedValueOnce(new Error("message to edit not found"))
  await finishEdits(tick)
  expect(await pending()).toBe(0)
  expect(api.editMessageMedia).toHaveBeenCalledTimes(2)
  expect(fetchFn).toHaveBeenCalledTimes(1)
  expect(logs.filter((l) => l === "card edit failed")).toHaveLength(1)
})

const SAME_X = "⚠ SAME X AS: Other (token, 0x0000…0700)"
/** A card whose launch shares its X account with the earlier token Other. */
async function sharedX() {
  await chats()
  const links = { twitter: "https://x.com/other", website: null, telegram: null }
  await insertEvents(sql, [launch({ token: addr(0x700), name: "Other", ticker: "OTHER", links })])
  const now = Math.floor(Date.now() / 1000)
  await insertEvents(sql, [{ ...L, links, blockTimestamp: now }], { writtenAt: now })
  await poll()
}
const warnings = async () =>
  (await listDeliveries(sql))
    .map((r) => (r.card as { card: Card }).card)
    .filter((c) => c.token === TOKEN)
    .map((c) => c.warnings)

it("removes the shared-link warning when the new links are not shared (synthetic)", async () => {
  await sharedX()
  expect(await warnings()).toEqual([[SAME_X], [SAME_X]])
  await insertEvents(sql, [details()])
  await poll()
  expect(await warnings()).toEqual([undefined, undefined])
})

it("keeps the shared-link warning when the lookup failed (synthetic)", async () => {
  await sharedX()
  await sql.begin((tx) =>
    applyPatch(tx, { token: TOKEN, links: [], imageUrl: null, shared: undefined }),
  )
  expect(await warnings()).toEqual([[SAME_X], [SAME_X]])
})

it("logs a failed edit and sends nothing new (synthetic)", async () => {
  await chats()
  await launchNow()
  const tick = sender()
  await tick()
  await insertEvents(sql, [details({ imageUrl: null })])
  await poll()
  api.editMessageText.mockRejectedValue(new Error("message to edit not found"))
  await tick()
  expect(logs).toContain("card edit failed")
  expect(await pending()).toBe(0)
  await tick()
  expect(api.editMessageText).toHaveBeenCalledTimes(2)
  expect(api.sendMessage).toHaveBeenCalledTimes(2)
  expect((await listDeliveries(sql)).map((r) => r.status)).toEqual(["sent", "sent"])
})

it("does nothing for a token with no card (synthetic)", async () => {
  await addUser(sql, 1, allOff(feedsOn("private")))
  await sql`insert into bot.state (key, value) values ('events_cursor', '0')`
  await launchNow()
  await insertEvents(sql, [details()])
  await poll()
  await sender()()
  for (const f of Object.values(api)) expect(f).not.toHaveBeenCalled()
  expect(await listDeliveries(sql)).toEqual([])
})

it("keeps the points line on a NEW TOKEN card after a details update (synthetic)", async () => {
  await chats()
  const v5 = { ...L, poolManager: "0x6e4723a612831afb9f5b2a5ae22723c37aab9560" } as typeof L
  await insertEvents(sql, [{ ...v5, blockTimestamp: Math.floor(Date.now() / 1000) }], {
    writtenAt: Math.floor(Date.now() / 1000),
  })
  await poll()
  await insertEvents(sql, [details()])
  await poll()
  await sender()()
  const captions = (
    api.sendPhoto.mock.calls as unknown as [number, unknown, { caption: string }][]
  ).map((c) => c[2].caption)
  expect(captions).toHaveLength(2)
  for (const c of captions) expect(c.split("\n")[3]).toContain("Earns Sentry Ink Points")
})
