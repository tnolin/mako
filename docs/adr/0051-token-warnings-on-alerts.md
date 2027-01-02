# 0051. HyperBloom warnings on token alerts

Date: 2027-01-02
Status: Accepted
Amends: 0043, 0046

## Context

HyperBloom's token check reports tokens that cannot be sold, and milder trading problems. Its result showed on lookup cards only, and PUMPING used it to drop alerts. The other token alerts said nothing about it.

## Decision

- BIG BUY/SELL, DEV SELL, BONDING, BONDED, MCAP TARGET, PUMPING and lookup cards carry one line above `CA`, before a same-name warning. "HyperBloom" links to its explanation of the token check.

| Answer | Line | First button |
| --- | --- | --- |
| `isDangerous: true` | `🚨 WARNING: This token was flagged as <label> by HyperBloom.` | Chart |
| `isDangerous: false`, `launch` | `⚠️ Launch tax: Buying is expensive for now. Checked by HyperBloom.` | Unchanged |
| `isDangerous: false`, `early` | `⚠️ Early sell cost: Selling right away costs a lot. Checked by HyperBloom.` | Unchanged |
| `isDangerous: false`, `costly` | `⚠️ High trading cost: A test trade lost over 15%. Checked by HyperBloom.` | Unchanged |
| `isDangerous: false`, `pool` | `⚠️ Pool problem: Some sales may pay nothing. Checked by HyperBloom.` | Unchanged |
| Any other, or none | None | Unchanged |

- HyperBloom rarely tests a token again, so two lines have an age limit, counted from `sellTest.testedAt` to the moment a card is sent or refreshed. Hookit's launch tax lasts an hour at most.

| Line | Shown while the test is |
| --- | --- |
| `launch` | Under 1 hour old |
| `early` | Under 24 hours old |

- Past its limit, or without a `testedAt`, there is no line. `costly`, `pool` and dangerous verdicts have no limit. An alert already sent keeps its line when it is edited.
- The labels `Fake balance` (`fake`) and `Volume farm` (`farm`) are added to those of ADR 0046, in pick lists and `/stats` too.
- A dangerous token's Chart button opens HyperBloom, also in a chat whose links open launchpads (ADR 0048). It replaces ADR 0046's card without a Trade or Chart button. A token on a launchpad HyperBloom cannot trade still opens that launchpad.
- The PUMPING rules of ADR 0043 stay. A chat that watches a token gets its PUMPING alert with the line.
- NEW TOKEN, NFT alerts and verified tokens are not checked. A token with a hand-kept warning (ADR 0039) shows that warning only.
- The sender asks when the alert is queued to be sent, and an alert waits at most 3.5 seconds for the answer. Then it goes out without a line. The wait does not hold other alerts, and an alert whose window ends during it is still sent.
- The answer that produced a line is stored on the delivery's card, so a later edit keeps the line and the button, also after a restart.

## Consequences

- A token alert can be delayed by up to 3.5 seconds for the first request about its token.
- All token alerts and lookups share the limit of 190 requests a minute. Past it, alerts go out without a line, and PUMPING alerts of tokens with no launch event wait as in ADR 0043.
- A line reflects the answer at the time the alert was sent.
- An alert without a line is not known to be safe.
