import { isReal, type NftState } from "./state"

/** Lowercase letters and digits only. */
export const normalise = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")

const OPENSEA_LINK =
  /(?:^|\/\/)(?:www\.)?opensea\.io\/(?:(collection)\/([a-z0-9-]{1,100})|(?:item|assets)\/ink\/(0x[0-9a-fA-F]{40})\/([0-9]{1,78}))(?:[/?#]|$)/i

/** An OpenSea collection link (a slug) or an Ink item link (`item` or the older `assets`), else null. */
export function parseOpenSeaLink(
  text: string,
): { slug: string } | { contract: string; tokenId: string } | null {
  const m = OPENSEA_LINK.exec(text.trim())
  if (!m) return null
  if (m[1]) return { slug: m[2]!.toLowerCase() }
  return { contract: m[3]!.toLowerCase(), tokenId: m[4]! }
}

export const WINDOWS = ["1h", "24h", "7d", "30d"] as const
export type Window = (typeof WINDOWS)[number]
export const WINDOW_S: Record<Window, number> = {
  "1h": 3600,
  "24h": 86400,
  "7d": 604800,
  "30d": 2592000,
}

export type Match =
  | { kind: "one"; contract: string }
  | { kind: "pick"; contracts: string[] }
  | { kind: "none" }
  | { kind: "short" }

/** The most collections a pick list shows. */
export const PICK_SIZE = 8

/**
 * The closest-match rule. An address or OpenSea link finds that collection or nothing. A name under 3
 * letters or digits is `short`. Otherwise the best tier decides: an exact slug opens straight away, as does
 * the only `real` collection in the best tier, or the only collection matched; else a pick list of up to 8, best first.
 * Verified matches of a name stand in for all of them: one opens, more are listed.
 */
export function matchCollection(state: NftState, q: string): Match {
  const exact = /0x[0-9a-fA-F]{40}/.test(q) || parseOpenSeaLink(q) !== null
  if (!exact && normalise(q).length < 3) return { kind: "short" }
  const ms = state.matches(q)
  if (ms.length === 0) return { kind: "none" }
  const contract = (m: (typeof ms)[number]) =>
    (m.state.col?.contract ??
      m.state.launch?.contract ??
      m.state.nftxLaunch?.contract ??
      m.state.auction?.contract)!
  const seen = new Set<string>()
  const all = ms.filter((m) => !seen.has(contract(m)) && seen.add(contract(m)))
  // Verified matches stand in for all of them. An address or link finds only its own collection, verified or not.
  const verified = all.filter((m) => m.state.verified)
  const uniq = verified.length > 0 ? verified : all
  if (uniq.length === 1) return { kind: "one", contract: contract(uniq[0]!) }
  const top = uniq.filter((m) => m.tier === uniq[0]!.tier)
  const reals = top.filter((m) => isReal(m.state))
  // Two verified matches are both listed, even when one of them is the exact slug.
  const only =
    verified.length > 0
      ? undefined
      : uniq[0]!.tier === 1
        ? top[0]
        : reals.length === 1
          ? reals[0]
          : undefined
  if (only) return { kind: "one", contract: contract(only) }
  return { kind: "pick", contracts: uniq.slice(0, PICK_SIZE).map(contract) }
}

/**
 * `/nft <collection> [window]` or `/nft <collection> <id>`. A trailing 1h/24h/7d/30d is a window. A trailing
 * number is an item id only when the words before it name one collection; otherwise the whole text is the
 * collection query.
 */
export function parseNftQuery(
  state: NftState,
  text: string,
): { contract: Match; tokenId: string | null; window: Window | null } {
  const words = text.trim().split(/\s+/).filter(Boolean)
  const last = words.at(-1)?.toLowerCase() ?? ""
  if (words.length >= 2 && (WINDOWS as readonly string[]).includes(last)) {
    return {
      contract: matchCollection(state, words.slice(0, -1).join(" ")),
      tokenId: null,
      window: last as Window,
    }
  }
  if (words.length >= 2 && /^[0-9]{1,78}$/.test(last)) {
    const head = matchCollection(state, words.slice(0, -1).join(" "))
    if (head.kind === "one") return { contract: head, tokenId: last, window: null }
  }
  return { contract: matchCollection(state, words.join(" ")), tokenId: null, window: null }
}
