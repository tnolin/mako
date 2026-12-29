import { LAUNCHPADS, type LaunchpadKey } from "../launchpads"

export const STAT_WINDOWS = ["24h", "7d", "30d", "90d"] as const
export type StatWindow = (typeof STAT_WINDOWS)[number]

export const TOKEN_METRICS = [
  "price",
  "mcap",
  "volume",
  "liquidity",
  "trades",
  "flow",
  "traders",
  "whales",
  "floor",
  "sales",
  "spread",
  "buyers",
  "top",
  "owners",
  "mints",
  "trending",
  "gainers",
  "losers",
  "launches",
  "bonded",
] as const
export type Metric = (typeof TOKEN_METRICS)[number]

/** The metric's name in messages. `owners` stays the key that buttons carry. */
export const metricName = (m: Metric) => (m === "owners" ? "holders" : m)

export type Target =
  | { kind: "overview" }
  | { kind: "tokens" }
  | { kind: "nfts" }
  | { kind: "platform"; key: LaunchpadKey }
  | { kind: "token"; address: string }
  | { kind: "nft"; address: string }

/** The charts each kind of target has, in button order. The first is its default. */
export const METRICS: Record<Target["kind"], readonly Metric[]> = {
  overview: [],
  tokens: ["volume", "top", "trending", "mcap", "gainers", "losers", "traders", "launches"],
  nfts: ["volume", "trending", "top", "sales", "floor", "buyers", "mints"],
  platform: ["volume", "trades", "traders", "launches", "bonded", "top"],
  token: ["price", "mcap", "volume", "liquidity", "trades", "flow", "traders", "whales"],
  nft: ["floor", "volume", "sales", "spread", "buyers", "top", "owners", "mints"],
}

/** A token with no launch event has volume and prices from its pools, and no wallets or supply. */
export const UNLAUNCHED_METRICS: readonly Metric[] = ["price", "volume", "trades", "flow"]

const ALIASES: Record<string, Metric> = {
  holders: "owners",
  buys: "trades",
  sells: "trades",
  "buys/sells": "trades",
  topsales: "top",
  marketcap: "mcap",
  ...Object.fromEntries(TOKEN_METRICS.map((m) => [m, m])),
}

export type Query =
  | { name: string | null; metric: Metric | null; window: StatWindow; error?: undefined }
  | { error: "time" }

/**
 * `/stats <name> <metric> <time>`: metric and time are optional. A name may hold spaces, so the time and then
 * the metric are read from the end. A single word is always a name.
 */
export function parseStats(text: string): Query {
  const words = text.trim().split(/\s+/).filter(Boolean)
  let window: StatWindow = "30d"
  const last = words.at(-1)?.toLowerCase() ?? ""
  if ((STAT_WINDOWS as readonly string[]).includes(last)) {
    window = last as StatWindow
    words.pop()
  } else if (words.length > 1 && /^\d+[hdwmy]$/.test(last)) {
    return { error: "time" }
  }
  let metric: Metric | null = null
  if (words.length > 2 && words.slice(-2).join(" ").toLowerCase() === "top sales") {
    metric = "top"
    words.splice(-2)
  } else if (words.length > 1) {
    const word = words.at(-1)!.toLowerCase()
    if (Object.hasOwn(ALIASES, word)) {
      metric = ALIASES[word]!
      words.pop()
    }
  }
  return { name: words.join(" ") || null, metric, window }
}

export type Button = { asker: number; target: Target; metric: Metric; window: StatWindow }

function encodeTarget(t: Target): string {
  if (t.kind === "token") return `k${t.address.slice(2)}`
  if (t.kind === "nft") return `c${t.address.slice(2)}`
  if (t.kind === "platform") return `p${t.key}`
  return t.kind[0]!
}

function decodeTarget(s: string): Target | null {
  if (s === "o") return { kind: "overview" }
  if (s === "t") return { kind: "tokens" }
  if (s === "n") return { kind: "nfts" }
  const rest = s.slice(1)
  if (s[0] === "p")
    return Object.hasOwn(LAUNCHPADS, rest) ? { kind: "platform", key: rest as LaunchpadKey } : null
  if (!/^[0-9a-f]{40}$/.test(rest)) return null
  if (s[0] === "k") return { kind: "token", address: `0x${rest}` }
  return s[0] === "c" ? { kind: "nft", address: `0x${rest}` } : null
}

/**
 * Callback data of a /stats button: `st:<asker>:<window>:<metric>:<target>`, the metric as its index in
 * TOKEN_METRICS to fit Telegram's 64 bytes (append new metrics at the end). The asker's id is only compared
 * with the id of the person tapping; it is never stored or logged.
 */
export const encodeButton = (b: Button): string =>
  `st:${b.asker.toString(36)}:${b.window}:${TOKEN_METRICS.indexOf(b.metric)}:${encodeTarget(b.target)}`

export function decodeButton(data: string): Button | null {
  const [tag, asker, window, metric, target] = data.split(":")
  const t = decodeTarget(target ?? "")
  if (tag !== "st" || !t) return null
  if (!(STAT_WINDOWS as readonly string[]).includes(window!)) return null
  const m = TOKEN_METRICS[/^\d+$/.test(metric ?? "") ? Number(metric) : -1]
  if (!m) return null
  return {
    asker: Number.parseInt(asker!, 36),
    target: t,
    metric: m,
    window: window as StatWindow,
  }
}
