# 0044. Trade and Chart buttons open HyperBloom

Date: 2026-12-28
Status: Accepted

## Context

Trade opened the token on its launchpad, and Chart opened DexScreener. HyperBloom shows a token's chart, a sell check and the best price across Ink's exchanges on one page.

## Decision

| Button | Opens |
| - | - |
| Trade on a NEW TOKEN alert, and Token on a go-live card | The token's launchpad |
| Trade for an InkyPump or ink.fun token, on any card | The launchpad |
| Every other Trade, and every Chart | `https://www.hyb.ag/token/<address>` |

- The redirect reads no database, so the link on a NEW TOKEN alert and on a go-live card says to open the launchpad: `/t/<address>?d=<delivery>&new=1`. Only the presence of `new` is read; its value never becomes part of a destination.
- `tradesOnLaunchpad` in `src/launchpads.ts` marks the launchpads whose tokens always open there.
- Labels, cards and click logging do not change.

## Consequences

- A button on a message sent before this change has no mark. A NEW TOKEN one for a Tsunami, Hookit or Sentry token opens HyperBloom.
- HyperBloom links carry `?ref=<code>` when `HYPERBLOOM_REF_CODE` is set, on redirects and in announcements, and are plain otherwise. The code is not in the repository.
- A go-live card announces a token that has just launched, so its Token button follows the NEW TOKEN row.
