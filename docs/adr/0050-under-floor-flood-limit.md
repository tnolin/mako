# 0050. Limit UNDER FLOOR alerts during a flood

Date: 2027-01-01
Status: Accepted

## Context

When holders sell a fresh mint, hundreds of different NFTs of one collection list under the floor within an hour. Each is a different NFT, so the limit of ADR 0049 does not apply. One collection would have produced 2,095 alerts in a chat in two days.

## Decision

For UNDER FLOOR, in each chat and collection:

- The first 10 alerts within an hour are sent.
- While 10 or more were sent in the past hour, another is sent only at a price at least 10% below the lowest price among them.
- RARE LISTING is not limited by this and does not count toward the 10.

A listing also has to pass the per-NFT rule of ADR 0049. The count and prices come from the delivery rows, so no schema change is needed.

## Consequences

- During a flood a chat hears of new low prices only; each further alert lowers the price the next one has to beat.
- A listing that matches both alerts still sends RARE LISTING while UNDER FLOOR is held back.
