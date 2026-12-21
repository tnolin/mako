import type { LaunchEvent } from "@ink-indexer/events"
import type { Card } from "../cards/card"
import { clean, safeUrl } from "../format"
import { type LaunchpadKey, launchpadOf } from "../launchpads"
import type { NftState } from "../nft/state"
import { pointsOf } from "../points"
import type { AlertKind } from "../settings"

/** An image URL the bot may send: a sanitised `https:` URL, else null. */
export function httpsImage(url: string | null): string | null {
  const img = safeUrl(url)
  return img?.startsWith("https:") ? img : null
}

/** The image of the NFT collection paired with a Chimera token, or null. */
export const collectionImage = (nft: NftState | undefined, token: string): string | null =>
  httpsImage(nft?.byLaunchToken(token)?.col?.imageUrl ?? null)

export function makeCard(
  alert: AlertKind,
  title: string,
  l: LaunchEvent,
  rows: Card["rows"],
  links: Card["links"] = [],
): Card {
  const ticker = clean(l.ticker, 32) || "?"
  return {
    alert,
    title,
    ticker,
    name: clean(l.name, 64) || ticker,
    launchpad: launchpadOf(l.launchpad).name,
    launchpadKey: l.launchpad as LaunchpadKey,
    rows,
    links,
    token: l.token,
    imageUrl: httpsImage(l.imageUrl),
    ...(alert === "devsell" ? {} : { points: pointsOf(l) }),
  }
}

export function creatorLinks(l: Pick<LaunchEvent, "links">): Card["links"] {
  const out: Card["links"] = []
  const x = safeUrl(l.links.twitter)
  const tg = safeUrl(l.links.telegram)
  const web = safeUrl(l.links.website)
  if (x) out.push({ label: "X", url: x })
  if (tg) out.push({ label: "Telegram", url: tg })
  if (web) out.push({ label: "Website", url: web })
  return out
}
