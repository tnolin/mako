import https from "node:https"
import { InputFile } from "grammy"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { run, UsageError } from "../scripts/smoke"
import { buildDeps } from "../src/app"
import type { Sql } from "../src/db"
import { pollOnce } from "../src/delivery/poller"
import { createViewer } from "../src/delivery/viewer"
import { maxEventId } from "../src/history"
import { TokenLaunchpads } from "../src/launchpads"
import { loadNftState } from "../src/nft/state"
import { createBot } from "../src/platforms/telegram/bot"
import { createSend } from "../src/platforms/telegram/send"
import { UNISWAP_V4_POOL_MANAGER } from "../src/pool"
import type { Prices } from "../src/prices"
import { isVerified } from "../src/verified"
import { addUser } from "./helpers/bot"
import {
  WIRED,
  WIRED_BUY,
  WIRED_NFT_LAUNCH,
  WIRED_SQRT_PRICE,
  WIRED_TOKEN,
} from "./helpers/chimera"
import { insertEvents, resetDb, setCursorBlock, testDatabaseUrl } from "./helpers/db"
import { addr, ETH, hash, launch, nftCollection, T0, trade } from "./helpers/events"
import { imageResponse, publicLookup, testImages } from "./helpers/images"
import { BOT_INFO, harness } from "./helpers/tg"

const LINKS = "https://go.example.test"
const prices: Prices = { usd: () => 1525, symbol: () => "ETH" }
const readSqrtPrice = vi.fn(async () => WIRED_SQRT_PRICE)
const over = { prices, readSqrtPrice }
let sql: Sql
let env: Record<string, string>
const imageFetch = vi.fn(async (_url: unknown, _init?: unknown) => imageResponse())

beforeEach(async () => {
  await sql?.end()
  const url = testDatabaseUrl()
  sql = await resetDb(url)
  env = { DATABASE_URL: url, LINKS_BASE_URL: LINKS }
  imageFetch.mockClear()
  await insertEvents(sql, [WIRED_NFT_LAUNCH, WIRED], { subs: ["", "token"] })
  await insertEvents(sql, [
    nftCollection({
      launchpad: "chimera",
      launchToken: WIRED_TOKEN,
      imageUrl: "https://i.example.test/w.png",
    }),
  ])
  await setCursorBlock(sql, 63334570)
})
afterAll(() => sql.end())

const opts = () => ({
  env,
  over,
  fetch: imageFetch as unknown as typeof fetch,
  lookup: publicLookup,
})
/** JSON text of a payload with uploads and cached file ids both named "upload", and the delivery id of Trade links removed. */
const plain = (v: unknown): unknown =>
  v instanceof InputFile
    ? "upload"
    : Array.isArray(v)
      ? v.map(plain)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
        : v
const flat = (v: unknown) =>
  JSON.stringify(plain(v))
    .replace(/\?d=[^"]+/g, "?d=ID")
    .replace('"UPLOADED"', '"upload"')

describe("smoke run", () => {
  it("makes the same Bot API calls as the bot built by buildDeps", async () => {
    const res = await run(["/start", `/t ${WIRED_TOKEN}`], opts())
    // /start stores the user, so the second run starts from the same empty state.
    await sql`truncate bot.users cascade`
    const t = testImages(imageFetch as unknown as typeof fetch)
    const state = await loadNftState(sql, await maxEventId(sql))
    const { deps } = buildDeps(env, sql, {
      linksBase: LINKS,
      reporter: { capture() {}, message() {} },
      nft: () => state,
      images: t.images,
    })
    const h = harness(
      createBot({ ...deps, ...over, token: "1:smoke", botInfo: BOT_INFO, log: () => {} }),
    )
    await h.text("/start", { from: 1 })
    await h.text(`/t ${WIRED_TOKEN}`, { from: 1 })

    expect(res.errors).toBe(0)
    expect(res.calls).toEqual(h.calls)
    expect(readSqrtPrice).toHaveBeenCalledWith(UNISWAP_V4_POOL_MANAGER, expect.any(String))
    // The card carries the paired collection's image, which needs the NFT state and the image sender.
    expect(res.out.some((o) => o.method === "sendPhoto" && /WIRED/.test(String(o.caption)))).toBe(
      true,
    )
  })

  it("prints each button with the launchpad page its Trade link resolves to", async () => {
    const { out } = await run([`/t ${WIRED_TOKEN}`], opts())
    const trade = out
      .flatMap((o) => o.buttons ?? [])
      .flat()
      .find((b) => b.url?.startsWith(`${LINKS}/t/`))
    expect(trade?.trade_target).toMatch(/^https:\/\//)
    expect(trade?.trade_target).not.toContain(LINKS)
  })

  it("resolves a NEW TOKEN card's Trade link to the launchpad and a lookup card's to HyperBloom", async () => {
    const token = addr(0xe1)
    const [id] = await insertEvents(sql, [
      launch({ token, launchpad: "hookit", txHash: hash(0x1e), blockTimestamp: T0 }),
    ])
    const targets = async (args: string[]) =>
      (await run(args, opts())).out
        .flatMap((o) => o.buttons ?? [])
        .flat()
        .flatMap((b) => b.trade_target ?? [])
    expect(await targets(["--event", id!])).toEqual([`https://www.hookit.fun/token/${token}`])
    expect(await targets([`/t ${token}`])).toEqual([`https://www.hyb.ag/token/${token}`])
  })

  it("renders a stored event as the sender renders its delivery", async () => {
    await addUser(sql, 1501)
    const launchpads = new TokenLaunchpads()
    const poll = (now: number) =>
      pollOnce({
        sql,
        prices,
        log: () => {},
        report: () => {},
        readHolds: async () => null as never,
        launchpads,
        now: () => now,
      })
    await poll(WIRED.blockTimestamp + 60)
    const [buy] = await insertEvents(sql, [WIRED_BUY])
    await poll(WIRED_BUY.blockTimestamp + 60)
    const [row] =
      await sql`select id::text, chat_id::text, chat_type, thread_id, alert, token, card, attempts
      from bot.deliveries where alert = 'big'`
    expect(row).toBeDefined()

    const t = testImages(imageFetch as unknown as typeof fetch)
    const { deps } = buildDeps(env, sql, {
      linksBase: LINKS,
      reporter: { capture() {}, message() {} },
      nft: () => undefined,
      images: t.images,
    })
    const bot = createBot({ ...deps, token: "1:smoke", botInfo: BOT_INFO })
    const h = harness(bot)
    await createSend(bot.api, {
      linksBase: LINKS,
      botUsername: BOT_INFO.username,
      images: t.images,
      viewer: createViewer(sql),
      verified: (kind, address) => isVerified(sql, kind, address),
    })(row as never)
    const sent = h.calls[0]!

    const { calls } = await run(["--event", buy!], opts())
    const got = calls.find((c) => String(c.payload.caption).includes("BIG BUY"))!
    expect(got.method).toBe(sent.method)
    expect(flat({ ...got.payload, chat_id: 0 })).toBe(flat({ ...sent.payload, chat_id: 0 }))
  })

  it("sends no request to the Telegram API", async () => {
    // grammY sends requests through node-fetch, which uses node:https, not the global fetch.
    const request = vi.spyOn(https, "request").mockImplementation(() => {
      throw new Error("network used")
    })
    try {
      await run(["/start", `/t ${WIRED_TOKEN}`, "--event", "1"], opts())
      expect(request).not.toHaveBeenCalled()
    } finally {
      request.mockRestore()
    }
  })

  it("answers taps and group commands", async () => {
    const { out } = await run(["--chat", "group", "/setup", "--tap", `w:${WIRED_TOKEN}`], opts())
    expect(out.length).toBeGreaterThan(0)
    expect(out.some((o) => o.chat_id === -1001)).toBe(true)
  })

  it.each([
    [["--bogus"]],
    [["--chat", "nowhere"]],
    [["--event", "abc"]],
    [["--event", "99999999"]],
    [["--tap"]],
  ])("rejects the arguments %j", async (args) => {
    await expect(run(args, opts())).rejects.toThrow(UsageError)
  })

  it("adds the creator's holdings to a replayed DEV SELL card", async () => {
    const creator = addr(0xc1)
    const token = addr(0xd1)
    const [, sell] = await insertEvents(sql, [
      launch({ token, creator, txHash: hash(0x1a), blockTimestamp: T0 }),
      trade({
        token,
        trader: creator,
        side: "sell",
        tokenAmount: String(5n * 10n ** 25n),
        quoteAmount: String(2n * ETH),
        soldBps: 6100,
        blockTimestamp: T0 + 900,
      }),
    ])
    const readHolds = vi.fn(async () => ({ pct: 6.8, now: true }))
    const { out } = await run(["--event", sell!], { ...opts(), readHolds })
    expect(readHolds).toHaveBeenCalledWith(expect.objectContaining({ token, holder: creator }))
    const card = out.find((o) => String(o.text ?? o.caption).includes("DEV SELL"))!
    expect(String(card.text ?? card.caption)).toContain("dev holds 6.8% (now)")
  })

  it("leaves the image cache table untouched", async () => {
    await run([`/t ${WIRED_TOKEN}`], opts())
    expect(await sql`select 1 from bot.token_images`).toHaveLength(0)
  })

  it("refuses a database that is not local", async () => {
    await expect(
      run(["/start"], {
        ...opts(),
        env: { ...env, DATABASE_URL: "postgres://db.example.com/mako" },
      }),
    ).rejects.toThrow(UsageError)
  })
})
