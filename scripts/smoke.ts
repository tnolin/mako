// Runs bot commands, button taps and stored events through the bot's own handlers and prints every Bot API call
// as one JSON object per line. Nothing is sent to Telegram, so no account or bot token is needed. Local databases only.
//   pnpm smoke "/start" "/t 0xabc…"             a private chat, as user 1
//   pnpm smoke --chat group "/setup"            a supergroup, with user 1 as admin
//   pnpm smoke --tap "t:r:0xabc…"               a button tap (its callback data)
//   pnpm smoke --event 123456                   the cards the rules make for stored event 123456
import { pathToFileURL } from "node:url"
import { buildDeps } from "../src/app"
import { connect, isLocal, type Sql } from "../src/db"
import { createViewer } from "../src/delivery/viewer"
import { eventsAfter, maxEventId, tokenLaunchpads } from "../src/history"
import { knownHandles } from "../src/known-wallets"
import { NEW_TOKEN_MARK, TokenLaunchpads, tradeTarget } from "../src/launchpads"
import { type Logger, log } from "../src/log"
import type { BotDeps } from "../src/menus/deps"
import { loadNftState } from "../src/nft/state"
import { createBot } from "../src/platforms/telegram/bot"
import { createImages, type ImageCache, type Lookup } from "../src/platforms/telegram/images"
import { createSend, type PendingRow } from "../src/platforms/telegram/send"
import type { DevHolds, HoldsReq } from "../src/rpc"
import { rulesFor, withDevHolds } from "../src/rules/index"
import { basicPreset, wantsImage } from "../src/settings"
import { isVerified, sameName } from "../src/verified"
import { BOT_INFO, type Call, harness } from "../test/helpers/tg"

const USAGE = `usage: smoke.ts [--chat private|group] <"/command args" | --tap <callback data> | --event <id>>...`
const USER = 1
const CHATS = {
  private: { id: USER, type: "private" as const },
  group: { id: -1001, type: "supergroup" as const, title: "Smoke group" },
}

export type Printed = {
  method: string
  chat_id?: unknown
  text?: string
  caption?: string
  parse_mode?: string
  /** `upload` for an image sent as a file, `file_id` for a cached one. */
  photo?: "upload" | "file_id"
  buttons?: { text: string; url?: string; callback_data?: string; trade_target?: string }[][]
}

export class UsageError extends Error {}

/** Images are fetched and padded as in the bot, but the cache lives in memory so no fake file_id reaches the database. */
function memoryCache(): ImageCache {
  const rows = new Map<string, string>()
  return {
    get: async (t) => rows.get(t) ?? null,
    put: async (t, f) => void (rows.has(t) || rows.set(t, f)),
    forget: async (t) => void rows.delete(t),
  }
}

export async function run(
  args: string[],
  o: {
    env: Record<string, string | undefined>
    /** Replaces parts of the built dependencies (tests use it to avoid the network). */
    over?: Partial<BotDeps>
    fetch?: typeof fetch
    lookup?: Lookup
    /** Replaces the creator balance read (tests use it to avoid the network). */
    readHolds?: (r: HoldsReq) => Promise<DevHolds>
  },
): Promise<{ calls: Call[]; out: Printed[]; errors: number }> {
  const url = o.env.DATABASE_URL
  if (!url || !isLocal(url))
    throw new UsageError("refusing to run: DATABASE_URL must point at localhost")
  const linksBase = (o.env.LINKS_BASE_URL || "http://localhost:8080").replace(/\/$/, "")
  const sql = connect(url)
  try {
    return await execute(args, { ...o, sql, linksBase })
  } finally {
    await sql.end()
  }
}

async function execute(
  args: string[],
  o: Parameters<typeof run>[1] & { sql: Sql; linksBase: string },
) {
  const { sql, linksBase } = o
  let errors = 0
  const counted: Logger = (level, msg, fields) => {
    if (level === "error") errors++
    log(level, msg, fields)
  }
  const nft = await loadNftState(sql, await maxEventId(sql))
  const { deps, prices, readHolds } = buildDeps(o.env, sql, {
    linksBase,
    reporter: { capture() {}, message() {} },
    nft: () => nft,
    images: createImages({
      fetch: o.fetch ?? fetch,
      ...(o.lookup ? { lookup: o.lookup } : {}),
      cache: memoryCache(),
      log: counted,
    }),
  })
  const all: BotDeps = { ...deps, log: counted, ...o.over }
  if (!o.over?.prices) await prices.refresh()
  const bot = createBot({ ...all, token: "1:smoke", botInfo: BOT_INFO })
  const h = harness(bot)

  let chat: (typeof CHATS)[keyof typeof CHATS] = CHATS.private
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--chat") {
      const c = CHATS[args[++i] as keyof typeof CHATS]
      if (!c) throw new UsageError(USAGE)
      chat = c
    } else if (a === "--tap") {
      const data = args[++i]
      if (!data) throw new UsageError(USAGE)
      await h.tap(data, { from: USER, chat })
    } else if (a === "--event") {
      const id = args[++i]
      if (!id || !/^\d+$/.test(id)) throw new UsageError(USAGE)
      await replay(id, all, bot, o.readHolds ?? readHolds)
    } else if (a.startsWith("--")) {
      throw new UsageError(USAGE)
    } else {
      await h.text(a, { from: USER, chat })
    }
  }

  const launchpads = new TokenLaunchpads(await tokenLaunchpads(sql))
  const target = tradeTarget(launchpads)
  return { calls: h.calls, out: h.calls.map((c) => print(c, linksBase, target)), errors }
}

/** Sends the cards the rules make for one stored event, as a private chat would receive them. */
async function replay(
  id: string,
  d: BotDeps,
  bot: ReturnType<typeof createBot>,
  readHolds: (r: HoldsReq) => Promise<DevHolds>,
) {
  const [ev] = await eventsAfter(d.sql, String(BigInt(id) - 1n), 1, id)
  if (!ev || ev.id !== id) throw new UsageError(`no confirmed event ${id}`)
  // The state holds the history before the event, as the poller's does when it reaches it.
  const state = await loadNftState(d.sql, String(BigInt(id) - 1n))
  const prev = ev.p.type.startsWith("nft.") ? state.apply(ev as never) : null
  // The clock is the event's block time, so rules that look at recent events see it as just happened.
  const cands = await rulesFor(
    ev,
    { sql: d.sql, prices: d.prices, log: d.log, nft: state, now: () => ev.p.blockTimestamp },
    prev,
  )
  const send = createSend(bot.api, {
    linksBase: d.linksBase,
    botUsername: BOT_INFO.username,
    images: d.images,
    viewer: createViewer(d.sql),
    verified: (kind, address) => isVerified(d.sql, kind, address),
    sameName: (subject) => sameName(d.sql, subject),
    handles: (addresses) => knownHandles(d.sql, addresses),
  })
  const s = basicPreset("private")
  for (const c of cands) {
    // Only feeds the re-arm state of PUMPING; the poller never sends it.
    if (c.pump?.observeOnly) continue
    let card = c.card
    if (c.holds && !("contract" in card)) {
      // The poller reads the creator's balance and adds the row before writing the delivery.
      const holds = await readHolds(c.holds).catch(() => null)
      card = withDevHolds(
        card,
        holds,
        c.alert === "devsell" ? { after: "dev" } : { before: ["bonded", "age"] },
      )
    }
    const row: PendingRow = {
      id: "0",
      chat_id: String(USER),
      chat_type: "private",
      thread_id: null,
      alert: c.alert,
      token: c.target,
      card:
        "contract" in card
          ? { type: "nftalert", card, image: wantsImage(s, c.alert) }
          : { type: "card", card, image: wantsImage(s, c.alert) },
      attempts: 0,
    }
    const res = await send(row)
    if (!res.ok) d.log("error", "send failed", { description: res.description })
  }
}

function print(c: Call, linksBase: string, target: ReturnType<typeof tradeTarget>): Printed {
  const p = c.payload
  const rows = p.reply_markup?.inline_keyboard as
    | { text: string; url?: string; callback_data?: string }[][]
    | undefined
  const prefix = `${linksBase}/t/`
  return {
    method: c.method,
    chat_id: p.chat_id,
    ...(p.text !== undefined ? { text: p.text } : {}),
    ...(p.caption !== undefined ? { caption: p.caption } : {}),
    ...(p.parse_mode ? { parse_mode: p.parse_mode } : {}),
    ...(p.photo !== undefined ? { photo: typeof p.photo === "string" ? "file_id" : "upload" } : {}),
    ...(rows
      ? {
          buttons: rows.map((r) =>
            r.map((b) => ({
              ...b,
              ...(b.url?.startsWith(prefix)
                ? {
                    trade_target: target(
                      b.url.slice(prefix.length).split("?")[0]!,
                      new URL(b.url).searchParams.has(NEW_TOKEN_MARK),
                    ),
                  }
                : {}),
            })),
          ),
        }
      : {}),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const res = await run(process.argv.slice(2), { env: process.env })
    for (const line of res.out) console.log(JSON.stringify(line))
    process.exit(res.errors > 0 ? 1 : 0)
  } catch (err) {
    console.error(err instanceof UsageError ? err.message : err)
    process.exit(err instanceof UsageError ? 2 : 1)
  }
}
