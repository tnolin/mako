import { type Bot, type Context, InputFile } from "grammy"
import { clean, escapeHtml } from "../format"
import { launchOf } from "../history"
import { LAUNCHPADS, type LaunchpadKey } from "../launchpads"
import { matchCollection, normalise } from "../nft/match"
import { classify } from "../platforms/telegram/errors"
import { btn, chosenBtn, findAddress, type Kb, threadOf } from "../platforms/telegram/ui"
import { shortAddress } from "../quotes"
import { buildAnswer } from "../stats/build"
import { type Ctx, SourceError } from "../stats/context"
import { createEthHistory } from "../stats/money"
import { collectionLabel } from "../stats/nft"
import {
  decodeButton,
  encodeButton,
  METRICS,
  type Metric,
  parseStats,
  STAT_WINDOWS,
  type StatWindow,
  type Target,
} from "../stats/parse"
import { runner } from "../stats/queries"
import { searchTokens } from "../tokens"
import { verifiedAddresses } from "../verified"
import { whenChecked } from "./checked"
import { DANGER_PICK_MARK, LOOKUP_UNAVAILABLE } from "./copy"
import type { BotDeps } from "./deps"
import { type PickRow, withBadges } from "./pick"

export const GATHERING = "Gathering data…"
export const NOT_YOURS =
  "Only the person who asked can change this chart. Send /stats to get your own."
export const BAD_TIME = "The time can be 24h, 7d, 30d or 90d."
export const failed = (what: string) => `Couldn't load ${what}. Try again in a minute.`

/** Charts built at once; the rest wait. Each runs a few heavy queries. */
const CONCURRENT = 2
/** A finished chart is used again for this long. */
const KEEP_MS = 5 * 60_000
const PICKS = 8

type Ready = {
  at: number
  png: Buffer
  caption: string
  metrics: readonly Metric[]
  fileId?: string
}
type Made = Ready | { text: string }

/** The message a chart goes into: the placeholder, or the message whose button was tapped. */
type Slot = { chat: number; message: number; photo: boolean; keyboard: Kb }

const LABELS: Record<Metric, string> = {
  price: "Price",
  mcap: "MCap",
  volume: "Volume",
  liquidity: "Liquidity",
  trades: "Buys/Sells",
  flow: "Flow",
  traders: "Traders",
  whales: "Whales",
  floor: "Floor",
  sales: "Sales",
  spread: "Spread",
  buyers: "Buyers",
  top: "Top",
  owners: "Holders",
  mints: "Mints",
  trending: "Trending",
  gainers: "Gainers",
  losers: "Losers",
  launches: "Launches",
  bonded: "Bonded",
}
const labelOf = (m: Metric, kind: Target["kind"]) =>
  kind === "nft" && m === "top"
    ? "Top sales"
    : kind === "platform" && m === "trades"
      ? "Trades"
      : LABELS[m]

export function statsKeyboard(
  asker: number,
  target: Target,
  metric: Metric,
  window: StatWindow,
  metrics: readonly Metric[],
): Kb {
  const data = (t: Target, m: Metric, w: StatWindow) =>
    encodeButton({ asker, target: t, metric: m, window: w })
  const rows: Kb = []
  if (target.kind === "overview") {
    rows.push([
      btn("Tokens", data({ kind: "tokens" }, "volume", window)),
      btn("NFTs", data({ kind: "nfts" }, "volume", window)),
    ])
  }
  const per = target.kind === "platform" ? 3 : 4
  for (let i = 0; i < metrics.length; i += per) {
    rows.push(
      metrics
        .slice(i, i + per)
        .map((m) => chosenBtn(labelOf(m, target.kind), m === metric, data(target, m, window))),
    )
  }
  rows.push(STAT_WINDOWS.map((w) => chosenBtn(w, w === window, data(target, metric, w))))
  return rows
}

/** A name a chart was asked for, as one of the things it can mean. */
type Candidate = { target: Target; label: string; verified: boolean }

/** `price` of a collection is its floor, and `floor` of a token its price. */
function metricFor(kind: Target["kind"], metric: Metric | null): Metric {
  if (kind === "nft" && metric === "price") return "floor"
  if (kind === "token" && metric === "floor") return "price"
  if (kind === "overview") return "volume"
  return metric ?? METRICS[kind][0]!
}
const has = (kind: Target["kind"], metric: Metric | null) =>
  metric === null || METRICS[kind].includes(metricFor(kind, metric))

const platformNamed = (name: string): LaunchpadKey | undefined =>
  (Object.keys(LAUNCHPADS) as LaunchpadKey[]).find(
    (k) => normalise(k) === normalise(name) || normalise(LAUNCHPADS[k].name) === normalise(name),
  )

/** Everything `name` can mean: a platform, collections and tokens. */
async function resolve(
  deps: BotDeps,
  name: string,
): Promise<{ found: Candidate[]; unavailable: boolean }> {
  const low = name.toLowerCase()
  const one = (target: Target) => ({
    found: [{ target, label: name, verified: false }],
    unavailable: false,
  })
  if (low === "tokens") return one({ kind: "tokens" })
  if (low === "nfts") return one({ kind: "nfts" })
  const state = deps.nft?.()
  const address = findAddress(name)
  if (address) {
    if (await launchOf(deps.sql, address)) return one({ kind: "token", address })
    return one({ kind: state?.get(address) ? "nft" : "token", address })
  }
  const found: Candidate[] = []
  const key = platformNamed(name)
  if (key)
    found.push({
      target: { kind: "platform", key },
      label: `${LAUNCHPADS[key].name} · platform`,
      verified: false,
    })
  if (state && !name.startsWith("$")) {
    const match = matchCollection(state, name)
    const contracts =
      match.kind === "one" ? [match.contract] : match.kind === "pick" ? match.contracts : []
    const verified = new Set(await verifiedAddresses(deps.sql, "nft"))
    for (const c of contracts) {
      found.push({
        target: { kind: "nft", address: c },
        label: `${collectionLabel(state.get(c), c)} · NFTs`,
        verified: verified.has(c),
      })
    }
  }
  const { hits, unavailable } = await searchTokens(deps.sql, deps.dex, name)
  const verified = new Set(await verifiedAddresses(deps.sql, "token"))
  for (const h of hits) {
    const called = clean(h.ticker, 20) || clean(h.name, 20)
    found.push({
      target: { kind: "token", address: h.token },
      label: `$${called} · ${shortAddress(h.token)}`,
      verified: verified.has(h.token),
    })
  }
  return { found, unavailable }
}

export function registerStats(bot: Bot, deps: BotDeps): void {
  const history = deps.ethHistory ?? createEthHistory({ log: deps.log })
  const nowMs = () => (deps.now ? deps.now() * 1000 : Date.now())
  const ctxNow = (): Ctx => ({
    deps,
    history,
    run: runner(deps.sql),
    now: Math.floor(nowMs() / 1000),
  })

  const cache = new Map<string, Ready>()
  const building = new Map<string, Promise<Made>>()
  let running = 0
  const queue: (() => void)[] = []
  async function slot<T>(work: () => Promise<T>): Promise<T> {
    if (running >= CONCURRENT) await new Promise<void>((r) => queue.push(r))
    else running++
    try {
      return await work()
    } finally {
      // The place goes straight to the next in line.
      const next = queue.shift()
      if (next) next()
      else running--
    }
  }

  const keyOf = (t: Target, metric: Metric, window: StatWindow) =>
    encodeButton({ asker: 0, target: t, metric, window })
  const cached = (key: string) => {
    for (const [k, v] of cache) if (nowMs() - v.at >= KEEP_MS) cache.delete(k)
    return cache.get(key)
  }
  /** The chart from the cache, from a build already under way, or from a new one. */
  function chart(target: Target, metric: Metric, window: StatWindow): Promise<Made> {
    const key = keyOf(target, metric, window)
    const have = cached(key)
    if (have) return Promise.resolve(have)
    let made = building.get(key)
    if (!made) {
      made = slot(async (): Promise<Made> => {
        const answer = await buildAnswer(ctxNow(), target, metric, window)
        if ("text" in answer) return answer
        const ready = { at: nowMs(), ...answer }
        cache.set(key, ready)
        return ready
      }).finally(() => building.delete(key))
      building.set(key, made)
    }
    return made
  }

  /** The newest request of each message, so an earlier, slower one does not replace its chart. */
  const latest = new Map<string, number>()
  let requests = 0
  const claim = (s: Slot) => {
    const id = ++requests
    latest.set(`${s.chat}:${s.message}`, id)
    return () => latest.get(`${s.chat}:${s.message}`) === id
  }

  async function edit(api: Context["api"], s: Slot, text: string, keyboard: Kb) {
    const reply_markup = { inline_keyboard: keyboard }
    try {
      if (s.photo)
        await api.editMessageCaption(s.chat, s.message, {
          caption: text,
          parse_mode: "HTML",
          reply_markup,
        })
      else
        await api.editMessageText(s.chat, s.message, text, {
          parse_mode: "HTML",
          reply_markup,
          link_preview_options: { is_disabled: true },
        })
    } catch (err) {
      if (classify(err).kind !== "not_modified")
        deps.log("warn", "stats message not edited", { error: String(err) })
    }
  }

  /** Puts the chart into the message, then returns. Never rejects. */
  async function fill(
    api: Context["api"],
    s: Slot,
    asker: number,
    target: Target,
    metric: Metric,
    window: StatWindow,
  ): Promise<void> {
    const current = claim(s)
    try {
      const made = await chart(target, metric, window)
      if (!current()) return
      if ("text" in made) return await edit(api, s, made.text, s.keyboard)
      const keyboard = statsKeyboard(asker, target, metric, window, made.metrics)
      const send = (media: string | InputFile) =>
        api.editMessageMedia(
          s.chat,
          s.message,
          { type: "photo", media, caption: made.caption, parse_mode: "HTML" },
          { reply_markup: { inline_keyboard: keyboard } },
        )
      try {
        const sent = await send(made.fileId ?? new InputFile(made.png, "stats.png"))
        if (sent !== true && "photo" in sent) made.fileId = sent.photo?.at(-1)?.file_id
      } catch (err) {
        const kind = classify(err).kind
        // A chat that allows no photos still gets the figures.
        if (kind === "rights") await edit(api, s, made.caption, keyboard)
        else if (kind !== "not_modified") throw err
      }
    } catch (err) {
      // A source that did not answer is expected now and then; anything else is a fault.
      const expected = err instanceof SourceError
      deps.log(expected ? "warn" : "error", "stats chart failed", { error: String(err) })
      if (!expected) deps.report(err)
      if (current())
        await edit(
          api,
          s,
          failed(err instanceof SourceError ? err.message : "the data"),
          s.keyboard,
        )
    }
  }

  /** Finds what the name means and fills the placeholder: with a chart, a pick list or a sentence. */
  async function answer(
    ctx: Context,
    s: Slot,
    asker: number,
    query: { name: string | null; metric: Metric | null; window: StatWindow },
  ): Promise<void> {
    const { name, metric, window } = query
    const go = (target: Target) =>
      fill(ctx.api, s, asker, target, metricFor(target.kind, metric), window)
    if (name === null) return go({ kind: "overview" })
    const { found, unavailable } = await resolve(deps, name)
    const fitting = found.filter((c) => has(c.target.kind, metric))
    const choices = (fitting.length > 0 ? fitting : found).slice(0, PICKS)
    if (choices.length === 1) return go(choices[0]!.target)
    if (choices.length > 1) {
      const tokens = choices.flatMap((c) => (c.target.kind === "token" ? [c.target.address] : []))
      return whenChecked(deps, tokens, async (dangerous) => {
        const rows: PickRow[] = choices.map((c) => {
          const flagged = c.target.kind === "token" && dangerous.has(c.target.address)
          return {
            label: (mark) => `${flagged ? DANGER_PICK_MARK : ""}${c.label}${mark}`,
            data: encodeButton({
              asker,
              target: c.target,
              metric: metricFor(c.target.kind, metric),
              window,
            }),
            verified: c.verified,
          }
        })
        await withBadges(rows, (kb) =>
          ctx.api.editMessageText(s.chat, s.message, `Which ${escapeHtml(name)}?`, {
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: kb },
          }),
        )
      })
    }
    // The last word may be a chart that does not exist.
    const words = name.split(" ")
    if (metric === null && words.length > 1) {
      const head = await resolve(deps, words.slice(0, -1).join(" "))
      if (head.found.length > 0) {
        const charts = METRICS[head.found[0]!.target.kind].join(", ")
        return edit(
          ctx.api,
          s,
          `There is no ${escapeHtml(words.at(-1)!)} chart. Try: ${charts}.`,
          [],
        )
      }
    }
    await edit(
      ctx.api,
      s,
      unavailable ? LOOKUP_UNAVAILABLE : `Nothing on Ink is called ${escapeHtml(name)}.`,
      [],
    )
  }

  bot.command("stats", async (ctx) => {
    const query = parseStats(ctx.match)
    const thread = threadOf(ctx)
    if (query.error) {
      await ctx.reply(BAD_TIME, { message_thread_id: thread })
      return
    }
    const sent = await ctx.reply(GATHERING, { message_thread_id: thread })
    const s = { chat: ctx.chat.id, message: sent.message_id, photo: false, keyboard: [] }
    // Updates are handled one at a time and a chart takes seconds, so the handler does not wait for it.
    void answer(ctx, s, ctx.from?.id ?? 0, query).catch(async (err) => {
      deps.log("error", "stats chart failed", { error: String(err) })
      deps.report(err)
      await edit(ctx.api, s, failed("the data"), [])
    })
  })

  bot.callbackQuery(/^st:/, async (ctx) => {
    const tap = decodeButton(ctx.callbackQuery.data)
    const message = ctx.callbackQuery.message
    if (!tap || !message) {
      await ctx.answerCallbackQuery().catch(() => {})
      return
    }
    if (message.chat.type !== "private" && ctx.from.id !== tap.asker) {
      await ctx.answerCallbackQuery({ text: NOT_YOURS, show_alert: true })
      return
    }
    const key = keyOf(tap.target, tap.metric, tap.window)
    void ctx.answerCallbackQuery(cached(key) ? {} : { text: GATHERING }).catch(() => {})
    const s = {
      chat: message.chat.id,
      message: message.message_id,
      photo: "photo" in message && !!message.photo,
      keyboard: ("reply_markup" in message && message.reply_markup?.inline_keyboard) || [],
    }
    void fill(ctx.api, s, tap.asker, tap.target, tap.metric, tap.window)
  })
}
