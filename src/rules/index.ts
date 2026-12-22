import type {
  BondEvent,
  IndexerEvent,
  LaunchEvent,
  NftCollectionEvent,
  NftDropEvent,
  SwapEvent,
  TradeEvent,
} from "@ink-indexer/events"
import {
  athOfEarlier,
  bondOf,
  creatorStats,
  devTradesOf,
  duplicateLaunches,
  latestSwapPerPool,
  launchOf,
  type Row,
  sameNameCount,
  swapsInTx,
  swapsOf,
  tradesOf,
} from "../history"
import { LINK_HOLD_S, launchpadOf, SENTRY } from "../launchpads"
import { auctionRules } from "../nft/rules/auction"
import { marketRules } from "../nft/rules/market"
import { mintRules } from "../nft/rules/mint"
import { deepestPool } from "../pool"
import { sharedLinkWarning, withSharedWarning } from "../shared-link"
import { big, bigSwap } from "./big"
import { bonded } from "./bonded"
import { bonding } from "./bonding"
import { collectionImage, creatorLinks } from "./card"
import { devSell, devSellSwap } from "./devsell"
import { mcapTargets } from "./mcap"
import { isSerialLauncher, newToken } from "./new-token"
import { pumping, pumpingBonded } from "./pumping"
import type { Candidate, RuleCtx, SwapCtx } from "./types"

export { withDevHolds } from "./devsell"
export type { Candidate, RuleCtx, SwapCtx } from "./types"

/** Seconds of swap history a swap rule sees. */
const SWAP_WINDOW_S = 600

const missingLaunch = (ev: Row<IndexerEvent>, token: string, ctx: RuleCtx) =>
  ctx.log("warn", "event without a launch event, skipped", { id: ev.id, token, type: ev.p.type })

/** What the swap rules read for one pool swap, or null when the token's launch is missing. */
export async function swapCtx(ev: Row<SwapEvent>, ctx: RuleCtx): Promise<SwapCtx | null> {
  const p = ev.p
  const launch = await launchOf(ctx.sql, p.token)
  if (!launch) {
    missingLaunch(ev, p.token, ctx)
    return null
  }
  const multi = (launch.p.markets?.length ?? 0) > 1
  const [bond, swaps, dev, latest] = await Promise.all([
    bondOf(ctx.sql, p.token),
    swapsOf(ctx.sql, p.token, ev.id, p.blockTimestamp - SWAP_WINDOW_S),
    p.trader === launch.p.creator ? devTradesOf(ctx.sql, p.token, p.trader, ev.id) : null,
    multi ? latestSwapPerPool(ctx.sql, p.token, ev.id) : [],
  ])
  const market = (multi ? deepestPool(latest, ctx.prices) : null) ?? ev
  return { ev, launch, bond, swaps, market, dev, prices: ctx.prices }
}

/** Alerts that announce a token or collection the first time: the shared-link row goes on these. */
const FIRST_APPEARANCE: ReadonlySet<string> = new Set(["new", "upcoming", "mintstart", "launch"])

/**
 * Adds the shared-link warning to the first-appearance cards among `cs`. One lookup serves the event's cards, whatever
 * the number of chats that later get them.
 */
async function withSharedLink(
  cs: Candidate[],
  ev: Row<IndexerEvent>,
  entity: string,
  ctx: RuleCtx,
): Promise<Candidate[]> {
  if (!cs.some((c) => FIRST_APPEARANCE.has(c.alert))) return cs
  // The shared-link warning is optional: a failed lookup must not stop the alert.
  const shared = await sharedLinkWarning(ctx.sql, entity, ev.id).catch((e: unknown) => {
    ctx.log("warn", "shared link lookup failed", { id: ev.id, error: String(e) })
    return null
  })
  if (!shared) return cs
  return cs.map((c) =>
    FIRST_APPEARANCE.has(c.alert)
      ? {
          ...c,
          card: {
            ...c.card,
            warnings: withSharedWarning(c.card.warnings ?? [], shared),
          } as Candidate["card"],
        }
      : c,
  )
}

/**
 * Marks each candidate with whether its token's launch uses a custom hook, which keeps it out of feeds, and whether
 * the token has no links. A card
 * without an image takes the image of the NFT collection paired with the token (a Chimera launch has none of its own).
 */
const forLaunch = (l: LaunchEvent, cs: Candidate[], ctx: RuleCtx): Candidate[] => {
  const unlinked = creatorLinks(l).length === 0
  const linksLater = launchpadOf(l.launchpad).linksAfterLaunch === true
  const linkDeadline = linksLater ? l.blockTimestamp + LINK_HOLD_S : 0
  return cs.map((c) => {
    const image = !c.card.imageUrl ? collectionImage(ctx.nft, l.token) : null
    return {
      ...c,
      customHook: l.customHook === true,
      ...(unlinked ? { unlinked: true as const } : {}),
      ...(unlinked && c.eventTs < linkDeadline ? { linkDeadline } : {}),
      ...(linksLater ? { linksLater: true as const } : {}),
      ...(image ? { card: { ...c.card, imageUrl: image } as Candidate["card"] } : {}),
    }
  })
}

/**
 * Candidate alerts for one confirmed event. Reads indexer.events, and for MCAP TARGET the market cap targets on
 * bot.subscriptions and bot.chat_token_watches. For an nft.collection or nft.drop event, `prev` is the snapshot it
 * replaced in the NFT state; the state already holds the event.
 */
export async function rulesFor(
  ev: Row<IndexerEvent>,
  ctx: RuleCtx,
  prev: NftCollectionEvent | NftDropEvent | null = null,
): Promise<Candidate[]> {
  const p = ev.p
  switch (p.type) {
    case "nft.collection":
    case "nft.drop":
    case "nft.mint":
    case "nft.launch":
      return withSharedLink(await mintRules(ev as never, prev, ctx), ev, p.contract, ctx)
    case "nft.auction":
      return withSharedLink(await auctionRules(ev as never, ctx), ev, p.contract, ctx)
    case "nft.listing":
    case "nft.sale":
    case "nft.stats":
      return marketRules(ev as never, ctx)
  }
  if (p.type === "launchpad.launch") {
    // NEW COLLECTION announces a Chimera launch from the same campaign.
    if (p.launchpad === "chimera") return []
    const sentry = p.launchpad === SENTRY
    const stats = await creatorStats(ctx.sql, p.creator, ev.id, p.launchpad)
    // Checked before the other queries: the creator's best market cap is slowest for the creators dropped here.
    if (isSerialLauncher(p, stats)) return []
    if (sentry && (await duplicateLaunches(ctx.sql, [ev.id])).has(ev.id)) return []
    // The details may be stored already (a backlog after a restart): then the launch has its links.
    const merged = creatorLinks(p).length === 0 ? await launchOf(ctx.sql, p.token) : null
    const listed = merged ? { ...p, links: merged.p.links, imageUrl: merged.p.imageUrl } : p
    const [trades, swaps, best, sameName] = await Promise.all([
      tradesOf(ctx.sql, p.token),
      // A token that starts in a pool makes its dev buy as a swap in the launch transaction.
      p.startsInPool ? swapsInTx(ctx.sql, p.token, p.txHash, p.blockNumber) : [],
      sentry ? athOfEarlier(ctx.sql, p.creator, ev.id) : [],
      sentry ? sameNameCount(ctx.sql, p.name, ev.id) : 0,
    ])
    return withSharedLink(
      forLaunch(
        listed,
        [
          newToken(
            { ...(ev as Row<LaunchEvent>), p: listed },
            trades,
            swaps,
            { ...stats, best, sameName },
            ctx.prices,
          ),
        ],
        ctx,
      ),
      ev,
      p.token,
      ctx,
    )
  }
  if (p.type === "launchpad.swap") {
    const s = await swapCtx(ev as Row<SwapEvent>, ctx)
    if (!s) return []
    return forLaunch(
      s.launch.p,
      [
        ...devSellSwap(s),
        ...pumpingBonded(s),
        ...bigSwap(s),
        // A multi-pair token's market cap is its deepest pool's, so a swap in another pool never reaches a target.
        ...(s.market.id === s.ev.id ? await mcapTargets(ctx, s.ev, s.launch, []) : []),
      ],
      ctx,
    )
  }
  // A newer indexer can write event types this version doesn't know; they carry no alerts here.
  if (p.type !== "launchpad.trade" && p.type !== "launchpad.bond") return []
  const launch = await launchOf(ctx.sql, p.token)
  if (!launch) {
    missingLaunch(ev, p.token, ctx)
    return []
  }
  const trades = await tradesOf(ctx.sql, p.token, ev.id)
  if (p.type === "launchpad.bond")
    return forLaunch(launch.p, [bonded(ev as Row<BondEvent>, launch, trades, ctx.prices)], ctx)
  const t = { ev: ev as Row<TradeEvent>, launch, trades, prices: ctx.prices }
  return forLaunch(
    launch.p,
    [
      ...devSell(t),
      ...bonding(t),
      ...pumping(t),
      ...big(t),
      ...(await mcapTargets(ctx, t.ev, launch, trades)),
    ],
    ctx,
  )
}
