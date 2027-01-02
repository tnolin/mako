# 0052. Verified tokens and collections first

Date: 2027-01-03
Status: Accepted
Amends: 0033, 0038, 0047

## Context

- A name or ticker search listed a verified token or collection beside its copies and asked which was meant.
- The badge did not change how the indexer's verdict was read, so a verified collection marked `filtered` stayed out of feed alerts, lists and name matches.
- Gainers and Losers took a token's price change from its highest-volume pool, even one that traded in only a few hours and was priced far from the market.

## Decision

Lookups by name or ticker (`/t`, `/watch`, `/stats`, `/nft`):

| Verified matches of one kind | Result |
| --- | --- |
| One | It opens |
| Two or more | The list shows only those |
| None | Every match is listed |

- The matches are those the search already finds, partial collection names included.
- A contract address or OpenSea link opens what was sent, with the same-name warning on a copy.
- Where a name can mean a token or a collection, `/stats` still asks. `/t` and `/watch` take the collection of that exact name, unless only the token is verified.

Verdict:

- A collection in `bot.verified` counts as `real` and is never `filtered`: in feed alerts, mint lists, `/stats` rankings, name matches and shared-link warnings. The page and structure gates of UPCOMING MINT still apply.
- The set is read again before each update and each batch of events, so `/verify` and `/unverify` apply without a restart.
- Verifying sends nothing by itself. A verified collection never gets the catch-up alerts of a verdict turning `real`, as it already counted as `real`.

Movers:

- The price change comes from the token's highest-volume pool among those that traded in at least 24 different hours of the period, or 6 for 24h. A token with no such pool is left out. The volume minimum still counts all of the token's pools.

## Consequences

- A copy of a verified name is reached only by its address or link.
- A partial name that matches a verified collection opens it, even when an unverified collection has that exact name.
- A `/t` or `/watch` of an unverified collection's name asks DexScreener, to find a verified token of that name.
- A token whose trading is spread over pools that each trade in few hours is not ranked as a gainer or loser.
