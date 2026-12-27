import type { LaunchEvent } from "@ink-indexer/events"
import { LAUNCHPADS, SENTRY } from "./launchpads"
import { CALAMARI_POOL_MANAGER } from "./pool"

/**
 * The program a card's trades earn points in. Tokens: Hookit's, or Sentry's for V5 launches (Calamari
 * pools). NFT collections: the ones in `COLLECTIONS`.
 */
export type Points = "hookit" | "sentry" | "primordia" | "wired"

const PROGRAMS = {
  hookit: {
    name: LAUNCHPADS.hookit.name,
    url: "https://www.hookit.fun/points",
  },
  sentry: {
    name: LAUNCHPADS[SENTRY].name,
    url: "https://www.sentry.trading/sentry-ink-points",
  },
  primordia: { name: "PRIM", url: "https://primordia.ink/app.html" },
  wired: { name: "WIRED", url: "https://www.wired.art/docs/ink-points.md" },
} satisfies Record<Points, { name: string; url: string }>

/** NFT collections with a points program, by lowercase contract address. */
const COLLECTIONS = new Map<string, Points>([
  ["0xcf485f69af7c7e797335279727263d1caade2134", "primordia"],
  ["0x7c701c0148e0e965065aa05e008ac9341e6efc6c", "wired"],
])

export const nftPointsOf = (contract: string): Points | undefined =>
  COLLECTIONS.get(contract.toLowerCase())

/** Custom emoji of the Ink logo; the circle shows where the bot owner's account lacks Telegram Premium. */
const EMOJI = '<tg-emoji emoji-id="6145509094271755747">🟣</tg-emoji>'

/** Follows the ticker or name of a verified token or collection; the check shows where Telegram has no custom emoji. */
export const VERIFIED_EMOJI_ID = "6152068016138887422"
export const VERIFIED_BADGE = `<tg-emoji emoji-id="${VERIFIED_EMOJI_ID}">✔️</tg-emoji>`

export function pointsOf(l: Pick<LaunchEvent, "launchpad" | "poolManager">): Points | undefined {
  if (l.launchpad === "hookit") return "hookit"
  if (l.launchpad === SENTRY && l.poolManager?.toLowerCase() === CALAMARI_POOL_MANAGER) {
    return "sentry"
  }
  return undefined
}

/** The bold line under a card's name line, or null for a card without points (including one queued earlier). */
export function pointsLine(points: Points | undefined): string | null {
  const p = points && Object.hasOwn(PROGRAMS, points) ? PROGRAMS[points] : null
  return p ? `<b>${EMOJI} <a href="${p.url}">Earns ${p.name} Ink Points</a></b>` : null
}
