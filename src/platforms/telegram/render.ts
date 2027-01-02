import type { InlineKeyboardButton, InlineKeyboardMarkup } from "grammy/types"
import type { Button, Card, Payload } from "../../cards/card"
import { BATCH_SHOWN } from "../../delivery/flood"
import type { ChatType } from "../../delivery/recipients"
import { escapeHtml, safeUrl } from "../../format"
import type { Handles } from "../../known-wallets"
import { DEXSCREENER, NEW_TOKEN_MARK } from "../../launchpads"
import { checkLine } from "../../menus/copy"
import { type NftAlertCard, shortAddr } from "../../nft/card"
import { safeSlug } from "../../nft/nftx"
import { pointsLine, VERIFIED_BADGE } from "../../points"
import type { SameName } from "../../verified"
import { warningLines, warningOf } from "../../warnings"
import { btn, btnOn, stateBtn } from "./ui"

/** A line that may be absent, as zero or one list entries. */
export const optional = (line: string | null): string[] => (line === null ? [] : [line])

/**
 * Data rows: one <code> per line, labels padded to max(9, longest + 1) so values align. `html` replaces the value of
 * a label; it goes after the <code>, because Telegram allows no link inside one.
 */
export function renderRows(rows: Card["rows"], html: Record<string, string | null> = {}): string[] {
  const width = Math.max(9, ...rows.map(([label]) => label.length + 1))
  return rows.map(([l, v]) => {
    const label = escapeHtml(l.padEnd(width))
    return html[l] ? `<code>${label}</code>${html[l]}` : `<code>${label}${escapeHtml(v)}</code>`
  })
}

/**
 * The warning on a copy of a verified name or ticker, in bold. The name and the address open the verified
 * token's or collection's card in the bot.
 */
function sameNameWarning(same: SameName, botUsername: string): string {
  const nft = same.kind === "nft"
  const url = `https://t.me/${botUsername}?start=${nft ? "n" : "t"}_${same.address}`
  const link = (text: string) => `<a href="${url}">${escapeHtml(text)}</a>`
  return `<b>⚠ SAME ${same.field} AS: ${link(same.name)}${badge(true)} (${nft ? "NFT" : "token"}, ${link(shortAddr(same.address))})</b>`
}

/** The same-name warning and the blank line after it, for a lookup card to put above `CA`. */
export const sameNameLines = (same: SameName | undefined, botUsername: string): string[] =>
  same ? [sameNameWarning(same, botUsername), ""] : []

/**
 * Warnings in bold, with a blank line before them. The caller's next block starts with its own blank line. The
 * same-name warning goes after a serial creator row and before the others, and replaces the card's own `⚠ SAME`
 * row about the same address. `check` is HyperBloom's line, which goes before the same-name warning.
 */
function renderWarnings(
  warnings: string[] = [],
  same: SameName | undefined,
  botUsername: string,
  check: string | null = null,
): string[] {
  const own = same
    ? warnings.filter((w) => !(w.startsWith("⚠ SAME ") && w.includes(shortAddr(same.address))))
    : warnings
  const lines = own.map((w) => `<b>${escapeHtml(w)}</b>`)
  const at = own[0]?.startsWith("⚠ SERIAL ") ? 1 : 0
  if (same) lines.splice(at, 0, sameNameWarning(same, botUsername))
  if (check) lines.splice(same ? at : lines.length, 0, check, ...(same ? [""] : []))
  return lines.length ? ["", ...lines] : []
}

const EXPLORER = "https://explorer.inkonchain.com"
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const TX_HASH = /^0x[0-9a-fA-F]{64}$/

const NO_HANDLES: Handles = new Map()

/** `@handle <badge>`, or null for a wallet without a handle. */
function knownTrader(address: string | undefined, handles: Handles): string | null {
  const handle = address && handles.get(address.toLowerCase())
  return handle ? `<a href="https://x.com/${handle}">@${handle}</a>${badge(true)}` : null
}

/**
 * `Buyer 0x12ab…cd34 · Txn`, each link only for a well-formed address or hash; null when neither is. A known wallet
 * shows its handle in place of the address.
 */
function tradeLinks(trade: NonNullable<Card["trade"]>, handles: Handles): string | null {
  const role = trade.side === "buy" ? "Buyer" : "Seller"
  const known = knownTrader(trade.trader, handles)
  const links = [
    (known && `${role} ${known}`) ||
      (ADDRESS.test(trade.trader)
        ? `<a href="${EXPLORER}/address/${trade.trader}">${role} ${shortAddr(trade.trader)}</a>`
        : null),
    TX_HASH.test(trade.txHash) ? `<a href="${EXPLORER}/tx/${trade.txHash}">Txn</a>` : null,
  ].filter((l) => l !== null)
  return links.length > 0 ? links.join(" · ") : null
}

/** ` <badge>` after a verified token's ticker or collection's name. */
export const badge = (verified: boolean): string => (verified ? ` ${VERIFIED_BADGE}` : "")

/** MAKO's badge, or OpenSea's ✓ for a collection only OpenSea verifies. */
export const nftMark = (verified: boolean, openSea: boolean | undefined): string =>
  verified ? badge(true) : openSea ? " ✓" : ""

/** Alert HTML: title line, ticker line, name line, one <code> row per line, CA, links. Every creator-written string is escaped here. */
export function renderCard(
  card: Card,
  verified = false,
  handles = NO_HANDLES,
  same?: SameName,
  botUsername = "",
): string {
  const rows = renderRows(card.rows)
  const trade = card.trade && tradeLinks(card.trade, handles)
  const lines = [
    `<b>${escapeHtml(card.title)}</b>`,
    `$${escapeHtml(card.ticker)}${badge(verified)}`,
    `${escapeHtml(card.name)} · ${escapeHtml(card.launchpad)}`,
    ...optional(pointsLine(card.points)),
    ...warningLines(card.token),
    "",
    ...rows,
    ...(trade ? [trade] : []),
    ...renderWarnings(card.warnings, same, botUsername, card.check && checkLine(card.check)),
    "",
    `CA   <code>${escapeHtml(card.token)}</code>`,
  ]
  // Only http(s) links reach the message, even if a card was built without checking them.
  const links = card.links.filter((l) => safeUrl(l.url) !== null)
  if (links.length > 0) {
    lines.push(
      links.map((l) => `<a href="${escapeHtml(l.url)}">${escapeHtml(l.label)}</a>`).join(" · "),
    )
  }
  return lines.join("\n")
}

/** An NFT alert: bold title, `Name <badge or ✓> · OpenSea`, one <code> row per line, CA (and any token address), links. */
export function renderNftAlert(
  card: NftAlertCard,
  verified = false,
  handles = NO_HANDLES,
  same?: SameName,
  botUsername = "",
): string {
  // An NFTX card has no address lines: View opens the collection on NFTX.
  const addrs: [string, string][] =
    card.link === "nftx" ? [] : [["CA", card.contract], ...card.extra]
  // A lone CA keeps the token alerts' three spaces; with more addresses the labels align two columns past the longest.
  const width = addrs.length < 2 ? 5 : Math.max(...addrs.map(([l]) => l.length)) + 2
  const lines = [
    `<b>${escapeHtml(card.title)}</b>`,
    `${escapeHtml(card.name)}${nftMark(verified, card.verified)} · ${escapeHtml(card.marketplace)}`,
    ...optional(pointsLine(card.points)),
    "",
    ...renderRows(card.rows, {
      buyer: knownTrader(card.wallets?.buyer, handles),
      seller: knownTrader(card.wallets?.seller, handles),
    }),
    ...renderWarnings(card.warnings, same, botUsername),
  ]
  if (addrs.length > 0) {
    lines.push(
      "",
      ...addrs.map(([l, a]) => `${escapeHtml(l.padEnd(width))}<code>${escapeHtml(a)}</code>`),
    )
  }
  const links = card.links.filter((l) => safeUrl(l.url) !== null)
  if (links.length > 0) {
    if (addrs.length === 0) lines.push("")
    lines.push(
      links.map((l) => `<a href="${escapeHtml(l.url)}">${escapeHtml(l.label)}</a>`).join(" · "),
    )
  }
  return lines.join("\n")
}

/** What the viewer already did with the collection; group keyboards ignore it. */
export type NftViewerState = { watching?: boolean; muted?: boolean; reminded?: boolean }

const ITEM_PAGE = new Set<NftAlertCard["alert"]>(["under", "rare", "sale", "bigsale"])

/**
 * The redirect path View and Buy use. A card queued before NFTX support has no `link` and is an OpenSea card.
 * The slug is checked again here: a card in the queue is data, and the path must never be built from a bad one.
 */
export function nftViewPath(card: NftAlertCard): string {
  const item = ITEM_PAGE.has(card.alert) && card.tokenId !== null
  if ((card.link ?? "opensea") === "nftx") {
    const slug = safeSlug(card.nftxSlug)
    if (!slug) return "/p/nftx"
    return item ? `/n/xi/${slug}/${card.tokenId}` : `/n/x/${slug}`
  }
  const c = card.contract
  return item ? `/n/i/${c}/${card.tokenId}` : card.slug ? `/n/c/${card.slug}` : `/n/a/${c}`
}

export function nftAlertKeyboard(
  card: NftAlertCard,
  ctx: {
    chatType: ChatType
    deliveryId?: string
    linksBase: string
    state?: NftViewerState
  },
): InlineKeyboardMarkup {
  const d = ctx.deliveryId ? `?d=${ctx.deliveryId}` : ""
  const c = card.contract
  const open: InlineKeyboardButton = {
    text: card.alert === "under" || card.alert === "rare" ? "Buy" : "View",
    url: `${ctx.linksBase}${nftViewPath(card)}${d}`,
  }
  const remind = card.alert === "upcoming" || card.remind === true
  const st = ctx.state ?? {}
  if (ctx.chatType === "private" && card.alert === "reminder") {
    return { inline_keyboard: [[open, btnOn("Reminder set", `nrr:${c}`)]] }
  }
  // A group card is shared, so its buttons answer whoever taps with a pop-up and never change.
  const shared = (text: string, prefix: string) => btn(text, `g:${prefix}_${c}`)
  if (ctx.chatType !== "private") {
    const rows = [[open, shared("Watch", "wn")]]
    if (remind) rows.push([shared("Remind me", "rn")])
    return { inline_keyboard: rows }
  }
  const row = [
    open,
    stateBtn(
      { on: !!st.watching, off: "Watch", onText: "Watching" },
      `${st.watching ? "nws" : "nwa"}:${c}`,
    ),
    stateBtn({ on: !!st.muted, off: "Mute", onText: "Muted" }, `${st.muted ? "nmu" : "nm"}:${c}`),
  ]
  const rows = [row]
  if (remind) {
    rows.push([
      stateBtn(
        { on: !!st.reminded, off: "Remind me", onText: "Reminder set" },
        `${st.reminded ? "nrr" : "nrm"}:${c}`,
      ),
    ])
  }
  return { inline_keyboard: rows }
}

export function tradeUrl(
  linksBase: string,
  ca: string,
  deliveryId?: string,
  launchpad = false,
): string {
  const query = new URLSearchParams()
  if (deliveryId) query.set("d", deliveryId)
  if (launchpad) query.set(NEW_TOKEN_MARK, "1")
  return `${linksBase}/t/${ca}${query.size ? `?${query}` : ""}`
}

export function alertKeyboard(
  card: Card,
  ctx: {
    chatType: ChatType
    deliveryId?: string
    linksBase: string
    state?: { watching?: boolean; muted?: boolean }
    /** The chat's Trade buttons open the token's launchpad. */
    launchpad?: boolean
  },
): InlineKeyboardMarkup {
  // A dangerous token's button shows its chart on HyperBloom, whatever the chat's links are set to. A token with a
  // hand-kept warning gets no button to its trade page.
  const dangerous = card.check?.dangerous === true
  const trade: InlineKeyboardButton[] = warningOf(card.token)
    ? []
    : [
        {
          text: dangerous || card.launchpadKey === DEXSCREENER ? "Chart" : "Trade",
          url: tradeUrl(
            ctx.linksBase,
            card.token,
            ctx.deliveryId,
            !dangerous && (card.alert === "new" || ctx.launchpad),
          ),
        },
      ]
  if (ctx.chatType !== "private") {
    return {
      inline_keyboard: [[...trade, btn("Watch", `g:w_${card.token}`)]],
    }
  }
  return {
    inline_keyboard: [
      [
        ...trade,
        stateBtn(
          { on: !!ctx.state?.watching, off: "Watch", onText: "Watching" },
          `w:${card.token}`,
        ),
        stateBtn({ on: !!ctx.state?.muted, off: "Mute", onText: "Muted" }, `m:${card.token}`),
      ],
    ],
  }
}

export function toKeyboard(buttons: Button[][]): InlineKeyboardMarkup {
  return {
    inline_keyboard: buttons.map((row) =>
      row.map(
        (b): InlineKeyboardButton =>
          b.url
            ? { text: b.text, url: b.url }
            : b.on
              ? btnOn(b.text, b.data ?? "noop")
              : { text: b.text, callback_data: b.data ?? "noop" },
      ),
    ),
  }
}

/** A launch-flood card: up to BATCH_SHOWN tokens, newest first, each line a link to its token card. */
export function renderNewTokens(
  p: Extract<Payload, { type: "newtokens" }>,
  botUsername: string,
  verified?: Set<string>,
): string {
  const shown = [...p.entries].reverse().slice(0, BATCH_SHOWN)
  const more = p.entries.length - shown.length
  const lines = [
    "<b>NEW TOKENS</b>",
    escapeHtml(p.launchpad),
    "",
    ...shown.map((e) => {
      const token = e.token.toLowerCase()
      const link = `<a href="https://t.me/${botUsername}?start=t_${e.token}">${escapeHtml(e.name)} · $${escapeHtml(e.ticker)}</a>`
      return `${link}${badge(verified?.has(token) ?? false)}`
    }),
  ]
  if (more > 0) lines.push(`and ${more} more token${more === 1 ? "" : "s"}`)
  return lines.join("\n")
}
