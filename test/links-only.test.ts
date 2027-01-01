import type { LaunchDetailsEvent, LaunchEvent } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { pollOnce, write } from "../src/delivery/poller"
import { loadAudience, route } from "../src/delivery/recipients"
import { createSender } from "../src/delivery/sender"
import type { PendingRow } from "../src/platforms/telegram/send"
import type { Prices } from "../src/prices"
import type { Candidate } from "../src/rules/index"
import { PumpArm } from "../src/rules/pump-arm"
import {
  type LinksOnly,
  PRIORITY,
  readSettings,
  resetScreen,
  type Settings,
  TOKEN_ALERTS,
} from "../src/settings"
import { addChat, addUser, feedsOn, listDeliveries, subscribe, watchToken } from "./helpers/bot"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, ETH, hash, launch, NATIVE, swap, trade } from "./helpers/events"
import { sentryLaunch } from "./helpers/sentrylauncher"

const prices: Prices = { usd: () => 2500, symbol: (q) => (q === NATIVE ? "ETH" : "xStock") }
const nowS = () => Math.floor(Date.now() / 1000)
const X = { twitter: "https://x.com/tok", telegram: null, website: null }
const NONE = { twitter: null, telegram: null, website: null }
const TOKEN = addr(0xd1)

let sql: Sql
beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
  await sql`insert into bot.state (key, value) values ('events_cursor', '0')`
})
afterAll(() => sql.end())

const prefs = (linksOnly: LinksOnly, kind: "private" | "supergroup" = "private"): Settings => ({
  ...feedsOn(kind),
  linksOnly,
})

const details = (o: Partial<LaunchDetailsEvent> = {}) =>
  ({
    v: 2,
    type: "launchpad.details",
    chainId: 57073,
    launchpad: "sentrylauncher",
    token: TOKEN,
    txHash: `launchpad:details:${TOKEN}` as never,
    logIndex: 0,
    blockNumber: "5000",
    blockTimestamp: nowS(),
    imageUrl: null,
    links: X,
    ...o,
  }) as LaunchDetailsEvent

const emit = (...events: unknown[]) => insertEvents(sql, events as never[], { writtenAt: nowS() })

const poll = (o: { maxId?: string; pumpArm?: PumpArm } = {}) =>
  pollOnce({
    ...o,
    sql,
    prices,
    log: () => {},
    report: (e) => {
      throw e
    },
    readHolds: async () => ({ pct: 1, now: false }),
  })

/** A Sentry pool buy of 0.5 ETH: a BIG BUY. */
const bigBuy = (at: number) =>
  swap({
    launchpad: "sentrylauncher",
    token: TOKEN,
    quoteAmount: String(ETH / 2n),
    blockTimestamp: at,
  })

/** Sends everything that is due, one message per chat per tick; returns the new messages (not edits). */
async function tick(): Promise<PendingRow[]> {
  const sent: PendingRow[] = []
  let t = Date.now()
  const sender = createSender({
    sql,
    send: async (r) => {
      if (r.message_id == null) sent.push(r)
      return { ok: true, messageId: 1 }
    },
    notify: async () => {},
    log: () => {},
    report: () => {},
    now: () => t,
  })
  for (let i = 0; i < 20; i++) {
    t += 5000
    await sender.tick()
  }
  return sent
}

/** Moves every held row's deadline into the past, as if 60 s had passed. */
const expire = () =>
  sql`update bot.deliveries set send_after = now() - interval '1 second' where send_after is not null`

const status = async () => (await listDeliveries(sql)).map((r) => `${r.alert}:${r.status}`)

const newLaunch = (links: LaunchEvent["links"], o: Partial<LaunchEvent> = {}) =>
  launch({ token: TOKEN, links, blockTimestamp: nowS(), ...o })
const newSentry = (links: LaunchEvent["links"] = NONE, o: Partial<LaunchEvent> = {}) =>
  sentryLaunch({ token: TOKEN, links, blockTimestamp: nowS(), ...o })

describe("setting", () => {
  it("is off for every chat type and for a row saved before it existed", () => {
    for (const kind of ["private", "group", "supergroup", "channel"] as const) {
      expect(feedsOn(kind).linksOnly).toBe("off")
      const { linksOnly: _, ...old } = feedsOn(kind)
      expect(readSettings(old, kind).linksOnly).toBe("off")
      expect(readSettings({ ...old, linksOnly: "some" }, kind).linksOnly).toBe("off")
      expect(readSettings({ ...old, linksOnly: "all" }, kind).linksOnly).toBe("all")
    }
  })

  it("Reset to default on Token alerts turns it off; the NFT screens keep it", () => {
    expect(resetScreen(prefs("all"), "token", "private").linksOnly).toBe("off")
    expect(resetScreen(prefs("all"), "nft_all", "private").linksOnly).toBe("all")
  })
})

describe("NEW TOKEN", () => {
  describe.each(["off", "new", "all"] as const)("Links only %s", (value) => {
    it("a launch without links is sent only when the filter is off (synthetic)", async () => {
      await addUser(sql, 1, prefs(value))
      await emit(newLaunch(NONE))
      await poll()
      expect(await status()).toEqual(value === "off" ? ["new:pending"] : [])
    })

    it.each([
      ["X", X],
      ["Telegram", { ...NONE, telegram: "https://t.me/tok" }],
      ["website", { ...NONE, website: "https://tok.example" }],
    ])("a launch with a %s link is sent at once (synthetic)", async (_, links) => {
      await addUser(sql, 1, prefs(value))
      await emit(newLaunch(links))
      await poll()
      expect((await tick()).map((r) => r.alert)).toEqual(["new"])
    })

    it("a link that creatorLinks does not show counts as none (synthetic)", async () => {
      await addUser(sql, 1, prefs(value))
      await emit(newLaunch({ ...NONE, website: "javascript:alert(1)" }))
      await poll()
      expect((await status()).length).toBe(value === "off" ? 1 : 0)
    })

    it("links in a later details event send it, with the links (synthetic)", async () => {
      await addUser(sql, 1, prefs(value))
      await emit(newSentry())
      await poll()
      // Off sends at once; a filtered chat holds.
      expect((await tick()).length).toBe(value === "off" ? 1 : 0)
      await emit(details())
      await poll()
      const sent = await tick()
      expect(sent.length).toBe(value === "off" ? 0 : 1)
      const [row] = await listDeliveries(sql)
      expect(row!.card).not.toHaveProperty("needsLink")
      expect(row!.card.type === "card" && row!.card.card.links.map((l) => l.label)).toEqual(["X"])
    })

    it("details that never come drop a held card after 60 s (synthetic)", async () => {
      await addUser(sql, 1, prefs(value))
      const at = nowS()
      await emit(newSentry(NONE, { blockTimestamp: at }))
      await poll()
      const [held] = await sql<{ after: Date | null }[]>`
        select send_after as after from bot.deliveries`
      expect(held!.after?.getTime() ?? null).toBe(value === "off" ? null : (at + 60) * 1000)
      await expire()
      const sent = await tick()
      expect(sent.length).toBe(value === "off" ? 1 : 0)
      expect(await status()).toEqual([value === "off" ? "new:sent" : "new:skipped"])
    })

    it("details without links leave the card held, then drop it (synthetic)", async () => {
      await addUser(sql, 1, prefs(value))
      await emit(newSentry(), details({ links: NONE }))
      await poll()
      await expire()
      expect((await tick()).length).toBe(value === "off" ? 1 : 0)
    })

    it("a launch and its details read in one batch send it (synthetic)", async () => {
      await addUser(sql, 1, prefs(value))
      await emit(newSentry(), details())
      await poll()
      expect((await tick()).length).toBe(1)
    })

    it("a watched token is sent at once without links (synthetic)", async () => {
      const u = await addUser(sql, 1, prefs(value))
      await addChat(sql, -1001, "supergroup", prefs(value, "supergroup"))
      await subscribe(sql, u, "watch", TOKEN)
      await watchToken(sql, -1001, TOKEN)
      await emit(newSentry())
      await poll()
      expect((await tick()).length).toBe(2)
    })
  })

  it("never sends a row that still waits for links, whatever its deadline (synthetic)", async () => {
    await addUser(sql, 1, prefs("new"))
    await emit(newSentry())
    await poll()
    // As when the deadline passes between the sender's drop and its read of the queue.
    await sql`update bot.deliveries set send_after = null`
    expect(await tick()).toEqual([])
  })

  it("holds only for the chats with the filter on (synthetic)", async () => {
    await addUser(sql, 1, prefs("off"))
    await addChat(sql, -1001, "supergroup", prefs("new", "supergroup"))
    await emit(newSentry())
    await poll()
    expect((await tick()).map((r) => r.chat_id)).toEqual(["1"])
  })
})

describe("other token alerts", () => {
  const card = (alert: (typeof TOKEN_ALERTS)[number]) =>
    ({ alert, token: TOKEN, launchpadKey: "inkypump" }) as never
  const cand = (alert: (typeof TOKEN_ALERTS)[number], unlinked: boolean): Candidate => ({
    alert,
    eventId: "1",
    target: TOKEN,
    dedupeKey: `${alert}:${TOKEN}`,
    priority: PRIORITY[alert],
    eventTs: nowS(),
    card: card(alert),
    mark: 8000,
    sizeBps: 1000,
    ...(unlinked ? { unlinked: true } : {}),
  })
  const audience = (value: LinksOnly, watching = false) => ({
    users: [{ userId: "u", chatId: "1", settings: prefs(value) }],
    chats: [
      { chatId: "-1", chatType: "supergroup" as const, settings: prefs(value, "supergroup") },
    ],
    watch: new Map(watching ? [[TOKEN, new Set(["u"])]] : []),
    chatWatch: new Map(watching ? [[TOKEN, new Set(["-1"])]] : []),
    mute: new Map(),
    lastPump: new Map(),
    watches: new Map(),
    nftMutes: new Map(),
    listingSent: new Map(),
    underSent: new Map(),
    lastFloor: new Map(),
  })
  const sentTo = (c: Candidate, value: LinksOnly, watching = false) =>
    route([c], audience(value, watching)).length

  it.each(TOKEN_ALERTS)("%s without a link", (alert) => {
    expect(sentTo(cand(alert, true), "off")).toBe(2)
    expect(sentTo(cand(alert, true), "new")).toBe(alert === "new" ? 0 : 2)
    expect(sentTo(cand(alert, true), "all")).toBe(0)
    // Watchers never get NEW TOKEN through the watch, only through the feed.
    expect(sentTo(cand(alert, true), "all", true)).toBe(2)
  })

  it.each(TOKEN_ALERTS)("%s with a link", (alert) => {
    for (const value of ["off", "new", "all"] as const)
      expect(sentTo(cand(alert, false), value)).toBe(2)
  })

  it.each([
    [NONE, ["bonding:pending"], []],
    [X, ["bonding:pending"], ["bonding:pending"]],
  ])(
    "All Tokens reads a trade's token links from its launch (synthetic)",
    async (links, off, all) => {
      await addUser(sql, 1, {
        ...prefs("off"),
        alerts: { ...prefs("off").alerts, new: { on: false, image: true } },
      })
      await addUser(sql, 2, {
        ...prefs("all"),
        alerts: { ...prefs("all").alerts, new: { on: false, image: true } },
      })
      const l = newLaunch(links, { txHash: hash(0x1a) })
      await emit(
        l,
        trade({ soldBps: 8100, quoteAmount: String(ETH / 100n), blockTimestamp: nowS() }),
      )
      await poll()
      const rows = await listDeliveries(sql)
      const of = (chat: string) =>
        rows.filter((r) => r.chat_id === chat).map((r) => `${r.alert}:${r.status}`)
      expect(of("1")).toEqual(off)
      expect(of("2")).toEqual(all)
    },
  )

  it("All Tokens counts the links of a details event (synthetic)", async () => {
    await addUser(sql, 1, prefs("all"))
    await emit(newSentry(), details())
    await poll()
    await sql`delete from bot.deliveries`
    await emit(bigBuy(nowS()))
    await poll()
    expect(await status()).toEqual(["big:pending"])
  })
})

describe("early alerts of a token still waiting for links", () => {
  /** A chat that gets the trade alerts but no NEW TOKEN, so each row below is the trade's. */
  const trades = (linksOnly: LinksOnly): Settings => ({
    ...prefs(linksOnly),
    alerts: { ...prefs(linksOnly).alerts, new: { on: false, image: true } },
  })
  const launched = () => nowS() - 40
  const rows = () =>
    sql<{ alert: string; status: string; after: Date | null }[]>`
      select alert, status, send_after as after from bot.deliveries order by id`

  it("All Tokens holds a BIG BUY until 60 s after launch and sends it when links arrive (synthetic)", async () => {
    await addUser(sql, 1, trades("all"))
    const at = launched()
    await emit(newSentry(NONE, { blockTimestamp: at }), bigBuy(at + 10))
    await poll()
    const [held] = await rows()
    expect([held!.alert, held!.after?.getTime()]).toEqual(["big", (at + 60) * 1000])
    expect(await tick()).toEqual([])
    await emit(details({ blockTimestamp: at + 30 }))
    const pumpArm = new PumpArm()
    await poll({ pumpArm })
    // Only a released PUMPING counts for PUMPING's once-per-rise.
    expect(pumpArm.draft().fired(TOKEN, "1")).toBe(false)
    expect((await tick()).map((r) => r.alert)).toEqual(["big"])
  })

  const devSell = (at: number) =>
    swap({
      launchpad: "sentrylauncher",
      token: TOKEN,
      side: "sell",
      trader: addr(0xc1),
      quoteAmount: String(ETH / 100n),
      blockTimestamp: at,
    })
  /** A pool buy of 0.05 ETH, under BIG BUY's minimum, leaving the market cap at `eth`. */
  const pumpTo = (eth: bigint, at: number) =>
    swap({
      launchpad: "sentrylauncher",
      token: TOKEN,
      marketCap: String(eth * ETH),
      blockTimestamp: at,
    })

  it.each([
    ["devsell", (at: number) => [devSell(at + 10)]],
    ["pumping", (at: number) => [pumpTo(20n, at + 5), pumpTo(30n, at + 10)]],
  ])("holds %s the same way and releases it (synthetic)", async (alert, events) => {
    await addUser(sql, 1, trades("all"))
    const at = launched()
    await emit(newSentry(NONE, { blockTimestamp: at }), ...events(at))
    await poll()
    expect((await rows()).map((r) => [r.alert, r.after?.getTime()])).toEqual([
      [alert, (at + 60) * 1000],
    ])
    await emit(details({ blockTimestamp: at + 30 }))
    await poll()
    expect((await tick()).map((r) => r.alert)).toEqual([alert])
  })

  describe("PUMPING's once per rise", () => {
    /** A held PUMPING at launch + 10 s, with the re-arm state kept between polls. */
    const heldPump = async () => {
      await addUser(sql, 1, trades("all"))
      const at = launched()
      const pumpArm = new PumpArm()
      await emit(newSentry(NONE, { blockTimestamp: at }), pumpTo(20n, at + 5), pumpTo(30n, at + 10))
      await poll({ pumpArm })
      return { at, pumpArm }
    }
    const pumpRows = async () => (await rows()).map((r) => r.status)

    it("queues no second one while the first is held (synthetic)", async () => {
      const { at, pumpArm } = await heldPump()
      await emit(pumpTo(31n, at + 15))
      await poll({ pumpArm })
      expect(await pumpRows()).toEqual(["pending"])
    })

    it("queues one when two swaps of one batch both qualify (synthetic)", async () => {
      await addUser(sql, 1, trades("all"))
      const at = launched()
      await emit(
        newSentry(NONE, { blockTimestamp: at }),
        pumpTo(20n, at + 5),
        pumpTo(30n, at + 10),
        pumpTo(31n, at + 11),
      )
      await poll()
      expect(await pumpRows()).toEqual(["pending"])
    })

    it("sends no second one after the first is released (synthetic)", async () => {
      const { at, pumpArm } = await heldPump()
      await emit(details({ blockTimestamp: at + 30 }))
      await poll({ pumpArm })
      await emit(pumpTo(31n, at + 35))
      await poll({ pumpArm })
      expect(await pumpRows()).toEqual(["pending"])
    })

    it("a dropped one was never shown, so the next is sent (synthetic)", async () => {
      const { at, pumpArm } = await heldPump()
      await expire()
      await tick()
      await emit(details({ blockTimestamp: at + 70 }))
      await poll({ pumpArm })
      await emit(pumpTo(31n, at + 75))
      await poll({ pumpArm })
      expect((await tick()).map((r) => r.alert)).toEqual(["pumping"])
    })
  })

  it("drops the held BIG BUY when no links arrive (synthetic)", async () => {
    await addUser(sql, 1, trades("all"))
    const at = launched()
    await emit(newSentry(NONE, { blockTimestamp: at }), bigBuy(at + 10))
    await poll()
    await expire()
    expect(await tick()).toEqual([])
    expect(await status()).toEqual(["big:skipped"])
  })

  it("does not hold a BIG BUY once the links are known (synthetic)", async () => {
    await addUser(sql, 1, trades("all"))
    const at = launched()
    await emit(newSentry(NONE, { blockTimestamp: at }), details({ blockTimestamp: at + 30 }))
    await poll()
    await emit(bigBuy(at + 35))
    await poll()
    expect((await rows()).map((r) => [r.alert, r.after])).toEqual([["big", null]])
  })

  it("skips a BIG BUY made 60 s or more after launch with no links (synthetic)", async () => {
    await addUser(sql, 1, trades("all"))
    const at = nowS() - 90
    await emit(newSentry(NONE, { blockTimestamp: at }), bigBuy(at + 60))
    await poll()
    expect(await rows()).toEqual([])
  })

  it("leaves New Tokens and watched tokens with no hold (synthetic)", async () => {
    await addUser(sql, 1, trades("new"))
    const u = await addUser(sql, 2, trades("all"))
    await subscribe(sql, u, "watch", TOKEN)
    const at = launched()
    await emit(newSentry(NONE, { blockTimestamp: at }), bigBuy(at + 10))
    await poll()
    expect((await rows()).map((r) => [r.alert, r.after])).toEqual([
      ["big", null],
      ["big", null],
    ])
  })

  /** Thirteen Sentry launches without links, enough for a flood; TOKEN is the twelfth. */
  const flooded = (at: number) =>
    Array.from({ length: 13 }, (_, i) =>
      sentryLaunch({
        token: i === 11 ? TOKEN : addr(0xf000 + i),
        creator: addr(0xc000 + i),
        name: `N${i}`,
        ticker: `T${i}`,
        txHash: hash(0xf000 + i),
        blockTimestamp: at,
        links: NONE,
      }),
    )

  describe("a held PUMPING on a curve", () => {
    const queue = async () => {
      await addUser(sql, 1, prefs("all"))
      const held = {
        eventId: "1",
        chatId: "1",
        chatType: "private" as const,
        threadId: null,
        alert: "pumping" as const,
        token: TOKEN,
        dedupeKey: `pump:${TOKEN}`,
        priority: PRIORITY.pumping,
        eventTs: nowS(),
        payload: { type: "text" as const, html: "x" },
        supersedesBonding: false,
        needsLink: nowS() + 60,
      }
      await write(sql, [held], null)
    }

    it("does not start the hourly limit when dropped (synthetic)", async () => {
      await queue()
      const counted = async () => (await loadAudience(sql, [TOKEN])).lastPump.size
      expect(await counted()).toBe(1)
      await expire()
      await tick()
      expect(await counted()).toBe(0)
    })

    it("holds back no pool PUMPING (synthetic)", async () => {
      await queue()
      expect((await loadAudience(sql, [TOKEN])).heldPump?.size).toBe(0)
    })

    it("leaves the pool re-arm state alone when released (synthetic)", async () => {
      await queue()
      const pumpArm = new PumpArm()
      await emit(details())
      await poll({ pumpArm })
      expect(pumpArm.draft().fired(TOKEN, "1")).toBe(false)
    })
  })

  describe("New Tokens, an alert of a token still waiting for links", () => {
    const queue = async () => {
      await addUser(sql, 1, prefs("new"))
      const at = launched()
      await emit(newSentry(NONE, { blockTimestamp: at }), bigBuy(at + 20))
      await poll()
      return at
    }

    it("follows the held NEW TOKEN once links arrive (synthetic)", async () => {
      const at = await queue()
      expect(await tick()).toEqual([])
      await emit(details({ blockTimestamp: at + 30 }))
      await poll()
      expect((await tick()).map((r) => r.alert)).toEqual(["new", "big"])
    })

    it("is sent once the NEW TOKEN is dropped (synthetic)", async () => {
      await queue()
      await expire()
      expect((await tick()).map((r) => r.alert)).toEqual(["big"])
    })
  })

  it("New Tokens: a launch that carries its links keeps the priority order (synthetic)", async () => {
    await addUser(sql, 1, prefs("new"))
    const at = nowS()
    await emit(
      launch({ token: TOKEN, links: X, blockTimestamp: at }),
      swap({ token: TOKEN, quoteAmount: String(ETH / 2n), blockTimestamp: at }),
    )
    await poll()
    expect((await tick()).map((r) => r.alert)).toEqual(["big", "new"])
  })

  describe("a NEW TOKEN with alerts waiting on it, in a busy chat", () => {
    /** `n` ready BIG BUY rows of other tokens, queued after everything already there. */
    const others = async (n: number) => {
      for (let i = 0; i < n; i++)
        await sql`
          insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card)
          values (1, 'private', 'big', ${addr(0xbb00 + i)}, ${`other:${i}`}, ${PRIORITY.big}, now(),
                  ${sql.json({ type: "text", html: "x" })})`
    }
    const names = (rows: PendingRow[]) =>
      rows.map((r) =>
        r.card.type === "newtokens" ? "newtokens" : r.token === TOKEN ? r.alert : "other",
      )
    /** Sends one message of the chat per call, 5 s apart. */
    const pacer = () => {
      const sent: PendingRow[] = []
      let t = Date.now()
      const sender = createSender({
        sql,
        send: async (r) => {
          sent.push(r)
          return { ok: true, messageId: 1 }
        },
        notify: async () => {},
        log: () => {},
        report: () => {},
        now: () => t,
      })
      return {
        sent,
        next: async () => {
          t += 5000
          await sender.tick()
        },
      }
    }

    it("takes their priority, so they are sent inside their window (synthetic)", async () => {
      await addUser(sql, 1, prefs("all"))
      const at = launched()
      await emit(newSentry(NONE, { blockTimestamp: at }), bigBuy(at + 10))
      await poll()
      await emit(details({ blockTimestamp: at + 30 }))
      await poll()
      await others(5)
      const s = pacer()
      await s.next()
      await s.next()
      // Three minutes on, what has not been sent is late.
      await sql`update bot.deliveries set event_ts = event_ts - interval '3 minutes' where status = 'pending'`
      await s.next()
      expect(names(s.sent)).toEqual(["new", "big"])
    })

    it("a grouped NEW TOKENS card takes their priority too (synthetic)", async () => {
      await addUser(sql, 1, prefs("all"))
      const at = launched()
      await emit(...flooded(at), bigBuy(at + 10))
      await poll()
      await emit(details({ blockTimestamp: at + 30 }))
      await poll()
      await sql`delete from bot.deliveries where alert = 'new' and card->>'type' <> 'newtokens'`
      await expire()
      await others(5)
      const s = pacer()
      await s.next()
      await s.next()
      expect(names(s.sent)).toEqual(["newtokens", "big"])
    })

    it.each([
      ["was not released", { released: false }],
      ["is another chat's", { chat: 2 }],
      ["is already sent", { status: "sent" }],
      ["is another token's", { token: addr(0xdead) }],
    ])("keeps its own priority when the other alert %s (synthetic)", async (_, o) => {
      const {
        released = true,
        chat = 1,
        status = "pending",
        token = TOKEN,
      } = o as { released?: boolean; chat?: number; status?: string; token?: string }
      const row = (
        chatId: number,
        alert: string,
        ca: string,
        priority: number,
        state: string,
        card: object,
      ) => sql`
        insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card, status, send_after)
        values (${chatId}, 'private', ${alert}, ${ca}, ${`${alert}:${ca}:${priority}`}, ${priority}, now(),
                ${sql.json(card as never)}, ${state},
                ${priority === 0 ? sql`now() + interval '1 hour'` : null})`
      const text = { type: "text", html: "x" }
      await row(1, "new", TOKEN, PRIORITY.new, "pending", text)
      await row(chat, "devsell", token, 0, status, released ? { ...text, released: true } : text)
      await row(1, "big", addr(0xbb00), PRIORITY.big, "pending", text)
      const s = pacer()
      await s.next()
      expect(s.sent.map((r) => r.alert)).toEqual(["big"])
    })
  })

  describe("once links arrive", () => {
    /** Releases a held NEW TOKEN and BIG BUY of one Sentry token. */
    const release = async () => {
      await addUser(sql, 1, prefs("all"))
      const at = launched()
      await emit(newSentry(NONE, { blockTimestamp: at }), bigBuy(at + 10))
      await poll()
      await emit(details({ blockTimestamp: at + 30 }))
      await poll()
    }

    it("NEW TOKEN sends before the token's other alerts (synthetic)", async () => {
      await release()
      expect((await tick()).map((r) => r.alert)).toEqual(["new", "big"])
    })

    it.each(["skipped", "failed"])("a %s NEW TOKEN blocks nothing (synthetic)", async (state) => {
      await release()
      await sql`update bot.deliveries set status = ${state}, summarized = true where alert = 'new'`
      expect((await tick()).map((r) => r.alert)).toEqual(["big"])
    })

    it("a chat with the filter off keeps the priority order (synthetic)", async () => {
      await addUser(sql, 1, prefs("off"))
      const at = launched()
      await emit(newSentry(NONE, { blockTimestamp: at }), bigBuy(at + 10))
      await poll()
      expect((await tick()).map((r) => r.alert)).toEqual(["big", "new"])
    })

    it("a chat with the filter off keeps that order for a buy read with the details (synthetic)", async () => {
      await addUser(sql, 1, prefs("off"))
      const at = launched()
      await emit(newSentry(NONE, { blockTimestamp: at }))
      await poll()
      await emit(details({ blockTimestamp: at + 30 }), bigBuy(at + 31))
      await poll()
      expect((await tick()).map((r) => r.alert)).toEqual(["big", "new"])
    })

    it("a chat with the filter off gets a flooded token's BIG BUY without the grouped card (synthetic)", async () => {
      await addUser(sql, 1, prefs("off"))
      // Launched now, so the card's minute has not ended.
      const at = nowS()
      await emit(...flooded(at), bigBuy(at))
      await poll()
      const sent = await tick()
      expect(sent.filter((r) => r.alert === "big")).toHaveLength(1)
      expect(sent.filter((r) => r.card.type === "newtokens")).toEqual([])
    })

    it("New Tokens: a BIG BUY read with the details follows the held NEW TOKEN (synthetic)", async () => {
      await addUser(sql, 1, prefs("new"))
      const at = launched()
      await emit(newSentry(NONE, { blockTimestamp: at }))
      await poll()
      await emit(details({ blockTimestamp: at + 30 }), bigBuy(at + 31))
      await poll()
      expect((await tick()).map((r) => r.alert)).toEqual(["new", "big"])
    })

    it("a BIG BUY read with the details, so never held, still follows NEW TOKEN (synthetic)", async () => {
      await addUser(sql, 1, prefs("all"))
      const at = launched()
      await emit(newSentry(NONE, { blockTimestamp: at }))
      await poll()
      await emit(details({ blockTimestamp: at + 30 }), bigBuy(at + 31))
      await poll()
      expect((await tick()).map((r) => r.alert)).toEqual(["new", "big"])
    })

    it("another chat's waiting NEW TOKEN blocks nothing (synthetic)", async () => {
      await addChat(sql, -1001, "supergroup", prefs("all", "supergroup"))
      await release()
      // The DM's own NEW TOKEN is out of the way; the group's still waits.
      await sql`update bot.deliveries set status = 'sent' where alert = 'new' and chat_id = 1`
      await sql`
        update bot.deliveries set send_after = now() + interval '1 minute'
        where alert = 'new' and chat_id = -1001`
      expect((await tick()).map((r) => `${r.chat_id}:${r.alert}`)).toEqual(["1:big"])
    })

    it("a grouped NEW TOKENS card with the token sends first (synthetic)", async () => {
      await addUser(sql, 1, prefs("all"))
      const at = launched()
      await emit(...flooded(at), bigBuy(at + 10))
      await poll()
      await emit(details({ blockTimestamp: at + 30 }))
      await poll()
      const sent = async () =>
        (await tick()).flatMap((r) =>
          r.card.type === "newtokens" ? ["newtokens"] : r.alert === "big" ? ["big"] : [],
        )
      await emit(bigBuy(at + 35))
      await poll()
      // The card waits for its minute, and both buys wait for the card.
      expect(await sent()).toEqual([])
      await expire()
      expect(await sent()).toEqual(["newtokens", "big", "big"])
    })
  })
})

describe("links already stored when the launch is read", () => {
  it("NEW TOKEN is not held and shows them (synthetic)", async () => {
    await addUser(sql, 1, prefs("new"))
    const [launchId] = await emit(newSentry(), details())
    await poll({ maxId: launchId })
    const [row] = await sql<{ after: Date | null }[]>`
      select send_after as after from bot.deliveries`
    expect(row!.after).toBeNull()
    const [sent] = await tick()
    expect(sent!.card.type === "card" && sent!.card.card.links.map((l) => l.label)).toEqual(["X"])
  })

  it("a grouped entry is not held (synthetic)", async () => {
    await addUser(sql, 1, prefs("new"))
    const at = nowS()
    const launches = Array.from({ length: 13 }, (_, i) =>
      sentryLaunch({
        token: i === 11 ? TOKEN : addr(0xf000 + i),
        creator: addr(0xc000 + i),
        name: `N${i}`,
        ticker: `T${i}`,
        txHash: hash(0xf000 + i),
        blockTimestamp: at,
        links: NONE,
      }),
    )
    const ids = await emit(...launches, details())
    await poll({ maxId: ids[12] })
    const card = (await listDeliveries(sql)).map((r) => r.card).find((c) => c.type === "newtokens")
    const entry = card?.type === "newtokens" && card.entries.find((e) => e.token === TOKEN)
    expect(entry).toBeTruthy()
    expect(entry).not.toHaveProperty("needsLink")
  })
})

describe("the throttled notice", () => {
  it("counts no alert dropped for want of links (synthetic)", async () => {
    const chat = -1001
    await addChat(sql, chat, "supergroup")
    const row = (
      key: string,
      alert: string,
      status: string,
      card: object,
      summarized = true,
    ) => sql`
      insert into bot.deliveries (chat_id, chat_type, alert, dedupe_key, priority, event_ts, card, status, summarized)
      values (${chat}, 'supergroup', ${alert}, ${key}, 1, now(), ${sql.json(card as never)}, ${status}, ${summarized})`
    const text = { type: "text", html: "x" }
    await row("s1", "summary", "sent", text)
    await row("s2", "summary", "sent", text)
    await sql`update bot.deliveries set created_at = now() - interval '20 minutes'`
    await row("a", "big", "skipped", text, false)
    for (const k of ["b", "c"]) await row(k, "new", "skipped", { ...text, needsLink: true })
    await row("d", "new", "skipped", { type: "newtokens", launchpad: "Sentry", entries: [] })
    const notify = vi.fn(async () => {})
    await createSender({
      sql,
      send: async () => ({ ok: true, messageId: 1 }),
      notify,
      log: () => {},
      report: () => {},
    }).tick()
    expect(notify).toHaveBeenCalledWith(String(chat), "throttled", {
      top: "big",
      topCount: 1,
      total: 1,
    })
  })
})

describe("launch floods", () => {
  const flood = (
    launchpad: "inkypump" | "sentrylauncher",
    links: (i: number) => LaunchEvent["links"],
  ) => {
    const at = nowS()
    return Array.from({ length: 13 }, (_, i) =>
      (launchpad === "inkypump" ? launch : sentryLaunch)({
        launchpad,
        token: addr(0xf000 + i),
        creator: addr(0xc000 + i),
        name: `N${i}`,
        ticker: `T${i}`,
        txHash: hash(0xf000 + i),
        blockTimestamp: at,
        links: links(i),
      }),
    )
  }
  const grouped = async (chat: string) => {
    const rows = await listDeliveries(sql)
    return rows
      .filter((r) => r.chat_id === chat && r.card.type === "newtokens")
      .flatMap((r) => (r.card.type === "newtokens" ? r.card.entries.map((e) => e.token) : []))
  }

  it("leaves tokens without links out of a filtered chat's grouped card (synthetic)", async () => {
    await addUser(sql, 1, prefs("off"))
    await addUser(sql, 2, prefs("new"))
    await subscribe(sql, "2", "watch", addr(0xf00b))
    // The flood holds launches 10 to 12: 10 has a link, 11 is watched, 12 has neither.
    await emit(...flood("inkypump", (i) => (i === 10 ? X : NONE)))
    await poll()
    expect(await grouped("1")).toEqual([addr(0xf00a), addr(0xf00b), addr(0xf00c)])
    expect(await grouped("2")).toEqual([addr(0xf00a), addr(0xf00b)])
  })

  it("holds a Sentry grouped card and keeps only the tokens whose links arrived (synthetic)", async () => {
    await addUser(sql, 1, prefs("new"))
    await emit(...flood("sentrylauncher", () => NONE))
    await poll()
    await emit(details({ token: addr(0xf00b) }))
    await poll()
    await expire()
    const sent = await tick()
    const card = sent.map((r) => r.card).find((c) => c.type === "newtokens")
    expect(card?.type === "newtokens" && card.entries.map((e) => e.token)).toEqual([addr(0xf00b)])
    expect(card?.type === "newtokens" && card.entries[0]).not.toHaveProperty("needsLink")
  })

  it("moves a grouped card up once every held entry has its links (synthetic)", async () => {
    await addUser(sql, 1, prefs("new"))
    await emit(...flood("sentrylauncher", () => NONE))
    await poll()
    const wait = async () => {
      const [r] = await sql<{ s: number }[]>`
        select extract(epoch from send_after - event_ts)::int as s from bot.deliveries
        where card->>'type' = 'newtokens'`
      return r!.s
    }
    const links = (i: number) =>
      details({ token: addr(0xf000 + i), txHash: `launchpad:details:${i}` as never })
    expect(await wait()).toBe(60)
    await emit(links(10), links(11))
    await poll()
    expect(await wait()).toBe(60)
    await emit(links(12))
    await poll()
    expect(await wait()).toBe(30)
  })

  it("sends no grouped card when no links arrive (synthetic)", async () => {
    await addUser(sql, 1, prefs("all"))
    await emit(...flood("sentrylauncher", () => NONE))
    await poll()
    await expire()
    expect((await tick()).filter((r) => r.card.type === "newtokens")).toEqual([])
  })

  it.each([
    [90, 120],
    [120, 90],
  ])("a card upserted with send_after %i then %i keeps the later (synthetic)", async (a, b) => {
    const at = nowS()
    const row = (sendAfter: number, token: string) => ({
      chatId: "-1001",
      chatType: "supergroup" as const,
      threadId: null,
      dedupeKey: "newtokens:sentrylauncher:1",
      eventTs: at,
      sendAfter: at + sendAfter,
      payload: {
        type: "newtokens" as const,
        launchpad: "Sentry",
        entries: [{ token, name: "N", ticker: "T" }],
      },
    })
    await write(sql, [], null, [row(a, addr(1))])
    await write(sql, [], null, [row(b, addr(2))])
    const [r] = await sql<{ after: Date }[]>`select send_after as after from bot.deliveries`
    expect(r!.after.getTime()).toBe((at + 120) * 1000)
  })

  it("never sends a held entry before the deadline (synthetic)", async () => {
    await addUser(sql, 1, prefs("new"))
    await emit(...flood("sentrylauncher", () => NONE))
    await poll()
    expect((await tick()).filter((r) => r.card.type === "newtokens")).toEqual([])
  })
})

vi.setConfig({ testTimeout: 20_000 })
