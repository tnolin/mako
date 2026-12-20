# 0032. Sentry duplicate launches

Date: 2026-12-20
Status: Accepted

## Context

Sentry launches include many copied names (about 450 tokens are named BOINK) and creators who launch the same token again within minutes. ADR 0029's limit of 10 earlier Sentry launches per creator lets these through, and ADR 0031 warns about a copied name without blocking it.

## Decision

A Sentry launch sends no NEW TOKEN when any of these is true:

| Rule | Condition |
| - | - |
| Copied name | 10 or more earlier tokens on any launchpad have the same name. |
| Rapid launches | It is the creator's 3rd or later Sentry launch within 24 hours, by block time. |
| Relaunch | The creator launched an earlier token, on any launchpad, with the same name or ticker. |

- Names and tickers ignore case and outer spaces. An empty name or ticker matches nothing.
- The limit of ADR 0029 stays.
- As in ADR 0029, only NEW TOKEN is affected, and these launches are left out of flood detection and NEW TOKENS cards.
- Other launchpads keep their rules.
- One query (`duplicateLaunches`) applies the rules to a single launch and to the launches flood detection reads.

## Consequences

- Of the 194 Sentry launches that passed ADR 0029's limit in the 14 days to 2026-12-20 07:30 UTC, 111 are announced.
- A new wallet with a new name is still announced.
- A card's name warning reaches at most 9 earlier tokens.
- The query reads every launch's name. It takes under 50 ms at about 7,000 launches.
