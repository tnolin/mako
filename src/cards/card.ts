import type { DEXSCREENER, LaunchpadKey } from "../launchpads"
import type { NftAlertCard } from "../nft/card"
import type { Points } from "../points"
import type { AlertKind } from "../settings"

/** Platform-neutral alert (ADR 0002). Text fields are cleaned, not escaped; renderers escape. */
export type Card = {
  alert: AlertKind
  title: string
  ticker: string
  name: string
  launchpad: string
  launchpadKey: LaunchpadKey | typeof DEXSCREENER
  rows: [label: string, value: string][]
  links: { label: "X" | "Telegram" | "Website"; url: string }[]
  /** Lines in bold under the rows, each starting with ⚠. Absent on cards without one. */
  warnings?: string[]
  /** HyperBloom's answer about the token, set when the alert is sent and it has a warning line (ADR 0051). */
  check?: { dangerous: boolean; verdict: string; testedAt?: number }
  /** The points program trading this token earns in. Absent on sell alerts and on cards queued earlier. */
  points?: Points
  token: string
  imageUrl: string | null
  /** Set by BIG BUY/SELL: who traded and in which transaction, for the explorer links under the rows. */
  trade?: { side: "buy" | "sell"; trader: string; txHash: string }
}

/** `on` marks a button in its active state (green). */
export type Button = { text: string; url?: string; data?: string; on?: true }

/** What a delivery row carries in its `card` column. */
export type Payload =
  /**
   * `needsLink` holds an alert until its token's links arrive; without them it is never sent. `released` sends it
   * after its token's pending NEW TOKEN. `rearm` marks a held pool PUMPING, which counts for its once-per-rise
   * when it is released.
   */
  | { type: "card"; card: Card; image: boolean; needsLink?: true; released?: true; rearm?: true }
  | { type: "nftalert"; card: NftAlertCard; image: boolean }
  /** `announce` marks an operator announcement: its message id is kept, and it is pinned in a group when `pin` is set. */
  | { type: "text"; html: string; buttons?: Button[][]; announce?: { pin: boolean } }
  /** A text card with an image: a Telegram file id or a URL. It is sent as text when the image cannot be. */
  | {
      type: "photo"
      html: string
      buttons?: Button[][]
      announce?: { pin: boolean }
      image: { fileId?: string; url?: string }
      /** Sent when Telegram rejects `image`. */
      fallback?: { fileId?: string; url?: string }
    }
  | {
      type: "newtokens"
      /** Launchpad display name. */
      launchpad: string
      /** Oldest first; names and tickers already cleaned. */
      /** `needsLink` as on a card: the entry is dropped unless the token's links arrive before sending. */
      entries: { token: string; name: string; ticker: string; needsLink?: true }[]
    }
