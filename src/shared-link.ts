import type { Sql } from "./db"
import { clean } from "./format"
import { type LinkProject, linkProjectOf, linkProjectsLike } from "./history"
import { LAUNCHPADS } from "./launchpads"
import { shortAddr } from "./nft/card"

/**
 * A handle, host or name already used by this many other projects is shared infrastructure (a chain's X account, a
 * link page) and not an identity, so it makes no row.
 */
export const SHARED_LINK_COMMON_MIN = 3

/**
 * `warnings` with `shared` in place of any earlier shared-link warning: after the serial creator warning, before the
 * others. Null only removes the earlier one.
 */
export function withSharedWarning(warnings: string[], shared: string | null): string[] {
  const out = warnings.filter((w) => !w.startsWith("⚠ SAME "))
  if (shared) out.splice(out[0]?.startsWith("⚠ SERIAL ") ? 1 : 0, 0, shared)
  return out
}

const X_HOSTS = new Set(["x.com", "twitter.com"])
/** X paths whose first segment is not an account. */
const X_RESERVED = new Set([
  "i",
  "intent",
  "home",
  "share",
  "search",
  "hashtag",
  "explore",
  "settings",
  "login",
  "messages",
  "notifications",
  "compose",
  "about",
  "privacy",
  "tos",
])
/** Hosts that name a platform, not a project: social and link-page sites (many projects, one host), the launchpads and the NFT marketplaces. */
const PLATFORM_HOSTS = new Set([
  "t.me",
  "linktr.ee",
  "github.com",
  "medium.com",
  "youtube.com",
  "youtu.be",
  "instagram.com",
  "facebook.com",
  "tiktok.com",
  "reddit.com",
  "notion.site",
  "docs.google.com",
  "chimeras.ink",
  "discord.gg",
  "discord.com",
  "opensea.io",
  "nftx.io",
  "magiceden.io",
  ...Object.values(LAUNCHPADS).map((lp) => hostOf(lp.tradeUrl("0x"))),
])

function parse(v: string): URL | null {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`)
  } catch {
    return null
  }
}

/** The lowercase host without `www.`. */
function hostOf(v: string): string {
  return (parse(v)?.hostname ?? "").toLowerCase().replace(/^www\./, "")
}

/**
 * The lowercase X handle in a creator-set value: an x.com or twitter.com URL (a profile or one of its posts), or,
 * in the `twitter` field only, a bare or @-prefixed handle. Creators put the X link in either field, so both are read.
 */
export function xHandle(v: string | null | undefined, field: "twitter" | "website"): string | null {
  const s = typeof v === "string" ? v.trim() : ""
  if (!s) return null
  const bare = /^@?([A-Za-z0-9_]{1,15})$/.exec(s)
  if (bare) return field === "twitter" ? bare[1]!.toLowerCase() : null
  const url = parse(s)
  if (!url || !X_HOSTS.has(hostOf(s).replace(/^(m|mobile)\./, ""))) return null
  const first = /^\/@?([A-Za-z0-9_]{1,15})(?:\/|$)/.exec(url.pathname)?.[1]
  return first && !X_RESERVED.has(first.toLowerCase()) ? first.toLowerCase() : null
}

/** The lowercase website host without `www.`; null for an X, platform or launchpad host, or for text that is no host. */
export function siteHost(v: string | null | undefined): string | null {
  const s = typeof v === "string" ? v.trim() : ""
  if (!s) return null
  const host = hostOf(s)
  if (
    !host.includes(".") ||
    X_HOSTS.has(host.replace(/^(m|mobile)\./, "")) ||
    PLATFORM_HOSTS.has(host)
  )
    return null
  return host
}

type Keys = { x: Set<string>; host: string | null; name: string }

function keysOf(p: Pick<LinkProject, "name" | "links">): Keys {
  const t = p.links?.twitter
  const w = p.links?.website
  const x = new Set<string>()
  for (const h of [xHandle(t, "twitter"), xHandle(w, "website")]) if (h) x.add(h)
  return { x, host: siteHost(w), name: (p.name ?? "").trim().toLowerCase() }
}

const kindOf = (p: LinkProject) => (p.type === "nft.collection" ? "NFT" : "token")

/** Whether a project goes by a shared link: which of X, website and name it has in common with `self`. */
function sharedBy(self: Keys, p: LinkProject): { x: boolean; site: boolean; name: boolean } {
  const k = keysOf(p)
  return {
    x: [...self.x].some((h) => k.x.has(h)),
    site: self.host !== null && self.host === k.host,
    name: self.name !== "" && p.type === "nft.collection" && self.name === k.name,
  }
}

/**
 * The shared-link warning for the token or collection `entity` as of event `uptoId`, or null. It names the earliest
 * project, first seen before this one, that goes by the same X account, else the same website, else (for an NFT
 * collection) the same name. A link used by SHARED_LINK_COMMON_MIN other projects or more is not an identity.
 * A project the gate marked filtered is named only when verified. This states what the links show; it does not hide
 * anything.
 */
export async function sharedLinkWarning(
  sql: Sql,
  entity: string,
  uptoId: string,
): Promise<string | null> {
  const me = await linkProjectOf(sql, entity, uptoId)
  if (!me) return null
  const mine = keysOf(me)
  const patterns = [...mine.x, ...(mine.host ? [mine.host] : [])].map((v) => `%${v}%`)
  if (patterns.length === 0 && mine.name === "") return null
  const others = (await linkProjectsLike(sql, entity, uptoId, patterns, mine.name)).map((p) => ({
    p,
    by: sharedBy(mine, p),
  }))
  for (const [what, field] of [
    ["X", "x"],
    ["WEBSITE", "site"],
    ["NAME", "name"],
  ] as const) {
    const hits = others.filter((o) => o.by[field])
    if (hits.length === 0 || hits.length >= SHARED_LINK_COMMON_MIN) continue
    const first = hits
      .filter((o) => BigInt(o.p.firstId) < BigInt(me.firstId))
      .sort((a, b) => (BigInt(a.p.firstId) < BigInt(b.p.firstId) ? -1 : 1))[0]
    if (!first) continue
    const name = clean(first.p.name, 32) || shortAddr(first.p.entity)
    return `⚠ SAME ${what} AS: ${name} (${kindOf(first.p)}, ${shortAddr(first.p.entity)})`
  }
  return null
}
