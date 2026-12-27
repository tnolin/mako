# 0041. Known traders' X handles

Date: 2026-12-27
Status: Accepted

## Context

A buy or sell card names a wallet by a shortened address. Some traders have posted their wallets publicly, and their X handle says more about a trade than the address does.

## Decision

- `bot.known_wallets` holds a lowercase wallet address and an X handle. One handle can have several wallets. The list lives only in the database.
- The operator adds and removes rows with `/kol add <@handle> <address>…` and `/kol remove <address|@handle>`. Only wallets their owners have posted publicly are added.
- The lookup runs when a card is rendered for sending, so a change applies to cards already queued. A failed lookup sends the card with addresses only.
- BIG BUY and BIG SELL show the handle and MAKO's verified badge in place of the address. SOLD, BIG SALE and SWEEP show them as the value of the `buyer` and `seller` rows. The label stays monospace and the link follows it, because Telegram allows no link inside monospace text.
- SOLD, BIG SALE and SWEEP cards store the full buyer and seller addresses for the lookup.

## Consequences

- A card already sent keeps what it showed until it is edited or refreshed.
- A wallet without a row is shown as before.
- An NFT card queued without the addresses is sent with addresses only.
