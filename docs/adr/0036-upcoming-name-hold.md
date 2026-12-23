# 0036. Names of upcoming launches, and BIG BUY/SELL beside other alerts

Date: 2026-12-23
Status: Accepted

## Context

- Tokens that copy the name of an announced launch are created before the real one, some with its real links.
- One trade can owe a chat two alerts, such as PUMPING and BIG BUY. Sending only the higher priority one leaves a chat that routes them to different topics without the BIG BUY.

## Decision

- Until a launch in `bot.upcoming` is confirmed with `/live`, a token or collection is not alerted when one of its names, tickers or symbols is the launch's name, compared by letters and digits only. A launch named CAT holds "cat" and "C.A.T", not "CAT BEARS".
- `/live` ends the hold for that launch: matching names alert as usual, whatever their address.
- The check covers trade, pool, NFT, DexScreener, grouped NEW TOKENS and mint reminder alerts. The launches are read once per batch.
- BIG BUY/SELL is sent beside any other alert for the same event, in every chat that accepts it.

## Consequences

- A short launch name also skips unrelated tokens of exactly that name until it is live.
- A copy with a longer name, or one created after `/live`, is alerted.
- Look-alike characters outside `a-z` and `0-9` are not matched.
- `/live`, or removing the launch's row, ends the skipping. Alerts skipped in the meantime are not sent later.
