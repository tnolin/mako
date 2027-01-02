import { buttonTargets } from "./announcements"
import { buildDeps } from "./app"
import { connect, migrate } from "./db"
import { startDexChecks } from "./delivery/dex-checks"
import { drain } from "./delivery/drain"
import { createNotify } from "./delivery/notices"
import { initCursor, nftCutoff, startPoller } from "./delivery/poller"
import { startRetention } from "./delivery/retention"
import { startSender } from "./delivery/sender"
import { createViewer, opensLaunchpad } from "./delivery/viewer"
import { createHealth } from "./health"
import { createHeartbeat } from "./heartbeat"
import { cursorBlock, tokenLaunchpads } from "./history"
import { knownHandles } from "./known-wallets"
import { referralLink, TokenLaunchpads, tradeTarget } from "./launchpads"
import {
  createLinkServer,
  logAnnounceClick,
  logNftClick,
  logTradeClick,
  logUpcomingClick,
} from "./links"
import { log } from "./log"
import { ABOUT, GROUP_COMMANDS, PRIVATE_COMMANDS, SHORT_ABOUT } from "./menus/main"
import { startReminders } from "./nft/reminders"
import { isReal, type NftState } from "./nft/state"
import { createBot } from "./platforms/telegram/bot"
import { createSend } from "./platforms/telegram/send"
import { setButtonColours } from "./platforms/telegram/ui"
import { DEFAULT_RPC, rpcBlockNumber } from "./rpc"
import { initSentry } from "./sentry"
import { createTokenCheck } from "./token-check"
import { fillVerifiedNames, isVerified, sameName } from "./verified"

const env = process.env
const need = (k: string): string => {
  const v = env[k]
  if (!v) {
    console.error(`${k} is not set`)
    process.exit(2)
  }
  return v
}
const databaseUrl = need("DATABASE_URL")
const token = need("TELEGRAM_BOT_TOKEN")
const linksBase = need("LINKS_BASE_URL").replace(/\/$/, "")
const i = process.argv.indexOf("--from-id")
const fromId = i >= 0 ? process.argv[i + 1] : undefined
if (i >= 0 && !/^\d+$/.test(fromId ?? "")) {
  console.error("usage: main.ts [--from-id <numeric event id>]")
  process.exit(2)
}

setButtonColours(env.BUTTON_COLOURS !== "0")
const reporter = initSentry(env)
const report = (err: unknown, extra?: Record<string, unknown>) => reporter.capture(err, extra)
process.on("unhandledRejection", (err) => {
  log("error", "unhandled rejection", { error: String(err) })
  report(err)
})

const sql = connect(databaseUrl)
await migrate(sql)
await initCursor(sql, fromId)
const nftSince = env.NFT_ALERTS_SINCE
if (nftSince && !/^\d+$/.test(nftSince)) {
  console.error("NFT_ALERTS_SINCE must be unix seconds")
  process.exit(2)
}
const nftAlertsSince = nftSince ? Number(nftSince) : undefined
// Stores the first start time now, so the cutoff is not set by the first NFT event that arrives.
await nftCutoff(sql, nftAlertsSince)

// One NFT collection state, kept by the poller and read by the bot and the reminder scheduler.
const nftState: { current?: NftState } = {}
const { deps, prices, readHolds } = buildDeps(env, sql, {
  linksBase,
  reporter,
  nft: () => nftState.current,
})
const stopPrices = prices.start()
const { images } = deps
const checkToken = env.HYPERBLOOM_API_KEY
  ? createTokenCheck({
      key: env.HYPERBLOOM_API_KEY,
      log,
      report: (m) => reporter.message(m),
    })
  : undefined
if (!checkToken) log("info", "token check off: HYPERBLOOM_API_KEY is not set")
const bot = createBot({ ...deps, token, checkToken })
await bot.init()
const botUsername = bot.botInfo.username

await Promise.all([
  bot.api.setMyCommands(PRIVATE_COMMANDS, { scope: { type: "all_private_chats" } }),
  bot.api.setMyCommands(GROUP_COMMANDS, { scope: { type: "all_group_chats" } }),
  bot.api.setMyDescription(ABOUT),
  bot.api.setMyShortDescription(SHORT_ABOUT),
]).catch((err) => log("warn", "could not set commands or description", { error: String(err) }))

const launchpads = new TokenLaunchpads(await tokenLaunchpads(sql))
const stopPoller = startPoller({
  sql,
  prices,
  log,
  report,
  readHolds,
  nftAlertsSince,
  nftState,
  launchpads,
})
const stopReminders = startReminders({ sql, nft: () => nftState.current, prices, log })
const notify = createNotify({ sql, api: bot.api, botUsername, log })
const stopSender = startSender({
  checkToken,
  sql,
  send: createSend(bot.api, {
    linksBase,
    botUsername,
    images,
    viewer: createViewer(sql),
    opensLaunchpad: (chatId) => opensLaunchpad(sql, chatId),
    verified: (kind, address) => isVerified(sql, kind, address),
    sameName: (subject) => sameName(sql, subject),
    handles: (addresses) => knownHandles(sql, addresses),
  }),
  notify,
  log,
  report,
})

// Not awaited: a slow DexScreener must not delay the start.
void fillVerifiedNames(sql, deps.dex, log)

const stopDexChecks = deps.dex
  ? startDexChecks({ sql, dex: deps.dex, log, report: (m) => reporter.message(m) })
  : () => {}

// The short links read this set, never the database. A new launch is known within a minute.
let upcomingSlugs = new Set<string>()
const loadUpcoming = async () => {
  upcomingSlugs = new Set(
    (await sql<{ slug: string }[]>`select slug from bot.upcoming`).map((r) => r.slug),
  )
}
await loadUpcoming().catch((err) =>
  log("warn", "upcoming slugs not loaded", { error: String(err) }),
)
const upcomingTimer = setInterval(
  () =>
    void loadUpcoming().catch((err) =>
      log("warn", "upcoming slugs not loaded", { error: String(err) }),
    ),
  60_000,
)

const server = createLinkServer({
  upcoming: {
    has: (slug) => upcomingSlugs.has(slug),
    target: (slug) => `https://t.me/${botUsername}?start=u_${slug}`,
    onClick: (slug) => logUpcomingClick(sql, slug),
  },
  announce: { target: buttonTargets(sql), onClick: (id, n) => logAnnounceClick(sql, id, n) },
  target: tradeTarget(launchpads),
  join: () => referralLink("inkypump"),
  onClick: (ca, d) => logTradeClick(sql, ca, d),
  onNftClick: (target, d) => logNftClick(sql, target, d),
  log,
})
server.listen(Number(env.LINKS_PORT || 8080), "127.0.0.1")

const heartbeat = createHeartbeat({
  readBlock: () => cursorBlock(sql),
  checkIn: (s) => reporter.checkIn(s),
})
const heartbeatTimer = setInterval(() => void heartbeat.tick(), 60_000)
void heartbeat.tick()
const health = createHealth({
  sql,
  chainHead: rpcBlockNumber(env.INK_RPC_URL || DEFAULT_RPC),
  verdictOf: (c) => {
    const s = nftState.current?.get(c)
    return isReal(s) ? "real" : s?.col?.verdict
  },
  report: (e) => reporter.event(e),
  log,
})
const healthTick = () =>
  void health.tick().catch((err) => log("warn", "health check failed", { error: String(err) }))
const healthTimer = setInterval(healthTick, 5 * 60_000)
healthTick()
const stopRetention = startRetention(sql, log, report)

let stopping = false
// shortcut: grammY handles updates one at a time, so a slow handler (linkChannel can wait up to 5 s for
// rights) delays the updates behind it. Upgrade path: run updates concurrently with @grammyjs/runner.
// If long polling stops (for example 409: another instance polls this token), exit so systemd restarts
// the process. The poller and sender must not run while the bot receives no updates.
bot
  .start({
    allowed_updates: ["message", "callback_query", "my_chat_member"],
    onStart: () => log("info", "mako started", { bot: botUsername, linksBase }),
  })
  .then(() => {
    if (!stopping) throw new Error("Telegram long polling stopped")
  })
  .catch(async (err) => {
    if (stopping) return
    stopping = true
    log("error", "Telegram long polling stopped, exiting for a restart", { error: String(err) })
    reporter.capture(err)
    await reporter.flush(2000)
    process.exit(1)
  })

const shutdown = async () => {
  if (stopping) return
  stopping = true
  log("info", "shutting down")
  const loops = [stopPoller(), stopSender()]
  stopDexChecks()
  stopReminders()
  stopPrices()
  stopRetention()
  clearInterval(heartbeatTimer)
  clearInterval(healthTimer)
  clearInterval(upcomingTimer)
  await bot.stop().catch(() => {})
  server.closeAllConnections()
  server.close()
  // A send that is not recorded before the database closes is sent again after the restart. The limit leaves
  // time for the rest of the shutdown within the service's 20 s stop timeout.
  await drain(loops, 10_000)
  await sql.end({ timeout: 5 })
  await reporter.flush(2000)
  process.exit(0)
}
process.on("SIGINT", () => void shutdown())
process.on("SIGTERM", () => void shutdown())
