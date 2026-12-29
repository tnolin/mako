import { createServer, type Server } from "node:http"
import { logAction } from "./actions"
import type { Sql } from "./db"
import type { ChatType } from "./delivery/recipients"
import { NEW_TOKEN_MARK } from "./launchpads"
import type { Logger } from "./log"
import { NFTX_HOME, NFTX_INK } from "./nft/nftx"

const PATH = /^\/t\/(0x[0-9a-fA-F]{40})$/
const JOIN = "/inkypump"
const ANNOUNCEMENT = /^\/a\/([0-9]{1,12})\/([12])$/
const NFT_COLLECTION = /^\/n\/c\/([a-z0-9-]{1,100})$/
const NFT_SALES = /^\/n\/s\/([a-z0-9-]{1,100})$/
const NFT_ITEM = /^\/n\/i\/(0x[0-9a-fA-F]{40})\/([0-9]{1,78})$/
const NFT_CONTRACT = /^\/n\/a\/(0x[0-9a-fA-F]{40})$/
const NFTX_COLLECTION = /^\/n\/x\/([a-z0-9-]{1,100})$/
const NFTX_ITEM = /^\/n\/xi\/([a-z0-9-]{1,100})\/([0-9]{1,78})$/
const UPCOMING = /^\/([a-z0-9_]{1,40})$/i
const OPENSEA = "https://opensea.io"
const NFTX_PLATFORM = "/p/nftx"
/** The platform links on the NFTs screen. They are not logged, except an NFTX card's own click. */
const PLATFORMS: Record<string, string> = {
  "/p/opensea": OPENSEA,
  "/p/chimera": "https://www.chimeras.ink/",
  [NFTX_PLATFORM]: NFTX_HOME,
}

/**
 * The marketplace page for /n/* paths, with the identifier to log (a slug or a contract), or null for a path
 * that is not one. Marketplace links carry no referral code. The URL is plain; a code would go here.
 */
function nftTarget(path: string): { to: string; id: string } | null {
  let m = NFT_COLLECTION.exec(path)
  if (m) return { to: `${OPENSEA}/collection/${m[1]}`, id: m[1]! }
  m = NFT_SALES.exec(path)
  if (m) return { to: `${OPENSEA}/collection/${m[1]}/activity?activityTypes=sale`, id: m[1]! }
  m = NFT_ITEM.exec(path)
  if (m) {
    const ca = m[1]!.toLowerCase()
    return { to: `${OPENSEA}/item/ink/${ca}/${m[2]}`, id: ca }
  }
  // NFTX paths carry the slug from the event. The id is prefixed so it never mixes with an OpenSea slug.
  m = NFTX_COLLECTION.exec(path)
  if (m) return { to: `${NFTX_INK}/collections/${m[1]}`, id: `nftx:${m[1]}` }
  m = NFTX_ITEM.exec(path)
  if (m) return { to: `${NFTX_INK}/collections/${m[1]}/${m[2]}`, id: `nftx:${m[1]}` }
  m = NFT_CONTRACT.exec(path)
  if (m) {
    // shortcut: OpenSea's URL for a collection by contract alone could not be confirmed (its pages sit
    // behind a bot check), so NEW COLLECTION before a slug is known opens the Ink explorer's token page.
    const ca = m[1]!.toLowerCase()
    return { to: `https://explorer.inkonchain.com/token/${ca}`, id: ca }
  }
  return null
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const BOT_UA =
  /bot|crawler|spider|preview|facebookexternalhit|telegrambot|twitterbot|discordbot|slackbot|whatsapp/i

/** Request targets Node accepts (`//`, `//[`) can still be invalid URLs. Never throw on a public endpoint. */
function parseTarget(target: string | undefined): URL | null {
  try {
    return new URL(target ?? "/", "http://localhost")
  } catch {
    return null
  }
}

/** Click writes allowed in flight at once; more are skipped. */
export const MAX_CLICK_WRITES = 20

/**
 * GET /t/<CA>?d=<delivery uuid>[&new=1] → 302 to the token's trade page, on its launchpad or HyperBloom. GET /inkypump → 302 to
 * the launchpad's referral join page. GET /n/c/<slug>, /n/s/<slug>, /n/i/<CA>/<id> and /n/a/<CA> → 302 to
 * the OpenSea page; GET /n/x/<slug> and /n/xi/<slug>/<id> → the NFTX page; GET /p/opensea, /p/chimera and /p/nftx → the platforms. The response never waits on the database; the click is logged
 * afterwards. IPs and user agents are never stored.
 */
export function createLinkServer(deps: {
  target: (ca: string, newToken: boolean) => string
  join: () => string
  onClick: (ca: string | null, deliveryId: string | null) => Promise<void>
  /** An NFT page click: the slug or contract and the delivery. */
  onNftClick?: (target: string, deliveryId: string | null) => Promise<void>
  /**
   * Short links to upcoming launches: `/<slug>` redirects to `target(slug)` for every slug `has` knows. Both read
   * memory, never the database.
   */
  upcoming?: {
    has: (slug: string) => boolean
    target: (slug: string) => string
    onClick: (slug: string) => Promise<void>
  }
  /** Announcement buttons: `/a/<id>/<n>` redirects to the button's link and counts the tap. */
  announce?: {
    target: (id: string, n: number) => Promise<string | null>
    onClick: (id: string, n: number) => Promise<void>
  }
  log: Logger
}): Server {
  let writes = 0
  let reads = 0
  return createServer((req, res) => {
    const url = parseTarget(req.url)
    const m = req.method === "GET" && url ? PATH.exec(url.pathname) : null
    const join = req.method === "GET" && url?.pathname === JOIN
    const nft = req.method === "GET" && url ? nftTarget(url.pathname) : null
    const platform = req.method === "GET" && url ? PLATFORMS[url.pathname] : undefined
    const slug =
      req.method === "GET" && url ? UPCOMING.exec(url.pathname)?.[1]?.toLowerCase() : undefined
    const launch = slug && deps.upcoming?.has(slug) ? slug : null
    if (launch) {
      res
        .writeHead(302, { location: deps.upcoming!.target(launch), "cache-control": "no-store" })
        .end()
      if (BOT_UA.test(req.headers["user-agent"] ?? "") || writes >= MAX_CLICK_WRITES) return
      writes++
      deps
        .upcoming!.onClick(launch)
        .catch((err) => deps.log("warn", "click not logged", { error: String(err) }))
        .finally(() => writes--)
      return
    }
    const button = req.method === "GET" && url ? ANNOUNCEMENT.exec(url.pathname) : null
    if (button && deps.announce) {
      const { target, onClick } = deps.announce
      const [, id, n] = button as unknown as [string, string, string]
      // The target may need a database read, and anyone can request a link, so reads in flight are capped.
      if (reads >= MAX_CLICK_WRITES) return void res.writeHead(503).end()
      reads++
      const agent = req.headers["user-agent"] ?? ""
      target(id, Number(n))
        .then((to) => {
          if (!to) return void res.writeHead(404, { "content-type": "text/plain" }).end("not found")
          res.writeHead(302, { location: to, "cache-control": "no-store" }).end()
          if (BOT_UA.test(agent) || writes >= MAX_CLICK_WRITES) return
          writes++
          onClick(id, Number(n))
            .catch((err) => deps.log("warn", "click not logged", { error: String(err) }))
            .finally(() => writes--)
        })
        .catch((err) => {
          deps.log("warn", "announcement link not read", { error: String(err) })
          res.writeHead(503).end()
        })
        .finally(() => reads--)
      return
    }
    if (!url || !(m || join || nft || platform)) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found")
      return
    }
    const ca = m ? m[1]!.toLowerCase() : null
    const to =
      nft?.to ??
      platform ??
      (ca ? deps.target(ca, url.searchParams.has(NEW_TOKEN_MARK)) : deps.join())
    res.writeHead(302, { location: to, "cache-control": "no-store" }).end()
    if (BOT_UA.test(req.headers["user-agent"] ?? "")) return
    const d = url.searchParams.get("d")
    const delivery = d && UUID.test(d) ? d : null
    // A card without an NFTX slug opens /p/nftx with its delivery id; the NFTs screen's link has none. Its click
    // is logged as `nftx:` with no slug, which no OpenSea slug or NFTX slug can equal.
    const cardClick = url.pathname === NFTX_PLATFORM && delivery !== null
    if (platform && !cardClick) return
    // Anyone can request a link, so when click writes are already pending the redirect still works
    // and the clicks are dropped.
    if (writes >= MAX_CLICK_WRITES) return
    const logged =
      nft || cardClick
        ? deps.onNftClick?.(nft?.id ?? "nftx:", delivery)
        : deps.onClick(ca, delivery)
    if (!logged) return
    writes++
    logged
      .catch((err) => deps.log("warn", "click not logged", { error: String(err) }))
      .finally(() => writes--)
  })
}

/**
 * Records a Trade click with the delivery's alert kind and chat type. Clicks from token cards have no
 * delivery. A click on the launchpad referral link has no token and kind "join".
 */
export async function logTradeClick(
  sql: Sql,
  ca: string | null,
  deliveryId: string | null,
): Promise<void> {
  await logClick(sql, "trade_click", ca, deliveryId, ca ? null : "join")
}

/** Records a click on an upcoming launch's short link: the slug, no user data. */
export async function logUpcomingClick(sql: Sql, slug: string): Promise<void> {
  await logAction(sql, { chatType: "private", action: "upcoming_click", token: slug })
}

/** Records a tap on an announcement button: the announcement and the button number, no user data. */
export async function logAnnounceClick(sql: Sql, id: string, button: number): Promise<void> {
  await logAction(sql, {
    chatType: "private",
    action: "announce_click",
    token: id,
    params: { b: button },
  })
}

/** Records an NFT page click (a slug or a contract) with the delivery's alert kind and chat type. */
export async function logNftClick(
  sql: Sql,
  target: string,
  deliveryId: string | null,
): Promise<void> {
  await logClick(sql, "nft_click", target, deliveryId, null)
}

async function logClick(
  sql: Sql,
  action: "trade_click" | "nft_click",
  ca: string | null,
  deliveryId: string | null,
  noDeliveryKind: string | null,
): Promise<void> {
  const [d] = deliveryId
    ? await sql<{ alert: string; chat_type: ChatType; chat_id: string }[]>`
        select alert, chat_type, chat_id::text from bot.deliveries where id = ${deliveryId}`
    : []
  await logAction(sql, {
    // A missing delivery row defaults to private: the safe choice, since it stores no chat id.
    chatType: d?.chat_type ?? "private",
    chatId: d?.chat_id ?? null,
    action,
    token: ca,
    // The delivery id joins back to chat_id, so keep it only for group-like chats (never private).
    params: {
      d: d && d.chat_type !== "private" ? deliveryId : null,
      kind: d?.alert ?? noDeliveryKind,
    },
  })
}
