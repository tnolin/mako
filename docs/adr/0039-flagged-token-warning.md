# 0039. Warning on flagged tokens

Date: 2026-12-25
Status: Accepted

## Context

A token contract can hold a backdoor, for example a `transferFrom` path that moves tokens out of any wallet without an allowance. MAKO sends alerts and cards for any Ink token, so people can reach such a token from MAKO.

## Decision

- `src/warnings.ts` holds the flagged addresses and the warning text of each, as a constant in code.
- Addresses are matched in lowercase. Tickers are never matched.
- A card for a flagged address shows the warning above its rows, below the name and points lines, with a blank line on each side. It has no Trade or Chart button. Watch, Mute, Refresh and Explorer stay.
- Alert cards are rendered when sent, so a listed address also applies to cards already queued.

Flagged tokens:

| Token | Address | Fault |
| --- | --- | --- |
| Inku the Cat (INKU) | `0x48041f42f403dBB5deF3Da39F03f444fdF89C3B2` | A hidden `transferFrom` path lets the deployer move tokens out of any wallet without an allowance, and the deployer has used it |

## Consequences

- Flagging a token takes a code change and a deploy.
- A card already sent keeps its text and buttons until it is edited or refreshed.
- The grouped NEW TOKENS message lists names without warnings. Each name opens the token card, which has the warning.
- The `go.makobot.xyz/t/<address>` redirect is unchanged, so a button on an earlier message still opens the token's page.
