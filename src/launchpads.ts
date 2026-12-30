export type Launchpad = {
  name: string
  tradeUrl: (ca: string) => string
  /** Query parameter and env var of the launchpad's referral code; null for a launchpad without a referral program. */
  refParam: string | null
  refEnv: string | null
  /** The page that tags a visitor with a referral code, or the launchpad home without one. */
  referralUrl: (code?: string) => string
  /** A token's links arrive in a `launchpad.details` event after its launch. */
  linksAfterLaunch?: true
  /** Every Trade button of its tokens opens the launchpad, not only marked links. */
  tradesOnLaunchpad?: true
}

/** How long after its launch an alert may wait for its token's links, where they arrive after the launch. */
export const LINK_HOLD_S = 60

// Chimera has no public token page, so every token opens the home page.
const CHIMERA_HOME = "https://www.chimeras.ink/"

/** Every launchpad name in user-facing text comes from here. */
export const LAUNCHPADS = {
  inkypump: {
    name: "InkyPump",
    tradeUrl: (ca: string) => `https://inkypump.com/ink/trade/${ca}`,
    refParam: "ref",
    refEnv: "INKYPUMP_REF_CODE",
    referralUrl: (code) =>
      code
        ? `https://inkypump.com/ink/join/${encodeURIComponent(code)}`
        : "https://inkypump.com/ink",
    tradesOnLaunchpad: true,
  },
  inkfun: {
    name: "ink.fun",
    tradeUrl: (ca: string) => `https://ink.fun/token/57073/${ca}`,
    refParam: null,
    refEnv: null,
    referralUrl: () => "https://ink.fun",
    tradesOnLaunchpad: true,
  },
  tsunami: {
    name: "Tsunami",
    tradeUrl: (ca: string) => `https://tsunami.trade/t/${ca}`,
    refParam: null,
    refEnv: null,
    referralUrl: () => "https://tsunami.trade",
  },
  hookit: {
    name: "Hookit",
    tradeUrl: (ca: string) => `https://www.hookit.fun/token/${ca}`,
    refParam: null,
    refEnv: null,
    referralUrl: () => "https://www.hookit.fun",
  },
  chimera: {
    name: "Chimera",
    tradeUrl: () => CHIMERA_HOME,
    refParam: null,
    refEnv: null,
    referralUrl: () => CHIMERA_HOME,
  },
  sentrylauncher: {
    name: "Sentry",
    tradeUrl: (ca: string) => `https://www.sentry.trading/tokens?chain=ink&token=${ca}`,
    refParam: null,
    refEnv: null,
    referralUrl: () => "https://www.sentry.trading",
    linksAfterLaunch: true,
  },
} satisfies Record<string, Launchpad>

export type LaunchpadKey = keyof typeof LAUNCHPADS

/** Sentry (sentry.trading). The key `sentry` is not used: in this code it means the error monitor. */
export const SENTRY = "sentrylauncher" satisfies LaunchpadKey

/**
 * Each token's launchpad key, held in memory so the Trade redirect never reads the database. Loaded once at start
 * and kept current by the poller from the launches it reads.
 * shortcut: one entry per launched token for the life of the process. Past a few hundred thousand tokens, keep
 * only recently traded ones and resolve the rest with a cached lookup.
 */
export class TokenLaunchpads {
  private readonly byToken: Map<string, string>
  constructor(entries: Iterable<readonly [string, string]> = []) {
    this.byToken = new Map(entries)
  }
  set(token: string, key: string): void {
    this.byToken.set(token, key)
  }
  get(token: string): string | undefined {
    return this.byToken.get(token)
  }
}

// shortcut: a launchpad whose events arrive before its entry exists is labelled InkyPump, the first entry.
// Upgrade path: add the entry before the launchpad's events are indexed, or treat an unknown key as an error.
export function launchpadOf(key: string, list: Record<string, Launchpad> = LAUNCHPADS): Launchpad {
  return list[key] ?? Object.values(list)[0]!
}

export function tradeLink(
  key: string,
  ca: string,
  env: Record<string, string | undefined> = process.env,
  list: Record<string, Launchpad> = LAUNCHPADS,
): string {
  const lp = launchpadOf(key, list)
  const url = new URL(lp.tradeUrl(ca))
  const code = lp.refEnv ? env[lp.refEnv] : undefined
  if (code && lp.refParam) url.searchParams.set(lp.refParam, code)
  return url.href
}

/** The key and name of a card for a token that is on no supported launchpad. */
export const DEXSCREENER = "dexscreener"

const HYPERBLOOM = {
  refParam: "ref",
  refEnv: "HYPERBLOOM_REF_CODE",
  referralUrl: () => "https://www.hyb.ag",
}

export const hyperBloomUrl = (
  ca: string,
  env: Record<string, string | undefined> = process.env,
): string => withReferral(`${HYPERBLOOM.referralUrl()}/token/${ca}`, env)

/**
 * Query parameter that makes the redirect open the launchpad: on the links of NEW TOKEN alerts and go-live cards,
 * whose token has just launched, and in chats set to open launchpads. The redirect reads no database, so the link
 * itself has to carry it.
 */
export const NEW_TOKEN_MARK = "new"

/**
 * The Trade and Chart redirect's target. Marked links, and tokens of a `tradesOnLaunchpad` launchpad, open the
 * token's launchpad; everything else opens HyperBloom. The launchpad comes from the in-memory map, so the redirect
 * never reads the database.
 */
export function tradeTarget(
  launchpads: Pick<TokenLaunchpads, "get">,
  env: Record<string, string | undefined> = process.env,
  list: Record<string, Launchpad> = LAUNCHPADS,
): (ca: string, newToken?: boolean) => string {
  return (ca, newToken = false) => {
    const key = launchpads.get(ca)
    return key && (newToken || list[key]?.tradesOnLaunchpad)
      ? tradeLink(key, ca, env, list)
      : hyperBloomUrl(ca, env)
  }
}

export function referralLink(
  key: string,
  env: Record<string, string | undefined> = process.env,
  list: Record<string, Launchpad> = LAUNCHPADS,
): string {
  const lp = launchpadOf(key, list)
  return lp.referralUrl((lp.refEnv && env[lp.refEnv]) || undefined)
}

/** The link with the referral code added, when it leads to a launchpad or HyperBloom and a code is set; else unchanged. */
export function withReferral(
  link: string,
  env: Record<string, string | undefined> = process.env,
  list: Record<string, Launchpad> = LAUNCHPADS,
): string {
  if (!URL.canParse(link)) return link
  const url = new URL(link)
  const host = (u: string) => new URL(u).hostname.replace(/^www\./, "")
  for (const lp of [...Object.values(list), HYPERBLOOM]) {
    const code = lp.refEnv ? env[lp.refEnv] : undefined
    if (!code || !lp.refParam || host(url.href) !== host(lp.referralUrl())) continue
    url.searchParams.set(lp.refParam, code)
    return url.href
  }
  return link
}

/** "A", "A or B", "A, B or C". */
export function launchpadNames(list: Record<string, Launchpad> = LAUNCHPADS): string {
  const names = Object.values(list).map((l) => l.name)
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`
}
