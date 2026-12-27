# 0042. Warning on copies of verified names

Date: 2026-12-27
Status: Accepted

## Context

A token or collection can be created with the name and ticker of a verified one. Its alerts and search results looked like any other, and it could rank above the verified token by volume.

## Decision

- `bot.verified` also holds a name and a ticker. `/verify` and `/live` save them. At startup MAKO fills rows without a name from the launch, the collection or DexScreener, without delaying the start.
- A token or collection is a copy when its name equals a verified name, or its ticker a verified ticker, ignoring case and surrounding spaces, and its own address is not verified. A token and collection that the indexer pairs as one project are not copies of each other.
- Token and NFT alerts, `/t`, `/nft` and item cards carry `⚠ SAME NAME AS` or `⚠ SAME TICKER AS` with the verified name, kind and short address, above `CA` with the other warnings. It replaces a card's own `⚠ SAME` row about that address.
- The name and the address link to the verified entry's card in the bot: `?start=t_<address>` for a token, `?start=n_<contract>` for a collection.
- The grouped NEW TOKENS card shows the badge after a verified token's ticker. Pick lists put verified entries first with the badge as their button icon, which Telegram draws before the label; ✔️ is hard to see on dark buttons. Telegram accepts custom emoji on buttons only from some bots, so a refused list is sent again with ✔️ after the name.
- Lists do not mark copies.
- The lookup runs when a card is rendered for sending. A failed lookup sends the card or list unmarked.

## Consequences

- A look-alike spelled differently, for example with a digit in place of a letter, is not reported.
- A verified address whose name cannot be read has no warning on its copies until a later start or `/verify` saves it.
- A collection saved by `/verify` or filled at startup has no ticker.
- The list rule in [ADR 0038](0038-verified-badge.md) is replaced by this one.
