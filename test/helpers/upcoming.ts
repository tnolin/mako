import { vi } from "vitest"
import type { Sql } from "../../src/db"
import type { BotDeps } from "../../src/menus/deps"
import { loadNftState } from "../../src/nft/state"
import { createBot } from "../../src/platforms/telegram/bot"
import type { Prices } from "../../src/prices"
import { testImages } from "./images"
import { BOT_INFO, harness } from "./tg"

export const OPERATOR = 7001
export const prices: Prices = { usd: () => 2500, symbol: () => "ETH" }

/** A bot with the operator set, and a harness over it. */
export async function upcomingBot(sql: Sql, over: Partial<BotDeps> = {}) {
  const nft = await loadNftState(sql, "0")
  const report = vi.fn()
  const bot = createBot({
    token: "1:test",
    botInfo: BOT_INFO,
    sql,
    prices,
    log: () => {},
    report,
    linksBase: "https://go.makobot.xyz",
    images: testImages().images,
    nft: () => nft,
    operatorId: OPERATOR,
    ...over,
  })
  return { h: harness(bot), api: bot.api, report, nft }
}
