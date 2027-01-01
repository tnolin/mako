# 0049. One listing alert per NFT

Date: 2027-01-01
Status: Accepted
Supersedes: the listing alert limit of 0013

## Context

Some sellers relist the same NFT every few minutes at slightly different prices, and each new price produced another UNDER FLOOR or RARE LISTING alert. The limit of 3 listing alerts per collection per hour did not stop the repeats, and it could drop the alert for a different NFT listed in the same hour.

## Decision

For UNDER FLOOR and RARE LISTING together, in each chat:

- An NFT (contract and token id) alerts once every 24 hours.
- Within the 24 hours it alerts again only at a price at least 10% below the price of its latest alert in that chat.
- The number of different NFTs alerting per collection is not limited by this rule. ADR 0050 limits UNDER FLOOR during a flood.

The token id and price are read from the delivery's dedupe key, `list:<contract>:<tokenId>:<priceWei>`, so no schema change is needed.

## Consequences

- A relisted NFT alerts again only on a real price drop or a day later.
- A collection with many different NFTs listed at once sends an alert for each; the sender's per-chat throttles still apply.
