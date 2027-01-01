import { afterAll, beforeEach, describe, expect, it } from "vitest"
import type { Sql } from "../src/db"
import { type Audience, loadAudience, route } from "../src/delivery/recipients"
import type { NftAlertCard } from "../src/nft/card"
import type { Candidate } from "../src/rules/index"
import type { AlertKind, Settings } from "../src/settings"
import dump from "./fixtures/under-floor-flood.json"
import { addChat, addUser, feedsOn } from "./helpers/bot"
import { resetDb, testDatabaseUrl } from "./helpers/db"
import { addr, T0 } from "./helpers/events"

const C = addr(0xc0)
const wei = (n: number) => BigInt(Math.round(n * 1e9)) * 10n ** 9n
let seq = 0

const nftCard = (alert: string): NftAlertCard =>
  ({
    alert,
    title: alert,
    name: "X",
    contract: C,
    rows: [],
    extra: [],
    links: [],
  }) as unknown as NftAlertCard
function cand(alert: AlertKind, o: Partial<Candidate> = {}): Candidate {
  const id = String(++seq)
  return {
    alert,
    eventId: id,
    target: C,
    // Listing alerts read the token id and price from their key.
    dedupeKey: alert === "under" || alert === "rare" ? `list:${C}:${id}:1` : `${alert}:${id}`,
    priority: 3,
    eventTs: T0,
    card: nftCard(alert),
    feedEligible: true,
    ...o,
  }
}
const dm = (id: string, mod: (s: Settings) => void = () => {}) => {
  const settings = feedsOn("private")
  mod(settings)
  return { userId: id, chatId: `10${id}`, settings }
}
const grp = (chatId: string, mod: (s: Settings) => void = () => {}) => {
  const settings = feedsOn("supergroup")
  mod(settings)
  return { chatId, chatType: "supergroup" as const, settings }
}
function audience(o: Partial<Audience> = {}): Audience {
  return {
    users: [],
    chats: [],
    watch: new Map(),
    chatWatch: new Map(),
    mute: new Map(),
    lastPump: new Map(),
    watches: new Map(),
    nftMutes: new Map(),
    listingSent: new Map(),
    underSent: new Map(),
    lastFloor: new Map(),
    ...o,
  }
}
const who = (ds: ReturnType<typeof route>) => ds.map((d) => `${d.chatId}:${d.alert}`).sort()
const watching = (users: string[] = [], chats: string[] = []) =>
  new Map([[C, { users: new Set(users), chats: new Set(chats) }]])

describe("NFT routing", () => {
  it("a watcher gets All collections alerts with the toggle off; the feed needs a passing collection", () => {
    const off = dm("1", (s) => {
      s.alerts.minted.on = false
    })
    const feed = dm("2")
    const aud = audience({ users: [off, feed], watches: watching(["1"]) })
    const c = cand("minted", { markBps: 5000, feedEligible: false })
    expect(who(route([c], aud))).toEqual(["101:minted"])
    const real = cand("minted", { markBps: 5000, feedEligible: true })
    expect(who(route([real], aud))).toEqual(["101:minted", "102:minted"])
  })

  it("keeps the watcher's thresholds: a mark the watcher did not choose does not reach it", () => {
    const aud = audience({ users: [dm("1")], watches: watching(["1"]) })
    expect(route([cand("minted", { markBps: 2500 })], aud)).toEqual([])
    expect(route([cand("minted", { markBps: 5000 })], aud)).toHaveLength(1)
  })

  it("MINIMUM BID RAISED reaches a watcher whose MINTED marks are 75% only, and no feed", () => {
    const only75 = dm("1", (s) => {
      s.alerts.minted.marks = [7500]
    })
    const feed = dm("2")
    const aud = audience({ users: [only75, feed], watches: watching(["1"]) })
    const raise = cand("minted", { bidRaise: true, feedEligible: false })
    expect(who(route([raise], aud))).toEqual(["101:minted"])
    // Without the flag a candidate with no mark does not reach the 75% watcher.
    expect(route([cand("minted", { feedEligible: false })], aud)).toEqual([])
  })

  it("Watched only alerts never reach a chat that does not watch the collection, even a real one", () => {
    const aud = audience({ users: [dm("1")], chats: [grp("-5")] })
    for (const [kind, extra] of [
      ["under", { discountBps: 2500 }],
      ["rare", { rankBps: 50 }],
      ["floor", { floorBps: 2500, floorDir: "down" as const }],
      ["sweep", { sweepItems: 7 }],
      ["sale", { salePriceWei: wei(1) }],
      ["bigsale", { salePriceWei: wei(0.72) }],
    ] as const) {
      expect(route([cand(kind, { ...extra, feedEligible: true })], aud), kind).toEqual([])
    }
  })

  it("Watched only alerts reach a watcher at its thresholds, and a toggle that is off blocks them", () => {
    const u = dm("1", (s) => {
      s.alerts.sale.on = true
      s.alerts.sweep.on = false
    })
    const aud = audience({ users: [u], watches: watching(["1"]) })
    expect(who(route([cand("under", { discountBps: 2000 })], aud))).toEqual(["101:under"])
    expect(route([cand("under", { discountBps: 1999 })], aud)).toEqual([])
    expect(route([cand("rare", { rankBps: 1000 })], aud)).toHaveLength(1)
    expect(route([cand("rare", { rankBps: 1001 })], aud)).toEqual([])
    expect(route([cand("floor", { floorBps: 2000, floorDir: "up" })], aud)).toHaveLength(1)
    expect(route([cand("floor", { floorBps: 1999, floorDir: "up" })], aud)).toEqual([])
    expect(route([cand("sweep", { sweepItems: 9 })], aud)).toEqual([])
  })

  it("SOLD uses the one global minimum, and is off by default", () => {
    const on = dm("1", (s) => {
      s.alerts.sale.on = true
    })
    const aud = audience({ users: [on, dm("2")], watches: watching(["1", "2"]) })
    expect(route([cand("sale", { salePriceWei: wei(0.049) })], aud)).toEqual([])
    expect(who(route([cand("sale", { salePriceWei: wei(0.05) })], aud))).toEqual(["101:sale"])
    on.settings.alerts.sale.minWei = "0"
    expect(route([cand("sale", { salePriceWei: 1n })], aud)).toHaveLength(1)
  })

  it("BIG SALE reaches a DM watcher and a watching group at their own minimum, and nobody else", () => {
    const watcher = dm("1")
    const aud = audience({
      users: [watcher, dm("2")],
      chats: [grp("-5"), grp("-6")],
      watches: watching(["1"], ["-5"]),
    })
    expect(who(route([cand("bigsale", { salePriceWei: wei(0.72) })], aud))).toEqual([
      "-5:bigsale",
      "101:bigsale",
    ])
    expect(route([cand("bigsale", { salePriceWei: wei(0.06) })], aud)).toEqual([])
    watcher.settings.alerts.bigsale.minWei = String(wei(0.05))
    expect(who(route([cand("bigsale", { salePriceWei: wei(0.06) })], aud))).toEqual(["101:bigsale"])
  })

  it("a watcher with BIG SALE off gets SOLD for a big sale, and nothing when SOLD is off too", () => {
    const u = dm("1", (s) => {
      s.alerts.bigsale.on = false
      s.alerts.sale.on = true
    })
    const aud = audience({ users: [u], watches: watching(["1"]) })
    const events = () => [
      cand("sale", { eventId: "9", salePriceWei: wei(0.72), priority: 5 }),
      cand("bigsale", { eventId: "9", salePriceWei: wei(0.72), priority: 3 }),
    ]
    expect(who(route(events(), aud))).toEqual(["101:sale"])
    u.settings.alerts.sale.on = false
    expect(route(events(), aud)).toEqual([])
  })

  it("a watcher gets BIG SALE for a collection that fails the checks", () => {
    const aud = audience({ users: [dm("1")], watches: watching(["1"]) })
    const c = cand("bigsale", { salePriceWei: wei(0.72), feedEligible: false })
    expect(who(route([c], aud))).toEqual(["101:bigsale"])
  })

  it("BIG SALE beats SOLD for a watcher that qualifies for both", () => {
    const u = dm("1", (s) => {
      s.alerts.sale.on = true
    })
    const aud = audience({ users: [u], watches: watching(["1"]) })
    const sale = cand("sale", { eventId: "9", salePriceWei: wei(0.2), priority: 5 })
    const big = cand("bigsale", { eventId: "9", salePriceWei: wei(0.2), priority: 3 })
    expect(who(route([sale, big], aud))).toEqual(["101:bigsale"])
    const small = cand("bigsale", { eventId: "9", salePriceWei: wei(0.2), priority: 3 })
    u.settings.alerts.bigsale.minWei = String(wei(0.5))
    expect(who(route([sale, small], aud))).toEqual(["101:sale"])
  })

  it("RARE beats UNDER FLOOR for a chat that accepts both, and UNDER FLOOR serves a chat whose rare threshold rejects", () => {
    const strict = dm("2", (s) => {
      s.alerts.rare.topBps = 100
    })
    const aud = audience({ users: [dm("1"), strict], watches: watching(["1", "2"]) })
    const rare = cand("rare", { eventId: "7", rankBps: 500, priority: 2, dedupeKey: "list:k" })
    const under = cand("under", {
      eventId: "7",
      discountBps: 2500,
      priority: 3,
      dedupeKey: "list:k",
    })
    expect(who(route([rare, under], aud))).toEqual(["101:rare", "102:under"])
  })

  it("a muted collection gets nothing, watched or not", () => {
    const aud = audience({
      users: [dm("1"), dm("2")],
      chats: [
        grp("-5", (s) => {
          s.alerts.minted.on = true
        }),
      ],
      watches: watching(["1"], ["-5"]),
      nftMutes: new Map([[C, { users: new Set(["1", "2"]), chats: new Set(["-5"]) }]]),
    })
    expect(route([cand("minted", { markBps: 5000 }), cand("soldout")], aud)).toEqual([])
  })

  it("a group watches and receives at the group's thresholds, with the group's topic", () => {
    const g = grp("-5", (s) => {
      s.alerts.under.pctBps = 3000
      s.routes = { under: 77 }
      s.thread = 5
    })
    const aud = audience({ chats: [g], watches: watching([], ["-5"]) })
    expect(route([cand("under", { discountBps: 2500 })], aud)).toEqual([])
    const [d] = route([cand("under", { discountBps: 3000 })], aud)
    expect(d).toMatchObject({
      chatId: "-5",
      chatType: "supergroup",
      threadId: 77,
      alert: "under",
      token: C,
    })
    expect(d!.payload.type).toBe("nftalert")
    const feed = audience({ chats: [grp("-5")] })
    expect(route([cand("soldout")], feed)).toEqual([])
    const on = grp("-5", (s) => {
      s.alerts.soldout.on = true
    })
    expect(route([cand("soldout")], audience({ chats: [on] }))).toHaveLength(1)
    on.settings.pausedRoutes = ["soldout"]
    expect(route([cand("soldout")], audience({ chats: [on] }))).toEqual([])
  })

  it("a watcher with the feed on gets one delivery per event", () => {
    const aud = audience({ users: [dm("1")], watches: watching(["1"]) })
    expect(route([cand("soldout")], aud)).toHaveLength(1)
  })

  it("carries the image setting per kind", () => {
    const u = dm("1", (s) => {
      s.alerts.soldout.image = false
    })
    const aud = audience({ users: [u] })
    const [d] = route([cand("soldout")], aud)
    expect(d!.payload).toMatchObject({ type: "nftalert", image: false })
  })

  it("does not route MINT REMINDER (the scheduler does)", () => {
    const aud = audience({ users: [dm("1")], watches: watching(["1"]) })
    expect(route([cand("reminder")], aud)).toEqual([])
  })

  it("MINT UPDATED goes to a DM that watches with REMINDERS on, and never to the feed", () => {
    const off = dm("2", (s) => {
      s.alerts.reminder.on = false
    })
    const update = cand("reminder", { mintUpdate: true })
    const aud = audience({
      users: [dm("1"), off, dm("3")],
      watches: watching(["1", "2"]),
    })
    expect(who(route([update], aud))).toEqual(["101:reminder"])
  })

  it("MINT UPDATED always goes to a group or channel that watches, whatever its stored reminder value", () => {
    const update = cand("reminder", { mintUpdate: true })
    const off = (s: Settings) => {
      s.alerts.reminder.on = false
    }
    const aud = audience({
      chats: [grp("-9", off), grp("-8"), grp("-7")],
      watches: watching([], ["-9", "-8"]),
    })
    expect(who(route([update], aud))).toEqual(["-8:reminder", "-9:reminder"])
  })

  it("does not mix token and NFT state: a token mute does not mute a collection", () => {
    const aud = audience({ users: [dm("1")], mute: new Map([[C, new Set(["1"])]]) })
    expect(route([cand("soldout")], aud)).toHaveLength(1)
  })

  it("holds back a FLOOR alert for 6 hours per collection and direction", () => {
    const sent = (dir: string, ago: number) =>
      new Map([[`101:${C}:${dir}`, [{ ts: T0 - ago, key: "old" }]]])
    const base = { users: [dm("1")], watches: watching(["1"]) }
    const down = (key = "n") => cand("floor", { floorBps: 2500, floorDir: "down", dedupeKey: key })
    expect(route([down()], audience({ ...base, lastFloor: sent("down", 5 * 3600) }))).toEqual([])
    expect(
      route([down()], audience({ ...base, lastFloor: sent("down", 6 * 3600 + 1) })),
    ).toHaveLength(1)
    expect(route([down()], audience({ ...base, lastFloor: sent("up", 3600) }))).toHaveLength(1)
    expect(route([down("old")], audience({ ...base, lastFloor: sent("down", 600) }))).toHaveLength(
      1,
    )
    // Two moves in one batch: the second is held back.
    const two = [down("a"), { ...down("b"), eventId: "x2", eventTs: T0 + 60 }]
    expect(route(two, audience(base))).toHaveLength(1)
  })
})

describe("repeat listing alerts", () => {
  const DAY = 24 * 3600
  /** A listing of one NFT, as both listing rules key it. */
  const listing = (tokenId: number, price: bigint, at = T0, alert: AlertKind = "under") =>
    cand(alert, {
      discountBps: 2500,
      rankBps: 50,
      dedupeKey: `list:${C}:${tokenId}:${price}`,
      eventTs: at,
    })
  const watcher = () => audience({ users: [dm("1")], watches: watching(["1"]) })
  /** The price of each alert a fresh watcher gets for one NFT's listings, in the order given. */
  const alerted = (prices: number[], gapS = 600) =>
    route(
      prices.map((p, i) => listing(1, wei(p), T0 + i * gapS)),
      watcher(),
    ).map((d) => d.dedupeKey.split(":")[3])

  // RARE LISTING prices and block times recorded on Ink for two Primordia NFTs over a week.
  const PRIMORDIA: [tokenId: number, priceWei: bigint, ts: number][] = [
    [2379, 80900000000000000n, 1798606347],
    [2379, 77700000000000000n, 1798609953],
    [2379, 75000000000000000n, 1798611294],
    [2379, 73800000000000000n, 1798613011],
    [2379, 71999999999999990n, 1798614813],
    [2379, 73000000000000000n, 1798616458],
    [2379, 71800000000000000n, 1798618176],
    [2379, 73200000000000000n, 1798618685],
    [2379, 77200000000000000n, 1798620976],
    [2379, 78800000000000000n, 1798622013],
    [2379, 75800000000000000n, 1798623050],
    [2379, 75600000000000000n, 1798624767],
    [2379, 77600000000000000n, 1798626952],
    [2379, 78700000000000000n, 1798628449],
    [2379, 80000000000000000n, 1798631335],
    [2379, 78100000000000000n, 1798649712],
    [2379, 75200000000000000n, 1798649752],
    [2379, 75700000000000000n, 1798651469],
    [2379, 72400000000000000n, 1798760827],
    [2380, 70200000000000000n, 1798723579],
    [2380, 69900000000000000n, 1798723581],
    [2380, 67800000000000000n, 1798746881],
    [2380, 62400000000000000n, 1798750482],
    [2380, 60500000000000000n, 1798752283],
    [2380, 58600000000000000n, 1798754085],
    [2380, 56900000000000000n, 1798755885],
    [2380, 69800000000000000n, 1798758134],
    [2380, 68800000000000000n, 1798765483],
  ]

  it("sends 5 alerts for the 28 recorded listings of two relisted Primordia NFTs", () => {
    const sent = route(
      [...PRIMORDIA]
        .sort((a, b) => a[2] - b[2])
        .map(([id, price, ts]) => listing(id, price, ts, "rare")),
      watcher(),
    )
    expect(
      sent.map((d) => [d.dedupeKey.split(":")[2], d.dedupeKey.split(":")[3], d.eventTs]),
    ).toEqual([
      ["2379", "80900000000000000", 1798606347],
      ["2379", "71999999999999990", 1798614813],
      ["2380", "70200000000000000", 1798723579],
      ["2380", "62400000000000000", 1798750482],
      ["2379", "72400000000000000", 1798760827],
    ])
  })

  it("alerts every different NFT of a collection, however many alerted that hour", () => {
    const batch = [1, 2, 3, 4].map((id) => listing(id, wei(1), T0 + id * 60))
    expect(route(batch, watcher())).toHaveLength(4)
  })

  it("stays silent for a higher price and for a 9% lower one", () => {
    expect(alerted([1, 1.2, 0.91])).toEqual([String(wei(1))])
  })

  it("alerts again at exactly 10% lower, and on the second of two 6% drops", () => {
    expect(alerted([1, 0.9])).toEqual([String(wei(1)), String(wei(0.9))])
    expect(alerted([1, 0.94, 0.8836])).toEqual([String(wei(1)), String(wei(0.8836))])
  })

  it("measures the drop from the latest alert, not the first one", () => {
    expect(alerted([1, 0.8, 0.75])).toEqual([String(wei(1)), String(wei(0.8))])
  })

  it("alerts the NFT again 24 hours after its latest alert, at a new price", () => {
    expect(alerted([1, 1.1], DAY - 1)).toHaveLength(1)
    expect(alerted([1, 1.1], DAY)).toHaveLength(2)
  })

  it("counts an UNDER FLOOR alert for a later RARE LISTING, and the other way round", () => {
    for (const [first, then] of [
      ["under", "rare"],
      ["rare", "under"],
    ] as const) {
      const batch = [listing(1, wei(1), T0, first), listing(1, wei(0.95), T0 + 60, then)]
      expect(who(route(batch, watcher()))).toEqual([`101:${first}`])
    }
  })

  it("keeps each chat's own history", () => {
    const aud = audience({
      users: [dm("1"), dm("2")],
      chats: [grp("-5")],
      watches: watching(["1", "2"], ["-5"]),
      listingSent: new Map([[`101:${C}:1`, [{ ts: T0 - 60, key: `list:${C}:1:${wei(1)}` }]]]),
    })
    expect(who(route([listing(1, wei(0.95))], aud))).toEqual(["-5:under", "102:under"])
  })

  it("does not count a candidate's own earlier row against it", () => {
    const own = `list:${C}:1:${wei(1)}`
    const aud = { ...watcher(), listingSent: new Map([[`101:${C}:1`, [{ ts: T0, key: own }]]]) }
    expect(route([listing(1, wei(1))], aud)).toHaveLength(1)
  })
})

describe("UNDER FLOOR alerts during a flood", () => {
  const OTHER = addr(0xc1)
  /** A listing under the floor of a different NFT for each token id. */
  const listing = (
    tokenId: number,
    price: bigint,
    at = T0,
    alert: AlertKind = "under",
    contract = C,
  ) =>
    cand(alert, {
      target: contract,
      discountBps: 2500,
      rankBps: 50,
      dedupeKey: `list:${contract}:${tokenId}:${price}`,
      eventTs: at,
    })
  const watcher = () =>
    audience({
      users: [dm("1")],
      watches: new Map(
        [C, OTHER].map((c) => [c, { users: new Set(["1"]), chats: new Set<string>() }]),
      ),
    })
  /** Ten alerts a minute apart, at prices from 110 down to 101. */
  const ten = (alert: AlertKind = "under") =>
    Array.from({ length: 10 }, (_, i) => listing(i + 1, wei(110 - i), T0 + i * 60, alert))
  const tokens = (ds: ReturnType<typeof route>) => ds.map((d) => Number(d.dedupeKey.split(":")[2]))
  /** Token ids alerted after the first ten. */
  const beyond = (more: Candidate[], first = ten()) =>
    tokens(route([...first, ...more], watcher())).slice(first.length)

  it("sends the first 10, then only a price at least 10% below the lowest of them", () => {
    expect(route(ten(), watcher())).toHaveLength(10)
    // 10% below the lowest (101) is 90.9.
    expect(beyond([listing(11, wei(91.91), T0 + 600)])).toEqual([])
    expect(beyond([listing(11, wei(90.9) + 1n, T0 + 600)])).toEqual([])
    expect(beyond([listing(11, wei(90.9), T0 + 600)])).toEqual([11])
  })

  it("compares the next one with the price sent during the flood", () => {
    const more = [
      listing(11, wei(90), T0 + 600),
      listing(12, wei(81) + 1n, T0 + 601),
      listing(13, wei(81), T0 + 602),
    ]
    expect(beyond(more)).toEqual([11, 13])
  })

  it("sends any price again once fewer than 10 alerts remain in the past hour", () => {
    expect(beyond([listing(11, wei(200), T0 + 3599)])).toEqual([])
    expect(beyond([listing(11, wei(200), T0 + 3600)])).toEqual([11])
  })

  it("leaves RARE LISTING alone, during a flood and in its count", () => {
    expect(beyond([listing(11, wei(200), T0 + 600, "rare")])).toEqual([11])
    expect(beyond([listing(11, wei(200), T0 + 600)], ten("rare"))).toEqual([11])
  })

  it("sends RARE LISTING for a listing whose UNDER FLOOR is held back", () => {
    const rare = { ...listing(11, wei(200), T0 + 600, "rare"), priority: 9 }
    const under = { ...listing(11, wei(200), T0 + 600), eventId: rare.eventId }
    const ds = route([...ten(), under, rare], watcher())
    expect(ds.slice(10).map((d) => d.alert)).toEqual(["rare"])
  })

  it("does not affect another collection or another chat", () => {
    expect(beyond([listing(11, wei(200), T0 + 600, "under", OTHER)])).toEqual([11])
    const aud = {
      ...watcher(),
      users: [dm("1"), dm("2")],
      watches: watching(["1", "2"]),
      underSent: new Map([[`101:${C}`, ten().map((c) => ({ ts: c.eventTs, key: c.dedupeKey }))]]),
    }
    expect(who(route([listing(11, wei(200), T0 + 600)], aud))).toEqual(["102:under"])
  })

  it("sends 21 alerts for the 2,316 under floor listings recorded in an hour of one mint", () => {
    const recorded = (dump as [string, string, string, number][]).filter(
      ([, price, floor]) => BigInt(price) * 10n <= BigInt(floor) * 9n,
    )
    expect(recorded).toHaveLength(2316)
    const sent = route(
      recorded.map(([id, price, , ts]) => listing(Number(id), BigInt(price), ts)),
      watcher(),
    )
    expect(sent.map((d) => d.dedupeKey.split(":").slice(2).join(" "))).toEqual([
      "4492 850000000000000",
      "9300 849900000000000",
      "1047 820000000000000",
      "3388 800000000000000",
      "8635 500000000000000",
      "8586 820000000000000",
      "2592 500000000000000",
      "4784 500000000000000",
      "8894 500000000000000",
      "2614 500000000000000",
      "8271 440000000000000",
      "1047 279999999999999",
      "2973 200000000000000",
      "1426 120000000000000",
      "4252 100000000000000",
      "1047 90000000000000",
      "279 75730000000000",
      "4252 64999999999999",
      "2050 58000000000000",
      "6840 50000000000000",
      "1464 45000000000000",
    ])
  })
})

describe("separate candidates", () => {
  const open = () => cand("launch", { separate: true })

  it("NOW ON NFTX and a mint catch-up from one snapshot both reach one chat", () => {
    const aud = audience({ users: [dm("1")], chats: [grp("-5")], watches: watching(["1"], ["-5"]) })
    const catchUp = cand("mintstart")
    const o = open()
    const ds = route([{ ...catchUp, eventId: o.eventId }, o], aud)
    expect(who(ds)).toEqual(["-5:launch", "-5:mintstart", "101:launch", "101:mintstart"])
  })

  it("NOW ON NFTX, the auction catch-up and a mint catch-up from one snapshot all reach one chat", () => {
    const aud = audience({ users: [dm("1")], chats: [grp("-5")], watches: watching(["1"], ["-5"]) })
    const o = open()
    const auction = { ...cand("upcoming", { separate: true }), eventId: o.eventId }
    const mint = { ...cand("mintstart"), eventId: o.eventId }
    expect(who(route([mint, o, auction], aud))).toEqual([
      "-5:launch",
      "-5:mintstart",
      "-5:upcoming",
      "101:launch",
      "101:mintstart",
      "101:upcoming",
    ])
  })

  it("two ordinary candidates from one event still give the chat one alert", () => {
    const aud = audience({ users: [dm("1")], watches: watching(["1"]) })
    const a = cand("mintstart")
    const b = { ...cand("minted", { markBps: 5000 }), eventId: a.eventId }
    expect(who(route([a, b], aud))).toEqual(["101:mintstart"])
  })

  it("two separate candidates of one event are both delivered", () => {
    const aud = audience({ users: [dm("1")], watches: watching(["1"]) })
    const a = open()
    const b = { ...cand("soldout", { separate: true }), eventId: a.eventId }
    expect(who(route([a, b], aud))).toEqual(["101:launch", "101:soldout"])
  })

  it("a separate candidate still respects the chat's mute, pause and cap", () => {
    const muted = new Map([[C, { users: new Set(["1"]), chats: new Set<string>() }]])
    const aud = audience({
      users: [dm("1"), dm("2")],
      chats: [
        grp("-5", (s) => {
          s.pausedRoutes = ["launch"]
        }),
      ],
      watches: watching(["1", "2"], ["-5"]),
      nftMutes: muted,
    })
    expect(who(route([open()], aud))).toEqual(["102:launch"])
    const floor = cand("floor", { separate: true, floorDir: "up", floorBps: 2500 })
    const cooling = audience({
      users: [dm("1")],
      watches: watching(["1"]),
      lastFloor: new Map([[`101:${C}:up`, [{ ts: T0 - 60, key: "earlier" }]]]),
    })
    expect(route([floor], cooling)).toEqual([])
  })
})

describe("loadAudience for NFTs", () => {
  let sql: Sql
  beforeEach(async () => {
    await sql?.end()
    sql = await resetDb(testDatabaseUrl())
  })
  afterAll(() => sql.end())

  it("loads watches, mutes, listing alerts and the floor cooldown for the batch's contracts", async () => {
    const u1 = await addUser(sql, 101)
    const u2 = await addUser(sql, 102)
    await addChat(sql, -5, "supergroup")
    await sql`insert into bot.nft_watches (user_id, chat_id, contract) values
      (${u1}, null, ${C}), (null, -5, ${C}), (${u1}, null, ${addr(0xc9)})`
    await sql`insert into bot.collection_mutes (user_id, chat_id, contract) values (${u2}, null, ${C})`
    const row = (chat: number, alert: string, key: string, agoS: number) =>
      sql`insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card, status)
        values (${chat}, 'supergroup', ${alert}, ${C}, ${key}, 3, to_timestamp(${T0 - agoS}), '{}', 'sent')`
    await row(-5, "under", `list:${C}:1:100`, 100)
    // A day old, and still needed by a listing written 30 minutes late.
    await row(-5, "rare", `list:${C}:1:200`, 24 * 3600 + 1700)
    await row(-5, "under", `list:${C}:2:300`, 200)
    await row(-5, "under", `list:${C}:1:400`, 25 * 3600)
    await row(-5, "floor", `floor:${C}:down:1`, 3600)
    const aud = await loadAudience(sql, [C], T0)
    expect(aud.watches.get(C)).toEqual({ users: new Set([u1]), chats: new Set(["-5"]) })
    expect(aud.watches.has(addr(0xc9))).toBe(false)
    expect(aud.nftMutes.get(C)).toEqual({ users: new Set([u2]), chats: new Set() })
    const keys = (id: number) =>
      aud.listingSent
        .get(`-5:${C}:${id}`)
        ?.map((p) => p.key)
        .sort()
    expect(keys(1)).toEqual([`list:${C}:1:100`, `list:${C}:1:200`])
    expect(keys(2)).toEqual([`list:${C}:2:300`])
    expect(aud.lastFloor.get(`-5:${C}:down`)).toEqual([{ ts: T0 - 3600, key: `floor:${C}:down:1` }])
  })

  it("holds a repeat back after a restart, from the stored alerts", async () => {
    await addChat(sql, -5, "supergroup")
    await sql`insert into bot.nft_watches (user_id, chat_id, contract) values (null, -5, ${C})`
    await sql`insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card, status)
      values (-5, 'supergroup', 'under', ${C}, ${`list:${C}:1:${wei(1)}`}, 3, to_timestamp(${T0 - 3600}), '{}', 'sent')`
    const aud = await loadAudience(sql, [C], T0)
    const at = (price: number) =>
      cand("under", { discountBps: 2500, dedupeKey: `list:${C}:1:${wei(price)}` })
    expect(route([at(0.91)], aud)).toEqual([])
    expect(route([at(0.9)], aud)).toHaveLength(1)
  })

  it("limits a flood after a restart, from the stored alerts", async () => {
    await addChat(sql, -5, "supergroup")
    await sql`insert into bot.nft_watches (user_id, chat_id, contract) values (null, -5, ${C})`
    const row = (alert: string, id: number, price: number, status = "sent") =>
      sql`insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card, status)
        values (-5, 'supergroup', ${alert}, ${C}, ${`list:${C}:${id}:${wei(price)}`}, 3, to_timestamp(${T0 - 600}), '{}', ${status})`
    for (let i = 1; i <= 9; i++) await row("under", i, 100)
    for (let i = 21; i <= 30; i++) await row("rare", i, 1)
    await row("under", 31, 1, "superseded")
    const at = (price: number) =>
      cand("under", { discountBps: 2500, dedupeKey: `list:${C}:40:${wei(price)}` })
    expect(route([at(200)], await loadAudience(sql, [C], T0))).toHaveLength(1)
    await row("under", 10, 100)
    expect(route([at(91)], await loadAudience(sql, [C], T0))).toEqual([])
    expect(route([at(90)], await loadAudience(sql, [C], T0))).toHaveLength(1)
  })
})
