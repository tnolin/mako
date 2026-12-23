# 0036. Names of upcoming launches, and BIG BUY/SELL beside other alerts

Date: 2026-12-23
Status: Accepted

## Context

- Tokens that copy the name of an announced launch are created before the real one, some with its real links.
- One trade can owe a chat two alerts, such as PUMPING and BIG BUY. Sending only the higher priority one leaves a chat that routes them to different topics without the BIG BUY.

## Decision

- While a launch is in `bot.upcoming`, a token or collection is not alerted when one of its names, tickers or symbols contains the launch's name, compared by letters and digits only. The addresses confirmed with `/live` are exempt.
- The check covers trade, pool, NFT, DexScreener, grouped NEW TOKENS and mint reminder alerts. The launches are read once per batch.
- BIG BUY/SELL is sent beside any other alert for the same event, in every chat that accepts it.

## Consequences

- A short launch name also skips unrelated tokens that contain it.
- Look-alike characters outside `a-z` and `0-9` are not matched.
- Removing the launch's row ends the skipping. Alerts skipped in the meantime are not sent later.
