import { escapeHtml, usd } from "../format"

/**
 * Copy for the Watch, Mute and Remind me buttons, one function each, shared by tokens and NFTs. `name` is a token's `$TICKER` or a collection's cleaned name.
 * `popup.*` is plain text (a callback answer); `dm.*` is HTML for a message.
 */
export const popup = {
  watch: (name: string) => `Watching ${name}. I'll send you its alerts.`,
  alreadyWatching: (name: string) => `You're already watching ${name}.`,
  stop: (name: string) => `Stopped watching ${name}. It can still appear in your feeds.`,
  remind: () => "Reminder set. I'll message you 15 mins before each mint stage.",
  remindAuction: () => "Reminder set. I'll message you 1 hour before the auction ends.",
  unremind: (name: string) => `Reminder removed for ${name}.`,
  mute: (name: string) => `Muted ${name}. I won't send you alerts about it.`,
  muteUnwatched: (name: string) => `Muted and unwatched ${name}.`,
  unmute: (name: string) => `Unmuted ${name}.`,
}

export const dm = {
  /** The first line is bold. */
  watching: (name: string, kind: "token" | "nft") =>
    `<b>Watching ${escapeHtml(name)}</b>\nI'll send you alerts for this ${kind === "token" ? "token" : "collection"} to your DMs.`,
  alreadyWatching: (name: string) => `You're already watching ${escapeHtml(name)}.`,
  reminderSet: (name: string) => `Reminder set for ${escapeHtml(name)}.`,
  /** A token on no supported launchpad gets fewer alerts than one on a launchpad. Plain text. */
  watchingDex: (name: string) =>
    `Watching ${name}. I'll message you when it pumps or reaches a market cap you set with /watch.`,
  groupWatchingDex: (name: string) =>
    `Watching ${name}. I'll post here when it pumps or reaches a market cap you set with /watch.`,
  /** An admin's /watch in a group. */
  groupWatching: (name: string) =>
    `Watching ${escapeHtml(name)}. I'll send its alerts to this group.`,
}

export const NOT_FOUND =
  "I couldn't find a token or NFT with that name or address. Please confirm you have the right details and try again."

export const LOOKUP_UNAVAILABLE = "I can't look that token up right now. Try again in a minute."
export const WATCH_LIMIT = "Watch limit reached."
export const WATCH_USAGE =
  "Send /watch followed by a token address, $TICKER or name, or an NFT collection."

/** `/watch <token> <amount>`. `name` is the token's name, plain text. Amounts are in USD. */
export const TARGET_SET = (name: string, target: number, now: number) =>
  target >= now
    ? `Watching ${name}. I'll alert you when its market cap reaches ${usd(target)} (now ${usd(now)}).`
    : `Watching ${name}. I'll alert you when its market cap drops to ${usd(target)} (now ${usd(now)}).`
export const TARGET_REPLACED = (name: string, target: number, old: number, now: number) =>
  `${name}'s target is now ${usd(target)}, replacing ${usd(old)} (now ${usd(now)}).`
export const TARGET_NO_PRICE = (name: string) =>
  `I can't set a target for ${name} right now because I don't have a current price for it. Try again in a few minutes.`
export const TARGET_BAD_AMOUNT =
  "I couldn't read that amount. Try something like /watch $GOBLO 500k, 1.5m or $500000."
export const TARGET_TOKENS_ONLY =
  "Market cap alerts are for tokens only. To watch this collection, send /watch with its name alone."
/** The pick list's heading when its entries carry 24-hour volumes. */
export const TARGET_PICK_RANKED = (called: string) =>
  `More than one token is called ${called}, ranked by 24h volume. Which one?`
/** HyperBloom's own label for each verdict of its token check. A verdict without one is "Dangerous". */
const DANGER_LABELS = new Map([
  ["honeypot", "Honeypot"],
  ["trap", "Honeypot"],
  ["taken", "Can be taken"],
  ["ring", "Rug ring"],
  ["staged", "Fake volume"],
  ["fake", "Fake balance"],
  ["farm", "Volume farm"],
])
export const dangerLabel = (verdict: string): string => DANGER_LABELS.get(verdict) ?? "Dangerous"
/** HyperBloom's page that explains its token check. */
const DANGER_DOCS_URL = "https://docs.hyb.ag/trading/token-check"
/** The verdicts of a token that is not dangerous and still has a card line. */
const MILD_LINES = new Map([
  ["launch", "<b>Launch tax:</b> Buying is expensive for now."],
  ["early", "<b>Early sell cost:</b> Selling right away costs a lot."],
  ["costly", "<b>High trading cost:</b> A test trade lost over 15%."],
  ["pool", "<b>Pool problem:</b> Some sales may pay nothing."],
])
/**
 * How long after HyperBloom's test these lines still go on a new or refreshed card (ADR 0051). A token is rarely
 * tested again, and both findings describe a token that has just launched.
 */
const LINE_LIFETIME = new Map([
  ["launch", 3_600_000],
  ["early", 24 * 3_600_000],
])
/** `checkLine` for a card sent or refreshed at `now`: null once the line's age limit has passed. */
export function checkLineAt(
  a: { dangerous: boolean | null; verdict: string; testedAt?: number },
  now: number,
): string | null {
  const limit = a.dangerous === true ? undefined : LINE_LIFETIME.get(a.verdict)
  if (limit !== undefined && (a.testedAt === undefined || now - a.testedAt >= limit)) return null
  return checkLine(a)
}
/** The card line for HyperBloom's answer about a token, or null when the answer has none. */
export function checkLine(a: { dangerous: boolean | null; verdict: string }): string | null {
  const link = `<a href="${DANGER_DOCS_URL}">HyperBloom</a>`
  if (a.dangerous === true)
    return `🚨 <b>WARNING:</b> This token was flagged as <b>${dangerLabel(a.verdict)}</b> by ${link}.`
  const mild = a.dangerous === false ? MILD_LINES.get(a.verdict) : undefined
  return mild ? `⚠️ ${mild} Checked by ${link}.` : null
}
/** Before a dangerous token's name on a pick list button. */
export const DANGER_PICK_MARK = "🚨 "
/** `called` is `$TICKER`, or the name as typed. */
export const TARGET_PICK = (called: string) => `More than one token is called ${called}. Which one?`
/** The pick list's heading when it lists a verified token. */
export const TARGET_PICK_VERIFIED = (called: string) =>
  `More than one token is called ${called}, verified first, then by 24h volume. Which one?`
