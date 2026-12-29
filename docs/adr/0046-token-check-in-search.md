# 0046. Token check in pick lists and on token cards

Date: 2026-12-29
Status: Accepted

## Context

A search by ticker or name ranks unverified tokens by 24h volume (ADR 0033). Volume is cheap to inflate, so a token that cannot be sold can be listed first. Liquidity does not separate such tokens either. The token check of ADR 0043 reports them, one request per token.

## Decision

- Pick lists (`/t` and `/watch`) list at most 8 tokens, chosen as before. Those with `isDangerous: true` go last among the 8, marked `⚠`, and the heading explains the mark.
- A token card with `isDangerous: true` carries a `⚠ DANGEROUS` line. Its buttons are unchanged.
- Verified tokens are not checked. They stay first.
- Only the 8 listed tokens are checked, so one search makes at most 8 requests.
- A list waits at most 1.5 seconds in total for answers that are not in memory. The requests run side by side.
- A card waits until its token's request has ended, at most 3.5 seconds, so a dangerous token is labelled on its first lookup.
- A token without an answer by then, or with `null`, is ranked and shown as usual. Its request still ends and the answer is kept, so the next list or card uses it.

## Consequences

- A token with no mark is not known to be safe.
- The first search for a ticker can take 1.5 seconds longer, and the first card of a token 3.5 seconds longer. Updates are handled one at a time, so other updates wait behind it.
- Searches, cards and PUMPING alerts share the limit of 190 requests a minute. Past it, a token counts as unanswered.
- A dangerous token beyond the 8th place is not checked, and a token is not moved up into the list to replace a dangerous one.
