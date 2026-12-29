import type { ChainReader } from "../chain"
import type { Sql } from "../db"
import type { DexScreener } from "../dexscreener"
import type { Logger } from "../log"
import type { ItemReader } from "../nft/opensea"
import type { NftState } from "../nft/state"
import type { Images } from "../platforms/telegram/images"
import type { ReadSqrtPrice } from "../pool"
import type { Prices } from "../prices"
import type { History } from "../stats/money"
import type { CheckToken } from "../token-check"

export type BotDeps = {
  sql: Sql
  prices: Prices
  log: Logger
  report: (err: unknown) => void
  /** Sends token cards as padded photos or text. */
  images: Images
  /** Bonded token cards read the live pool price through this. Absent: cards use the bonded-at row. */
  readSqrtPrice?: ReadSqrtPrice
  /** Tokens outside the supported launchpads are looked up here. Absent: they are not found. */
  dex?: DexScreener
  /** Marks dangerous tokens in pick lists and on token cards. Absent: nothing is marked. */
  checkToken?: CheckToken
  /** Public base URL of the Trade redirect. */
  linksBase: string
  /** The poller's NFT collection state; undefined until it is loaded. Absent: no NFT screens. */
  nft?: () => NftState | undefined
  /** Live OpenSea reads for the NFT card and Trending. Absent (no key): those say details are unavailable. */
  items?: ItemReader
  /** Reads addresses over RPC for /live. Absent: /live says it cannot read the chain. */
  chain?: ChainReader
  /** Telegram user id of the operator, who adds and confirms upcoming launches. Absent: those commands are off. */
  operatorId?: number
  /** ETH/USD history for /stats. Absent: read from Kraken. Tests set it. */
  ethHistory?: History
  /** Unix seconds; tests set it. */
  now?: () => number
  /** Wait between checks for the bot's channel admin rights (tests use 1). */
  channelRetryMs?: number
}
