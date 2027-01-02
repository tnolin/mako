import type { LaunchEvent } from "@ink-indexer/events"
import type { Bot, Context } from "grammy"
import type { Card } from "../cards/card"
import { valueText } from "../cards/money"
import { opensLaunchpad } from "../delivery/viewer"
import { age, bar, buysSells, clean, escapeHtml, usd } from "../format"
import { bondOf, cursorBlock, DAY_BLOCKS, launchOf, swapsOf, tradesOf } from "../history"
import { matchCollection } from "../nft/match"
import { classify } from "../platforms/telegram/errors"
import { CAPTION_MAX, captionLength } from "../platforms/telegram/images"
import { badge, optional, renderRows, sameNameLines, tradeUrl } from "../platforms/telegram/render"
import { btn, findAddress, type Kb, link, show, stateBtn, threadOf } from "../platforms/telegram/ui"
import { pointsLine } from "../points"
import { deepestPool, isPoolId, latestPerPool, poolMcap, STATE_VIEWS, swapLiquidity } from "../pool"
import { collectionImage, creatorLinks, makeCard } from "../rules/card"
import { hooksRow } from "../rules/hooks-row"
import { acrossQuotes, devCounts, fills, windowStats, windowVolumeText } from "../rules/stats"
import type { TokenAnswer } from "../token-check"
import { searchTokens } from "../tokens"
import { findUpcomingByName } from "../upcoming"
import { isVerified, sameName } from "../verified"
import { warningLines, warningOf } from "../warnings"
import { whenChecked } from "./checked"
import { REFRESH_COOLDOWN_MS, refreshCooldown } from "./cooldown"
import { checkLineAt, LOOKUP_UNAVAILABLE, NOT_FOUND } from "./copy"
import type { BotDeps } from "./deps"
import { openMatch, tryNftPaste } from "./nft"
import { pickToken } from "./pick"
import { showUpcoming } from "./upcoming"
import { exactCollection, exactVerified } from "./watches"

export { REFRESH_COOLDOWN_MS, refreshCooldown }

/** Time since bonding: whole days from one day, whole hours below that, "<1h" under an hour. */
function bondedAgo(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  if (h < 1) return "<1h"
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`
}

export type TokenCard = { html: string; imageUrl: string | null; chart?: true }

/**
 * Current market cap from the token's v4 pool in raw quote units, or null when it can't be read. Never throws.
 * `pool` is the pool the token trades in now: its latest swap's, else the bond's.
 */
async function liveMcap(
  deps: BotDeps,
  pool: { poolId: string | null; poolManager: string | null },
  l: LaunchEvent,
  supply: string,
): Promise<bigint | null> {
  const id = String(pool.poolId ?? "").toLowerCase()
  const manager = String(pool.poolManager ?? "").toLowerCase()
  if (!deps.readSqrtPrice || !isPoolId(id) || !STATE_VIEWS[manager]) return null
  try {
    return poolMcap(await deps.readSqrtPrice(manager, id), l.token, l.quoteAsset, supply)
  } catch (err) {
    // rpcSqrtPrice throws fixed messages (or the node's own error text), never the RPC URL, which can hold a key.
    deps.log("warn", "pool price read failed", {
      token: l.token,
      reason: err instanceof Error ? err.message.slice(0, 120) : "unknown",
    })
    return null
  }
}

/**
 * The HyperBloom warning and the blank line after it, for a lookup card to put above `CA`. A token with a warning
 * of its own (ADR 0039) keeps that one only.
 */
function checkLines(ca: string, answer: TokenAnswer | undefined): string[] {
  const line = answer && !warningOf(ca) ? checkLineAt(answer, Date.now()) : null
  return line ? [line, ""] : []
}

/** The card of a token on no supported launchpad, from DexScreener. A collection's address asks nothing. */
async function dexTokenCard(
  deps: BotDeps,
  ca: string,
  botUsername: string,
  answer?: TokenAnswer,
): Promise<TokenCard | null | "unavailable"> {
  if (!deps.dex || deps.nft?.()?.get(ca)) return null
  const t = await deps.dex.lookup(ca)
  if (t === null || t === "unavailable") return t
  const now = Math.floor(Date.now() / 1000)
  const rows: [string, string][] = []
  if (t.mcap !== null) rows.push(["mcap", usd(t.mcap)])
  if (t.liquidity !== null) rows.push(["liquidity", usd(t.liquidity)])
  if (t.volume24h !== null) rows.push(["volume", `${usd(t.volume24h)} (24h)`])
  if (t.trades24h) rows.push(["trades", `${buysSells(t.trades24h.buys, t.trades24h.sells)} (24h)`])
  if (t.poolCreatedAt !== null) rows.push(["pool age", age(now - t.poolCreatedAt)])
  const same = await sameName(deps.sql, { address: ca, name: t.name, ticker: t.ticker })
  const lines = [
    `<b>$${escapeHtml(t.ticker)}</b>${badge(await isVerified(deps.sql, "token", ca))}`,
    `${escapeHtml(t.name)} · DexScreener`,
    ...warningLines(ca),
    "",
    ...renderRows(rows),
    "",
    ...checkLines(ca, answer),
    ...sameNameLines(same, botUsername),
    `CA   <code>${ca}</code>`,
  ]
  if (t.links.length > 0) lines.push(linkLine(t.links))
  return { html: lines.join("\n"), imageUrl: t.imageUrl, chart: true }
}

const linkLine = (links: Card["links"]) =>
  links.map((x) => `<a href="${escapeHtml(x.url)}">${x.label}</a>`).join(" · ")

export async function tokenCard(
  deps: BotDeps,
  ca: string,
  botUsername: string,
  /** HyperBloom's answer about the token, when one arrived. */
  answer?: TokenAnswer,
): Promise<TokenCard | null> {
  const { sql, prices } = deps
  const l = await launchOf(sql, ca)
  if (!l) return null
  const [trades, swaps, b, cursor] = await Promise.all([
    tradesOf(sql, ca),
    swapsOf(sql, ca),
    bondOf(sql, ca),
    cursorBlock(sql),
  ])
  const now = Math.floor(Date.now() / 1000)
  const last = trades.at(-1)
  const q = l.p.quoteAsset
  const lastSwap = swaps.at(-1)
  const dev = l.p.startsInPool
    ? devCounts(fills(trades, swaps), l.p.creator, lastSwap?.id ?? l.id)
    : devCounts(trades, l.p.creator, last?.id ?? l.id)
  const rows: [string, string][] = []
  if (l.p.startsInPool) {
    // A token that starts in a pool has no curve: its figures come from the pool, and `age` stands where a
    // bonded token shows `bonded`.
    // The figures are in the quote of the token's deepest pool: for a multi-pair token, the pool with the most
    // USD liquidity at its latest swap, which need not be market 0's nor the pool of the latest swap.
    const deep = deepestPool(latestPerPool(swaps), prices) ?? lastSwap
    const poolQuote = deep?.p.quoteAsset ?? q
    const pool = deep?.p ?? { poolId: l.p.poolId, poolManager: l.p.poolManager }
    const live = await liveMcap(
      deps,
      pool,
      { ...l.p, quoteAsset: poolQuote },
      deep?.p.supply ?? l.p.totalSupply,
    )
    const mcap = live ?? (deep ? BigInt(deep.p.marketCap) : null)
    const from = cursor === null ? null : BigInt(cursor) - BigInt(DAY_BLOCKS)
    const day = swaps.filter((s) => from === null || BigInt(s.p.blockNumber) >= from)
    const w = windowStats(day, 0, lastSwap?.id ?? l.id, acrossQuotes(l.p, poolQuote, prices))
    if (mcap !== null) rows.push(["mcap", valueText(mcap, poolQuote, prices)])
    if (deep) rows.push(["liquidity", valueText(swapLiquidity(deep.p), poolQuote, prices)])
    rows.push(
      ["volume", `${windowVolumeText(w, poolQuote, prices)} (24h)`],
      ["trades", `${buysSells(w.buys, w.sells)} (24h)`],
    )
  } else if (b) {
    // A bonded token's volume and trades are its curve totals plus every pool swap since.
    const w = windowStats([...trades, ...swaps], 0, swaps.at(-1)?.id ?? b.id)
    const ago = `${bondedAgo(now - b.p.blockTimestamp)} ago`
    // A launchpad that burns at graduation leaves less than the launch supply; the pool's swaps carry the current one.
    // shortcut: before a bonded token's first pool swap, market cap uses the launch supply, which is slightly high
    // for launchpads that burn at graduation. Carry the supply on launchpad.bond in the next events schema version.
    const pool = swaps.at(-1)?.p ?? b.p
    const live = await liveMcap(deps, pool, l.p, swaps.at(-1)?.p.supply ?? l.p.totalSupply)
    if (live !== null) {
      rows.push(["bonded", ago], ["mcap", valueText(live, q, prices)])
    } else {
      const at = last ? ` at ${valueText(last.p.marketCap, q, prices)}` : ""
      rows.push(["bonded", `${ago}${at}`])
    }
    rows.push(["volume", valueText(w.volume, q, prices)], ["trades", buysSells(w.buys, w.sells)])
  } else {
    // shortcut: without an indexer cursor (an empty database) the 24h window is every trade.
    const from = cursor === null ? null : BigInt(cursor) - BigInt(DAY_BLOCKS)
    const day = trades.filter((t) => from === null || BigInt(t.p.blockNumber) >= from)
    const w = windowStats(day, 0, last?.id ?? l.id)
    rows.push(["curve", bar(last?.p.soldBps ?? 0)])
    if (last) rows.push(["mcap", valueText(last.p.marketCap, q, prices)])
    rows.push(
      ["volume", `${valueText(w.volume, q, prices)} (24h)`],
      ["trades", `${buysSells(w.buys, w.sells)} (24h)`],
    )
  }
  rows.push(["age", age(now - l.p.blockTimestamp)], ["dev", buysSells(dev.buys, dev.sells)])
  const hooks = hooksRow(l.p)
  if (hooks) rows.push(hooks)
  const card = makeCard("new", "", l.p, rows, creatorLinks(l.p))
  const desc = clean(l.p.description, 200)
  const same = await sameName(sql, { address: ca, name: card.name, ticker: card.ticker })
  const lines = [
    `<b>$${escapeHtml(card.ticker)}</b>${badge(await isVerified(sql, "token", ca))}`,
    `${escapeHtml(card.name)} · ${escapeHtml(card.launchpad)}`,
    ...optional(pointsLine(card.points)),
    ...warningLines(ca),
    "",
    ...renderRows(rows),
    "",
    ...(desc ? [escapeHtml(desc), ""] : []),
    ...checkLines(ca, answer),
    ...sameNameLines(same, botUsername),
    `CA   <code>${ca}</code>`,
  ]
  if (card.links.length > 0) lines.push(linkLine(card.links))
  return {
    html: lines.join("\n"),
    imageUrl: card.imageUrl ?? collectionImage(deps.nft?.(), l.p.token),
  }
}

/** Buttons under a token card. */
export function tokenKb(
  deps: Pick<BotDeps, "linksBase">,
  ca: string,
  /** In a DM: a Watch button showing the viewer's watch. Elsewhere: a pop-up button. */
  watch: { dm: true; watching: boolean } | { dm: false },
  /** A DexScreener card's first button is Chart. */
  open: "Trade" | "Chart" = "Trade",
  dangerous = false,
  /** The chat's Trade buttons open the token's launchpad. */
  launchpad = false,
): Kb {
  return [
    [
      // A token with a hand-kept warning gets no button to its trade page. A dangerous one shows its chart on
      // HyperBloom, whatever the chat's links are set to.
      ...(warningOf(ca)
        ? []
        : [
            link(
              dangerous ? "Chart" : open,
              tradeUrl(deps.linksBase, ca, undefined, launchpad && !dangerous),
            ),
          ]),
      watch.dm
        ? stateBtn({ on: watch.watching, off: "Watch", onText: "Watching" }, `w:${ca}`)
        : btn("Watch", `g:w_${ca}`),
    ],
    [btn("Refresh", `tr:${ca}`), link("Explorer", `https://explorer.inkonchain.com/token/${ca}`)],
  ]
}

async function isWatching(deps: BotDeps, tg: number, ca: string): Promise<boolean> {
  const r = await deps.sql`
    select 1 from bot.subscriptions s join bot.users u on u.id = s.user_id
    where u.platform_user_id = ${tg} and s.kind = 'watch' and s.target = ${ca}`
  return r.length > 0
}

/** Runs `send` once the token `raw` names is checked, with the answer if one arrived. */
function checked(
  deps: BotDeps,
  raw: string,
  send: (answer: TokenAnswer | undefined) => Promise<unknown>,
): Promise<void> {
  const ca = findAddress(raw)
  return whenChecked(deps, ca ? [ca] : [], (_, answers) => send(ca ? answers.get(ca) : undefined))
}

/** The card for a token, or null after `missing` told the user it is not one. Buttons depend on the chat. */
async function loadCard(
  ctx: Context,
  deps: BotDeps,
  raw: string,
  answer: TokenAnswer | undefined,
  missing: (text: string) => Promise<void> = (text) => show(ctx, escapeHtml(text)),
) {
  const ca = findAddress(raw)
  if (!ca) {
    await show(ctx, "Send a token address, $TICKER or name.")
    return null
  }
  const bot = ctx.me.username
  const card =
    (await tokenCard(deps, ca, bot, answer)) ?? (await dexTokenCard(deps, ca, bot, answer))
  if (card === "unavailable") {
    // A tapped card or list stays as it is.
    if (ctx.callbackQuery)
      await ctx.answerCallbackQuery({ text: LOOKUP_UNAVAILABLE, show_alert: true })
    else await show(ctx, LOOKUP_UNAVAILABLE)
    return null
  }
  if (!card) {
    await missing(NOT_FOUND)
    return null
  }
  const dm = ctx.chat?.type === "private"
  const watching = dm && ctx.from ? await isWatching(deps, ctx.from.id, ca) : false
  const open = card.chart ? "Chart" : "Trade"
  // A failed read keeps the normal link.
  const launchpad =
    !dm && ctx.chat ? await opensLaunchpad(deps.sql, ctx.chat.id).catch(() => false) : false
  const kb = tokenKb(
    deps,
    ca,
    dm ? { dm, watching } : { dm },
    open,
    answer?.dangerous === true,
    launchpad,
  )
  return { ca, ...card, kb }
}

/** Sends the card as a new message: a padded photo with the card as caption, or text. Then runs `after`. */
export function sendTokenCard(
  ctx: Context,
  deps: BotDeps,
  raw: string,
  after?: () => Promise<unknown>,
): Promise<void> {
  return checked(deps, raw, async (answer) => {
    await sendCard(ctx, deps, raw, answer)
    await after?.()
  })
}

async function sendCard(
  ctx: Context,
  deps: BotDeps,
  raw: string,
  answer: TokenAnswer | undefined,
): Promise<void> {
  const card = await loadCard(ctx, deps, raw, answer)
  if (!card) return
  // The tap is answered without waiting, so the image work starts at once.
  if (ctx.callbackQuery) void ctx.answerCallbackQuery().catch(() => {})
  await deps.images.send(ctx.api, {
    chat: ctx.chat!.id,
    thread: threadOf(ctx),
    imageKey: card.ca,
    imageUrl: card.imageUrl,
    html: card.html,
    reply_markup: { inline_keyboard: card.kb },
  })
}

/** Refresh edits the tapped card in place: the caption of a photo, the text of a text card. */
async function refreshTokenCard(
  ctx: Context,
  deps: BotDeps,
  raw: string,
  answer: TokenAnswer | undefined,
): Promise<void> {
  const tapped = ctx.callbackQuery?.message
  const isPhoto = !!tapped && "photo" in tapped && !!tapped.photo
  // A photo cannot be edited into the "not a token" text, so that case is answered in place.
  const card = await loadCard(
    ctx,
    deps,
    raw,
    answer,
    isPhoto
      ? (text) => ctx.answerCallbackQuery({ text }).then(() => {})
      : (text) => show(ctx, escapeHtml(text)),
  )
  if (!card) return
  const reply_markup = { inline_keyboard: card.kb }
  if (isPhoto && captionLength(card.html) > CAPTION_MAX) {
    // The card grew past what a caption holds: a new text message replaces the photo card.
    await deps.images.send(ctx.api, {
      chat: ctx.chat!.id,
      thread: threadOf(ctx),
      imageKey: card.ca,
      imageUrl: null,
      html: card.html,
      reply_markup,
    })
    await ctx.answerCallbackQuery().catch(() => {})
    return
  }
  try {
    if (isPhoto) {
      await ctx.editMessageCaption({ caption: card.html, parse_mode: "HTML", reply_markup })
    } else {
      await ctx.editMessageText(card.html, {
        parse_mode: "HTML",
        reply_markup,
        link_preview_options: { is_disabled: true },
      })
    }
  } catch (err) {
    if (classify(err).kind !== "not_modified") throw err
  }
  await ctx.answerCallbackQuery().catch(() => {})
}

/**
 * /t <address, ticker or name>. A name that is exactly a collection's opens the collection, unless only a token
 * of that name is verified; `$TICKER` always means a token.
 */
async function tokenCommand(ctx: Context, deps: BotDeps, raw: string): Promise<void> {
  const q = raw.trim()
  if (!q || findAddress(q)) return sendTokenCard(ctx, deps, raw)
  const announced = await findUpcomingByName(deps.sql, q)
  if (announced) return showUpcoming(ctx, deps, announced)
  const state = deps.nft?.()
  const collection =
    !q.startsWith("$") && state && exactCollection(state, q)
      ? () => openMatch(ctx, deps, state, matchCollection(state, q), q, "24h")
      : undefined
  if (collection && exactVerified(state!, q)) return collection()
  const { hits, unavailable, verified } = await searchTokens(deps.sql, deps.dex, q)
  if (collection && !verified) return collection()
  if (hits.length === 1) return sendTokenCard(ctx, deps, hits[0]!.token)
  if (hits.length > 1) return pickToken(ctx, deps, q, hits, (token) => `t:${token}`)
  await show(ctx, escapeHtml(unavailable ? LOOKUP_UNAVAILABLE : NOT_FOUND))
}

export function registerToken(bot: Bot, deps: BotDeps): void {
  bot.command("t", (ctx) => tokenCommand(ctx, deps, ctx.match))
  // A card arrives as a new message, so it has no Back. The list suffix on older buttons is ignored.
  bot.callbackQuery(/^t:(0x[0-9a-f]{40})(?::(hot|near|bonded|wl|mu|y[sg][0-9]{1,14}))?$/, (ctx) =>
    sendTokenCard(ctx, deps, ctx.match[1]!),
  )
  const cooldown = refreshCooldown(REFRESH_COOLDOWN_MS)
  bot.callbackQuery(
    /^tr:(0x[0-9a-f]{40})(?::(hot|near|bonded|wl|mu|y[sg][0-9]{1,14}))?$/,
    async (ctx) => {
      const ca = ctx.match[1]!
      // Checked before any read: a tap inside the cooldown touches neither the database nor the node.
      const wait = cooldown(`${ctx.from.id}:${ca}`)
      if (wait > 0) {
        await ctx.answerCallbackQuery({ text: `Up to date, try again in ${wait}s` }).catch(() => {})
        return
      }
      await checked(deps, ca, (answer) => refreshTokenCard(ctx, deps, ca, answer))
    },
  )
  const pm = bot.chatType("private")
  pm.on("message:text", async (ctx, next) => {
    const text = ctx.msg.text
    const ca = findAddress(text)
    if (ca) {
      // A launch event match opens the token card first; else a known collection opens its card.
      if (!(await launchOf(deps.sql, ca)) && (await tryNftPaste(ctx, deps, text))) return
      return sendTokenCard(ctx, deps, text)
    }
    if (await tryNftPaste(ctx, deps, text)) return
    return next()
  })
}
