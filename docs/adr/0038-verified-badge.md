# 0038. Verified badge

Date: 2026-12-23
Status: Accepted

## Context

Anyone can launch a token or a collection with the name of an established one. A card needs a mark that says an address is the established one, and a creator must not be able to copy it.

## Decision

- `bot.verified` holds `(kind, address)` pairs, `kind` being `token` or `nft`. A migration seeds established tokens and collections. `/live` adds the addresses it confirms, and removes an address that a correction replaces.
- The operator adds and removes addresses with `/verify` and `/unverify`. The kind is `nft` for a collection MAKO has loaded from the indexer's events, else `token`. `/unverify` removes the address under both kinds.
- The badge is a custom emoji with ✔️ as its fallback. It follows the ticker on token cards and the name on NFT cards, where it takes the place of OpenSea's ✓.
- The lookup runs when a card is rendered for sending, so a change applies to cards already queued. A failed lookup sends the card without the badge.
- Check-like characters (✓ ✔ ☑ ✅ √ 🗸 🗹, with U+FE0F) are removed from all creator-written text.

## Consequences

- A name that contains one of these characters for another reason, such as √, is shown without it.
- Lists, such as the grouped NEW TOKENS message, do not show the badge.
- A card already sent keeps the badge it was sent with until it is edited or refreshed.
