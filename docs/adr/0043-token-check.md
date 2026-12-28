# 0043. Token check before PUMPING

Date: 2026-12-28
Status: Accepted

## Context

PUMPING is sent for any token whose price rises, including tokens that cannot be sold or that can be taken out of a wallet. HyperBloom's [token check](https://docs.hyperbloom.xyz/api-reference/token-check.md) answers `isDangerous` as `true`, `false` or `null` (not known) for a token on Ink. A key can ask 300 times a minute.

## Decision

- Before a PUMPING alert is sent, the sender asks for its token. No other alert type is checked.

| Answer | PUMPING alert |
| --- | --- |
| `isDangerous: true` | Not sent |
| `isDangerous: false` | Sent |
| `null` or no answer, launchpad token | Sent |
| `null` or no answer, token with no launch event | Held and asked again every 30 seconds, dropped when the alert's 3 minutes end |

- Verified tokens, and chats that watch the token, always get the alert and need no request.
- The check runs when the sender reads the queue, not in the poller. The sender never waits for a request: it takes only the PUMPING rows that have an answer and sends everything else as usual.
- A request has a 3 second limit. One request per token serves every chat. A `true` or `false` answer is kept in memory for 10 minutes, a `null` one for 30 seconds. While requests fail, the last `true` or `false` answer is used.
- MAKO sends at most 190 requests a minute. Past that, a token counts as unanswered.
- A dropped alert is `skipped` with `token check: <verdict>` in `error`. It does not count toward the high volume summary or the hourly PUMPING limit. 30 minutes of failed requests are reported once.
- Only the token address is sent. Without `HYPERBLOOM_API_KEY` the check is off.

## Consequences

- A PUMPING alert can be delayed by up to 3 seconds for the first request about its token.
- Launchpad tokens are still alerted during an outage. Tokens with no launch event are not, unless a recent answer is in memory.
- A safe answer can be up to 10 minutes old, or older during an outage.
- The answers are lost at a restart.
- A bonded token's PUMPING that is dropped still counts for its once-per-rise limit (ADR 0021).
