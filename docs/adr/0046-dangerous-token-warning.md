# 0046. Dangerous token warning on lookups

Date: 2026-12-29
Status: Accepted
Amends: 0043

## Context

ADR 0043 checks a token only before a PUMPING alert. A search by ticker or name ranks unverified tokens by 24h volume (ADR 0033), which is cheap to inflate, so a token that cannot be sold can be listed first and its card says nothing about it. Liquidity does not separate such tokens either.

## Decision

Lookup cards and pick lists use the same check and the same kept answers as PUMPING alerts. Only `isDangerous: true` changes anything.

| Where | A dangerous token |
| --- | --- |
| Lookup card | `🚨 WARNING: This token was flagged as <label> by HyperBloom.` above `CA`, before a same-name warning. The name links to HyperBloom's [explanation of the labels](https://docs.hyb.ag/trading/token-check#the-labels). No Trade or Chart button |
| Pick list | Listed last, by volume among themselves, with `🚨` and the label in place of the volume |

| `verdict` | Label |
| --- | --- |
| `honeypot`, `trap` | Honeypot |
| `taken` | Can be taken |
| `ring` | Rug ring |
| `staged` | Fake volume |
| Any other | Dangerous |

- A token with a hand-kept warning (ADR 0039) shows that warning only.
- Verified tokens are not checked.
- A pick list is chosen as before, at most 8 tokens, and only those are checked.
- When an answer is not in memory, the card or list waits at most 3.5 seconds, past the request's 3 second limit. The handler returns first, so other updates are not held up.
- Without a `true` answer by then (`false`, `null`, a failed request, the request limit, no key), the card and the order are unchanged and say nothing about the check.

## Consequences

- A card or list without a warning is not known to be safe.
- The first lookup of a token can take up to 3.5 seconds longer.
- Lookups and PUMPING alerts share the limit of 190 requests a minute.
- A card or list that is waiting when the bot stops is not sent.
- A dangerous token past the 8th place is not checked, and no token moves up to replace one in the list.
