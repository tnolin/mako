import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { dm, LOOKUP_UNAVAILABLE, NOT_FOUND, popup, WATCH_LIMIT } from "../src/menus/copy"
import { loadNftState } from "../src/nft/state"
import { createBot } from "../src/platforms/telegram/bot"
import type { Prices } from "../src/prices"
import { saveUpcoming } from "../src/upcoming"
import { addUser } from "./helpers/bot"
import { insertEvents, resetDb, testDatabaseUrl } from "./helpers/db"
import { dexFixture, fakeDex, type Raw } from "./helpers/dex"
import { addr, launch, nftCollection } from "./helpers/events"
import { testImages } from "./helpers/images"
import { BOT_INFO, harness } from "./helpers/tg"

const TOKEN = addr(0xd1)
const INKU = "0x2473fbb6c037948f3d02ca65d6308d97fad826a1"
const NFT = addr(0xc0)
const SLUG = "example_worlds"
const prices: Prices = { usd: () => 2500, symbol: () => "ETH" }
const group = { id: -1001, type: "supergroup" as const, title: "G" }
const channel = { id: -1002, type: "channel" as const, title: "C" }

let sql: Sql
let h: ReturnType<typeof harness>
let fake: ReturnType<typeof fakeDex>

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
  const ids = await insertEvents(sql, [launch({ token: TOKEN }), nftCollection({})])
  const nft = await loadNftState(sql, ids.at(-1)!)
  fake = fakeDex({ tokens: dexFixture("inku") as Raw[] })
  await saveUpcoming(sql, {
    slug: SLUG,
    name: "Worlds <&>",
    description: null,
    imageFileId: null,
    x: "https://x.com/example",
    website: null,
  })
  h = harness(
    createBot({
      token: "1:test",
      botInfo: BOT_INFO,
      sql,
      prices,
      log: () => {},
      report: vi.fn(),
      linksBase: "https://go.makobot.xyz",
      images: testImages().images,
      nft: () => nft,
      dex: fake.dex,
    }),
  )
})
afterAll(() => sql.end())

const tap = async (payload: string, from = 100, chat: typeof group | typeof channel = group) => {
  h.clear()
  await h.tap(`g:${payload}`, { from, chat })
  // One answer, and nothing else: no message is sent and the card is not edited.
  expect(h.calls.map((c) => c.method)).toEqual(["answerCallbackQuery"])
  const { callback_query_id: _, ...answer } = h.calls[0]!.payload
  return answer
}

/** Everything a tap could write. */
const stored = async () => ({
  tokens: await sql`select u.platform_user_id::int as tg, s.target from bot.subscriptions s
    join bot.users u on u.id = s.user_id order by 1, 2`,
  nfts: await sql`select u.platform_user_id::int as tg, w.chat_id, w.contract from bot.nft_watches w
    left join bot.users u on u.id = w.user_id order by 1, 3`,
  chatTokens: await sql`select * from bot.chat_token_watches`,
  reminders: await sql`select u.platform_user_id::int as tg, r.contract from bot.reminders r
    join bot.users u on u.id = r.user_id order by 1`,
  upcoming:
    await sql`select u.platform_user_id::int as tg, w.chat_id, w.slug from bot.upcoming_watches w
    left join bot.users u on u.id = w.user_id order by 1`,
})

const cases = [
  {
    what: "a token",
    payload: `w_${TOKEN}`,
    added: popup.watch("$GOBLO"),
    again: "You're already watching $GOBLO.",
    rows: (tg: number) => ({ tokens: [{ tg, target: TOKEN }] }),
  },
  {
    what: "a DexScreener token",
    payload: `w_${INKU}`,
    added: dm.watchingDex("$INKU"),
    again: "You're already watching $INKU.",
    rows: (tg: number) => ({ tokens: [{ tg, target: INKU }] }),
  },
  {
    what: "a collection",
    payload: `wn_${NFT}`,
    added: popup.watch("Ink Hornet"),
    again: "You're already watching Ink Hornet.",
    rows: (tg: number) => ({ nfts: [{ tg, chat_id: null, contract: NFT }] }),
  },
  {
    what: "Remind me",
    payload: `rn_${NFT}`,
    added: popup.remind(),
    again: popup.remind(),
    rows: (tg: number) => ({ reminders: [{ tg, contract: NFT }] }),
  },
  {
    what: "an upcoming launch",
    payload: `u_${SLUG}`,
    added: popup.watch("Worlds <&>"),
    again: "You're already watching Worlds <&>.",
    rows: (tg: number) => ({ upcoming: [{ tg, chat_id: null, slug: SLUG }] }),
  },
]
const NONE = { tokens: [], nfts: [], chatTokens: [], reminders: [], upcoming: [] }

describe.each(cases)("a group card's button for $what", ({ payload, added, again, rows }) => {
  it("adds it to the tapper's own list, and a second tap keeps it", async () => {
    await addUser(sql, 100)
    expect(await tap(payload)).toEqual({ text: added })
    expect(await stored()).toEqual({ ...NONE, ...rows(100) })
    expect(await tap(payload)).toEqual({ text: again })
    expect(await stored()).toEqual({ ...NONE, ...rows(100) })
  })

  it("opens the DM for someone new or who blocked MAKO, and creates no user", async () => {
    const url = `https://t.me/makoinkbot?start=${payload}`
    expect(await tap(payload, 200, channel)).toEqual({ url })
    expect(await sql`select 1 from bot.users`).toHaveLength(0)
    await addUser(sql, 100)
    await sql`update bot.users set blocked_at = now()`
    expect(await tap(payload)).toEqual({ url })
    expect(await stored()).toEqual(NONE)
  })
})

it("gives each person who taps one card their own watch", async () => {
  await addUser(sql, 100)
  await addUser(sql, 200)
  await tap(`wn_${NFT}`, 100)
  await tap(`wn_${NFT}`, 200)
  expect((await stored()).nfts).toEqual([
    { tg: 100, chat_id: null, contract: NFT },
    { tg: 200, chat_id: null, contract: NFT },
  ])
})

it("shows the 50 limit, a failed lookup and an unknown token as a DM button does", async () => {
  const id = await addUser(sql, 100)
  expect(await tap(`w_${addr(0xbad)}`)).toEqual({ text: NOT_FOUND, show_alert: true })
  fake.state.down = true
  expect(await tap(`w_${addr(0xbad2)}`)).toEqual({ text: LOOKUP_UNAVAILABLE, show_alert: true })
  expect(await tap("u_no_such_launch")).toEqual({ text: NOT_FOUND, show_alert: true })
  await sql`insert into bot.subscriptions (user_id, kind, target)
    select ${id}, 'watch', 'x' || n from generate_series(1, 50) n`
  await sql`insert into bot.nft_watches (user_id, contract)
    select ${id}, 'x' || n from generate_series(1, 50) n`
  for (const p of [`w_${TOKEN}`, `wn_${NFT}`, `u_${SLUG}`])
    expect(await tap(p)).toEqual({ text: WATCH_LIMIT })
  expect((await stored()).upcoming).toEqual([])
})

it("changes nothing on a malformed payload", async () => {
  await addUser(sql, 100)
  for (const p of ["", "w_", "w_0x12", `x_${TOKEN}`, `wn_${NFT}:1`, "u_Bad Slug"])
    for (const from of [100, 200])
      expect(await tap(p, from)).toEqual({ text: NOT_FOUND, show_alert: true })
  expect(await stored()).toEqual(NONE)
  expect(await sql`select 1 from bot.users`).toHaveLength(1)
})
