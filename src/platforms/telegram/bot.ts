import { Bot } from "grammy"
import type { UserFromGetMe } from "grammy/types"
import { createFailureLimiter } from "../../delivery/limit"
import { registerAlerts } from "../../menus/alerts"
import { registerAnnounce } from "../../menus/announce"
import { registerChats } from "../../menus/chats"
import type { BotDeps } from "../../menus/deps"
import { registerKol } from "../../menus/kol"
import { registerLists } from "../../menus/lists"
import { registerLive } from "../../menus/live"
import { registerMain } from "../../menus/main"
import { registerNft } from "../../menus/nft"
import { registerStart } from "../../menus/start"
import { registerStats } from "../../menus/stats"
import { registerToken } from "../../menus/token"
import { registerUpcoming } from "../../menus/upcoming"
import { registerVerify } from "../../menus/verify"
import { registerWatches } from "../../menus/watches"
import { registerWatchlist } from "../../menus/watchlist"
import { syncVerified } from "../../verified"

export const KNOWN_COMMANDS = [
  "start",
  "menu",
  "t",
  "nft",
  "stats",
  "watch",
  "alerts",
  "setup",
  "route",
  "help",
  "deletedata",
]

/** The grammY bot with every screen. Long polling; the caller starts it. */
export function createBot(deps: BotDeps & { token: string; botInfo?: UserFromGetMe }): Bot {
  // grammY's default API timeout is 500 s; 60 s keeps one hung call from stalling the sender, and is above long polling's 30 s.
  const bot = new Bot(deps.token, {
    client: { timeoutSeconds: 60 },
    ...(deps.botInfo ? { botInfo: deps.botInfo } : {}),
  })
  bot.use(async (ctx, next) => {
    // /verify and /unverify apply to the next update, without a restart.
    await syncVerified(deps.sql, deps.nft?.())
    const cmd = ctx.msg?.text?.match(/^\/([a-z]+)/i)?.[1]?.toLowerCase()
    if (cmd && KNOWN_COMMANDS.includes(cmd)) {
      await deps.sql`
        insert into bot.commands_daily (day, command, count) values (current_date, ${cmd}, 1)
        on conflict (day, command) do update set count = bot.commands_daily.count + 1`.catch(
        // Best effort: a failed counter must not block the command.
        (e) => deps.log("warn", "command counter failed", { error: String(e) }),
      )
    }
    await next()
  })
  registerUpcoming(bot, deps)
  registerLive(bot, deps)
  registerVerify(bot, deps)
  registerKol(bot, deps)
  registerAnnounce(bot, deps)
  registerStart(bot, deps)
  registerMain(bot, deps)
  registerLists(bot, deps)
  registerNft(bot, deps)
  registerStats(bot, deps)
  registerWatchlist(bot, deps)
  registerWatches(bot, deps)
  registerAlerts(bot, deps)
  registerChats(bot, deps)
  // Last: it catches plain text (pasted addresses and ForceReply answers).
  registerToken(bot, deps)
  // A bad deploy or a Telegram outage fails every update: log each one, send Sentry the first and then one per window.
  const limiter = createFailureLimiter({
    report: deps.report,
    log: (level, msg, fields) => {
      if (msg !== "handler failed") deps.log(level, msg, fields)
    },
  })
  bot.catch((e) => {
    deps.log("error", "bot handler failed", { error: String(e.error) })
    limiter.fail("handler", e.error)
  })
  return bot
}
