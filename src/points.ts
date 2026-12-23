import type { LaunchEvent } from "@ink-indexer/events"
import { LAUNCHPADS, SENTRY } from "./launchpads"
import { CALAMARI_POOL_MANAGER } from "./pool"

/** The program a token's trading earns points in: Hookit's, or Sentry's for V5 launches (Calamari pools). */
export type Points = "hookit" | "sentry"

const PROGRAMS = {
  hookit: {
    name: LAUNCHPADS.hookit.name,
    url: "https://www.hookit.fun/points",
  },
  sentry: {
    name: LAUNCHPADS[SENTRY].name,
    url: "https://www.sentry.trading/sentry-ink-points",
  },
} satisfies Record<Points, { name: string; url: string }>

/** Custom emoji of the Ink logo; the circle shows where the bot owner's account lacks Telegram Premium. */
const EMOJI = '<tg-emoji emoji-id="6145509094271755747">🟣</tg-emoji>'

/** Follows the ticker or name of a verified token or collection; the check shows where Telegram has no custom emoji. */
export const VERIFIED_BADGE = '<tg-emoji emoji-id="6150023203684098422">✔️</tg-emoji>'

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
