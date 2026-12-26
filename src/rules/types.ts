import type { BondEvent, LaunchEvent, SwapEvent, TradeEvent } from "@ink-indexer/events"
import type { Card } from "../cards/card"
import type { Sql } from "../db"
import type { Row } from "../history"
import type { Logger } from "../log"
import type { NftAlertCard } from "../nft/card"
import type { NftMark } from "../nft/policy"
import type { NftState } from "../nft/state"
import type { Prices } from "../prices"
import type { HoldsReq } from "../rpc"
import type { AlertKind, Mark } from "../settings"

export type Candidate = {
  alert: AlertKind
  eventId: string
  /** A token address, or a collection contract. */
  target: string
  /** Unique per chat in bot.deliveries. */
  dedupeKey: string
  priority: number
  /** Event blockTimestamp, unix seconds. Late drop is measured from it. */
  eventTs: number
  card: Card | NftAlertCard
  /** BONDING: the crossed mark. */
  mark?: Mark
  /** BIG: trade size over the bond target or the pool's quote side, in basis points. */
  sizeBps?: number
  /** BIG: the quote side's USD value, null without a price. */
  quoteUsd?: number | null
  /** BIG: a pool trade, which a percentage threshold takes only from BIG_MIN_USD up. */
  pool?: true
  /** DEV SELL: the balance read the poller resolves outside any transaction. */
  holds?: HoldsReq
  /** BONDED: marks that chat's pending BONDING rows for the token superseded. */
  supersedesBonding?: boolean
  /** The token's launch uses a custom hook, so no feed carries it; watchers still do. */
  customHook?: boolean
  /** The token has no X, Telegram or website link, so a chat's Links only filter may skip it. */
  unlinked?: true
  /**
   * Set on an unlinked alert whose links can still arrive (epoch seconds): a filtered chat holds it until then
   * instead of skipping it.
   */
  linkDeadline?: number
  /** The token's links follow its launch, so its NEW TOKEN may have waited for them. */
  linksLater?: true
  /** PUMPING only reaches watchers: the token is below the feed minimums. */
  feedBlocked?: true
  /** PUMPING of a token with no launch event: at most once an hour per token in each chat, beside the re-arm. */
  hourlyPump?: true
  /** NFT: the collection passes the quality checks, so the All collections feed may carry it. */
  feedEligible?: boolean
  /**
   * Delivered beside the chat's one best alert for the event instead of competing with it: BIG BUY/SELL, which a
   * chat can route to its own topic, and the alerts a collection turning `real` owes at once (a held NFTX open and
   * a mint catch-up).
   */
  separate?: true
  /** MINT UPDATED: sent under the REMINDERS switch, to watchers only. */
  mintUpdate?: boolean
  /** MINIMUM BID RAISED: sent under MINTED to watchers, whatever mint percentages they chose. */
  bidRaise?: true
  markBps?: NftMark
  /** UNDER FLOOR: the discount to the floor, in basis points. */
  discountBps?: number
  /** RARE LISTING: the item's rank as a share of the collection, in basis points (rounded up). */
  rankBps?: number
  /** SWEEP: how many items the buyer took in the window. */
  sweepItems?: number
  /** SOLD and BIG SALE: the sale price in wei. */
  salePriceWei?: bigint
  /** FLOOR UP / DOWN. */
  floorDir?: "up" | "down"
  /** FLOOR UP / DOWN: the absolute move in basis points. */
  floorBps?: number
  /**
   * PUMPING after bonding: the market cap gain over the 10-minute low. Every pool swap carries one, so the re-arm
   * state sees each gain; an `observeOnly` candidate is below every threshold and is never sent.
   */
  pump?: { token: string; gainBps: number; observeOnly?: true }
  /** PUMPING after bonding: the market cap in USD, or null without a current price. */
  mcapUsd?: number | null
  /** MCAP TARGET: the one user (bot.users.id) or chat (Telegram chat id) whose target fired. */
  recipient?: { user: string } | { chat: string }
  /**
   * MCAP TARGET: the target that fired and the market cap when it was set, in USD, and when it was set (exact epoch
   * seconds as a decimal string).
   */
  mcapTarget?: { usd: number; setUsd: number; setAt: string }
}

export type RuleCtx = {
  sql: Sql
  prices: Prices
  log: Logger
  /** The in-memory NFT collection state, already holding the event being processed. */
  nft: NftState
  /** Unix seconds. */
  now: () => number
  /** Unix seconds: NFT events before this time never alert (the backfill cutoff). */
  nftSince?: number
}

export type TradeCtx = {
  ev: Row<TradeEvent>
  launch: Row<LaunchEvent>
  /** The token's trades up to and including `ev`, in id order. */
  trades: Row<TradeEvent>[]
  prices: Prices
}

export type SwapCtx = {
  ev: Row<SwapEvent>
  launch: Row<LaunchEvent>
  bond: Row<BondEvent> | null
  /** The token's swaps in the 600 s up to and including `ev`, in id order. */
  swaps: Row<SwapEvent>[]
  /**
   * The token's deepest pool by USD liquidity, as its newest swap up to `ev`. It is `ev` for a token with one market;
   * a swap in another pool of a multi-pair token carries a `market` that is not `ev`.
   */
  market: Row<SwapEvent>
  /** The creator's curve trades and pool swaps up to `ev`; loaded only when the creator made this swap. */
  dev: { trades: Row<TradeEvent>[]; swaps: Row<SwapEvent>[] } | null
  prices: Prices
}
