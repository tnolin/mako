# 0042. Warning on copies of verified names

Date: 2026-12-27
Status: Accepted

## Context

A token or collection can be created with the name and ticker of a verified one. Its alerts and search results looked like any other, and it could rank above the verified token by volume.

## Decision

- `bot.verified` also holds a name and a ticker. `/verify` and `/live` save them. At startup MAKO fills rows without a name from the launch, the collection or DexScreener, without delaying the start.
- A token or collection is a copy when its name equals a verified name, or its ticker a verified ticker, ignoring case and surrounding spaces, and its own address is not verified. A token and collection that the indexer pairs as one project are not copies of each other.
- Token and NFT alerts, `/t` and `/nft` cards carry `⚠ SAME NAME AS` or `⚠ SAME TICKER AS` with the verified name, kind and short address. It replaces a card's own `⚠ SAME` row about that address.
- The grouped NEW TOKENS card and the pick lists mark a copy with ⚠ and a verified entry with the badge. Pick lists put verified entries first. On a button the badge is the button's icon, or ✔️ in the label when Telegram refuses the icon.
- The lookup runs when a card is rendered for sending. A failed lookup sends the card or list unmarked.

## Consequences

- A look-alike spelled differently, for example with a digit in place of a letter, is not reported.
- A verified address whose name cannot be read has no warning on its copies until a later start or `/verify` saves it.
- A collection saved by `/verify` or filled at startup has no ticker.
- The list rule in [ADR 0038](0038-verified-badge.md) is replaced by this one.
