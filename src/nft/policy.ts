// Thresholds and limits for NFT alerts. Pure constants: settings.ts imports from here, never the reverse.

export const NFT_MARKS = [2500, 5000, 7500] as const
export type NftMark = (typeof NFT_MARKS)[number]

export const UNDER_STEPS = [1000, 2000, 3000] as const
export type UnderBps = (typeof UNDER_STEPS)[number]
export const RARE_STEPS = [100, 500, 1000] as const
export type RareBps = (typeof RARE_STEPS)[number]
export const FLOOR_STEPS = [1000, 2000, 3000] as const
export type FloorBps = (typeof FLOOR_STEPS)[number]
export const SWEEP_STEPS = [5, 10] as const
export type SweepItems = (typeof SWEEP_STEPS)[number]

const ETH = 10n ** 18n
const wei = (n: bigint): string => String(n)
/** BIG SALE minimums in wei (decimal strings): 0.05, 0.1, 0.25, 0.5 ETH. */
export const BIGSALE_STEPS = [wei(ETH / 20n), wei(ETH / 10n), wei(ETH / 4n), wei(ETH / 2n)] as const
/** SOLD minimums in wei: any, 0.01, 0.05, 0.1, 0.5, 1 ETH. One global value per chat. */
export const SALE_STEPS = [
  "0",
  wei(ETH / 100n),
  wei(ETH / 20n),
  wei(ETH / 10n),
  wei(ETH / 2n),
  wei(ETH),
] as const

export const DEFAULT_BIGSALE_WEI = BIGSALE_STEPS[1]
export const DEFAULT_SALE_WEI = SALE_STEPS[2]
/** The smallest BIG SALE choice: every sale at or above it yields a candidate. */
export const MIN_BIGSALE_WEI = BIGSALE_STEPS[0]

/** BIG SALE needs a known floor and a price of at least this multiple of it. */
export const BIGSALE_MIN_FLOOR_MULTIPLE = 2n

/** A stage whose label matches this, or whose allowlist has this many wallets or fewer, is a Team stage. */
export const TEAM_STAGE_RE = /team|reserve|treasury|dev/i
export const TEAM_ALLOWLIST_MAX = 10

/** How long an UNDER FLOOR or RARE LISTING alert holds back the same NFT, unless its price drops 10%. */
export const LISTING_REPEAT_S = 24 * 3600
/** With this many UNDER FLOOR alerts from a collection in the window, another needs a price 10% below them all. */
export const UNDER_FLOOD_COUNT = 10
export const UNDER_FLOOD_WINDOW_S = 3600
export const FLOOR_COOLDOWN_S = 6 * 3600
/** UNDER FLOOR and RARE LISTING need a floor read within this long of the listing. */
export const FLOOR_MAX_AGE_S = 15 * 60
export const SWEEP_WINDOW_S = 600
/** RARE LISTING: price at most floor × 11/10. */
export const RARE_PRICE_NUM = 11n
export const RARE_PRICE_DEN = 10n
export const WATCH_CAP_NFT = 50
export const REMINDER_LEAD_S = 15 * 60
/** MINT STARTING needs a scheduled stage starting within this long of now, when the schedule is known. */
export const STAGE_START_MAX_S = 10 * 60
/** A catch-up for a mint with no stage end time needs a mint event at most this old. */
export const MINT_RECENT_S = 3600
/** A catch-up MINT STARTING needs a stage that started at most this long ago. */
export const CATCH_UP_MAX_S = 3600
/** A Chimera launch held for its OpenSea page is sent only this long after the launch. */
export const LAUNCH_HOLD_S = 7 * 24 * 3600
/** UPCOMING AUCTION needs the auction to start at least this long ahead. */
export const AUCTION_UPCOMING_MIN_S = 10 * 60
/** MINIMUM BID RAISED fires when the minimum bid is this far above the last one alerted: 25%. */
export const BID_RAISE_BPS = 2500
/** At most one MINIMUM BID RAISED per auction in this long. */
export const BID_RAISE_GAP_S = 30 * 60
/** AUCTION ENDING SOON goes out this long before the auction ends. */
export const AUCTION_REMINDER_LEAD_S = 60 * 60
/** An auction shorter than this gets no AUCTION ENDING SOON. */
export const AUCTION_REMINDER_MIN_S = 2 * 3600
/** Chimera launches send NEW COLLECTION once the collection's page has a name and an image. */
export const CHIMERA_LAUNCH_ALERTS: boolean = true
export const ITEM_CACHE_RANK_S = 7 * 24 * 3600
export const ITEM_CACHE_OFFER_S = 5 * 60
export const TRENDING_CACHE_S = 10 * 60

/** Decimal ETH from a wei string, trimmed: "100000000000000000" → "0.1". */
export function ethTrim(weiStr: string): string {
  const w = BigInt(weiStr)
  const frac = (w % ETH).toString().padStart(18, "0").replace(/0+$/, "")
  return frac ? `${w / ETH}.${frac}` : String(w / ETH)
}

/** A Team stage gets no MINT STARTING or MINT REMINDER and isn't listed on UPCOMING MINT. */
export function isTeamStage(s: { label: string; allowlistCount: number | null }): boolean {
  return (
    TEAM_STAGE_RE.test(s.label) ||
    (s.allowlistCount !== null && s.allowlistCount <= TEAM_ALLOWLIST_MAX)
  )
}

/**
 * The currencies an NFTX auction can be bid in: the Launchpad's pair-token whitelist holds ETH and wQQQx
 * (checked on chain: `symbol()` "wQQQx", `decimals()` 18). An auction in any other currency is dropped.
 */
export const AUCTION_CURRENCIES: Record<string, { symbol: string; decimals: 18 }> = {
  ETH: { symbol: "ETH", decimals: 18 },
  "0x4c1ae29c159838fc1b224636e28e086eb69101f7": { symbol: "wQQQx", decimals: 18 },
}
