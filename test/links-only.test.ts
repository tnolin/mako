import type { LaunchDetailsEvent, LaunchEvent } from "@ink-indexer/events"
import { afterAll, beforeEach, describe, expect, inject, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { pollOnce, write } from "../src/delivery/poller"
import { loadAudience, route } from "../src/delivery/recipients"
import { createSender } from "../src/delivery/sender"
import type { PendingRow } from "../src/platforms/telegram/send"
import type { Prices } from "../src/prices"
import type { Candidate } from "../src/rules/index"
import {
  basicPreset,
  type LinksOnly,
  PRIORITY,
  readSettings,
  resetScreen,
  type Settings,
  TOKEN_ALERTS,
} from "../src/settings"
import { addChat, addUser, listDeliveries, subscribe, watchToken } from "./helpers/bot"
import { insertEvents, resetDb } from "./helpers/db"
import { addr, ETH, hash, launch, NATIVE, trade } from "./helpers/events"
import { sentryLaunch } from "./helpers/sentrylauncher"

const prices: Prices = { usd: () => 2500, symbol: (q) => (q === NATIVE ? "ETH" : "xStock") }
const nowS = () => Math.floor(Date.now() / 1000)
const X = { twitter: "https://x.com/tok", telegram: null, website: null }
const NONE = { twitter: null, telegram: null, website: null }
const TOKEN = addr(0xd1)

let sql: Sql
beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(inject("databaseUrl"))
  await sql`insert into bot.state (key, value) values ('events_cursor', '0')`
})
afterAll(() => sql.end())

const prefs = (linksOnly: LinksOnly, kind: "private" | "supergroup" = "private"): Settings => ({
  ...basicPreset(kind),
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

const poll = () =>
  pollOnce({
    sql,
    prices,
    log: () => {},
    report: (e) => {
      throw e
    },
    readHolds: async () => ({ pct: 1, now: false }),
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
      expect(basicPreset(kind).linksOnly).toBe("off")
      const { linksOnly: _, ...old } = basicPreset(kind)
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
    await emit(
      trade({
        launchpad: "sentrylauncher",
        soldBps: 8100,
        quoteAmount: String(ETH / 100n),
        blockTimestamp: nowS(),
      }),
    )
    await poll()
    expect(await status()).toEqual(["bonding:pending"])
  })
})

describe("early alerts of a token still waiting for links", () => {
  /** A chat that gets the trade alerts but no NEW TOKEN, so each row below is the trade's. */
  const trades = (linksOnly: LinksOnly): Settings => ({
    ...prefs(linksOnly),
    alerts: { ...prefs(linksOnly).alerts, new: { on: false, image: true } },
  })
  const launched = () => nowS() - 40
  const bigBuy = (at: number) =>
    trade({
      launchpad: "sentrylauncher",
      token: TOKEN,
      soldBps: 1000,
      quoteAmount: String(ETH * 5n),
      blockTimestamp: at,
    })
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
    await poll()
    expect((await tick()).map((r) => r.alert)).toEqual(["big"])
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

  it("a dropped PUMPING does not start the hourly cooldown (synthetic)", async () => {
    await addUser(sql, 1, prefs("all"))
    const held = {
      eventId: "1",
      chatId: "1",
      chatType: "private" as const,
      threadId: null,
      alert: "pumping" as const,
      token: TOKEN,
      dedupeKey: `pumping:${TOKEN}`,
      priority: PRIORITY.pumping,
      eventTs: nowS(),
      payload: { type: "text" as const, html: "x" },
      supersedesBonding: false,
      needsLink: nowS() + 60,
    }
    await write(sql, [held], null)
    const cooling = async () => (await loadAudience(sql, [TOKEN])).lastPump.size
    // While it waits it counts, so a second pump is not queued beside it.
    expect(await cooling()).toBe(1)
    await expire()
    await tick()
    expect(await cooling()).toBe(0)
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

    it("alerts that were never held keep their priority order (synthetic)", async () => {
      await addUser(sql, 1, prefs("off"))
      const at = launched()
      await emit(newSentry(NONE, { blockTimestamp: at }), bigBuy(at + 10))
      await poll()
      expect((await tick()).map((r) => r.alert)).toEqual(["big", "new"])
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
      const token = (i: number) => (i === 11 ? TOKEN : addr(0xf000 + i))
      const launches = Array.from({ length: 13 }, (_, i) =>
        sentryLaunch({
          token: token(i),
          creator: addr(0xc000 + i),
          name: `N${i}`,
          ticker: `T${i}`,
          txHash: hash(0xf000 + i),
          blockTimestamp: at,
          links: NONE,
        }),
      )
      await emit(...launches, bigBuy(at + 10))
      await poll()
      await emit(details({ blockTimestamp: at + 30 }))
      await poll()
      const sent = async () =>
        (await tick()).flatMap((r) =>
          r.card.type === "newtokens" ? ["newtokens"] : r.alert === "big" ? ["big"] : [],
        )
      // The card waits for its minute, and the BIG BUY waits for the card.
      expect(await sent()).toEqual([])
      await expire()
      expect(await sent()).toEqual(["newtokens", "big"])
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

  it("sends no grouped card when no links arrive (synthetic)", async () => {
    await addUser(sql, 1, prefs("all"))
    await emit(...flood("sentrylauncher", () => NONE))
    await poll()
    await expire()
    expect((await tick()).filter((r) => r.card.type === "newtokens")).toEqual([])
  })

  it("never sends a held entry before the deadline (synthetic)", async () => {
    await addUser(sql, 1, prefs("new"))
    await emit(...flood("sentrylauncher", () => NONE))
    await poll()
    expect((await tick()).filter((r) => r.card.type === "newtokens")).toEqual([])
  })
})

vi.setConfig({ testTimeout: 20_000 })
