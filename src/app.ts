import { rpcChainReader } from "./chain"
import type { Sql } from "./db"
import { createDexScreener } from "./dexscreener"
import { log } from "./log"
import type { BotDeps } from "./menus/deps"
import { createItemReader } from "./nft/opensea"
import type { NftState } from "./nft/state"
import { createImages, type Images, sqlImageCache } from "./platforms/telegram/images"
import { rpcSqrtPrice } from "./pool"
import { createPrices } from "./prices"
import { DEFAULT_RPC, type HoldsReq, readDevHolds, rpcBalanceOf } from "./rpc"

/** The part of the error reporter the bot's wiring uses. */
type Reporter = {
  capture(err: unknown, extra?: Record<string, unknown>): void
  message(m: string): void
}

/**
 * The bot's dependencies, built from the environment. `main.ts` and `scripts/smoke.ts` both call it, so a local
 * smoke run uses the wiring of the running bot. `images` replaces the default database-backed image cache.
 */
export function buildDeps(
  env: Record<string, string | undefined>,
  sql: Sql,
  o: {
    linksBase: string
    reporter: Reporter
    nft: () => NftState | undefined
    images?: Images
  },
) {
  const prices = createPrices({ log, report: (m) => o.reporter.message(m) })
  const images = o.images ?? createImages({ fetch, cache: sqlImageCache(sql), log })
  // Without a key the NFT card and Trending say details are unavailable.
  const items = env.OPENSEA_API_KEY
    ? createItemReader({ key: env.OPENSEA_API_KEY, sql, log })
    : undefined
  const deps: BotDeps = {
    sql,
    prices,
    log,
    report: (err) => o.reporter.capture(err),
    linksBase: o.linksBase,
    images,
    readSqrtPrice: rpcSqrtPrice(env.INK_RPC_URL || DEFAULT_RPC),
    nft: o.nft,
    dex: createDexScreener(),
    chain: rpcChainReader(env.INK_RPC_URL || DEFAULT_RPC),
    ...(/^\d+$/.test(env.OPERATOR_TELEGRAM_ID ?? "")
      ? { operatorId: Number(env.OPERATOR_TELEGRAM_ID) }
      : {}),
    ...(items ? { items } : {}),
  }
  // DEV SELL and bonded PUMPING cards show the creator's balance, read over RPC.
  const balanceOf = rpcBalanceOf(env.INK_RPC_URL || DEFAULT_RPC)
  const readHolds = (r: HoldsReq) => readDevHolds(balanceOf, r)
  return { deps, prices, readHolds }
}
