# 0047. `/stats` charts

Date: 2026-12-29
Status: Accepted

## Context

People ask what a token, a collection, a launchpad or Ink as a whole did over a period. The indexer holds trade and sale events, hourly totals of every Uniswap v4 pool and daily totals per NFT collection (ink-indexer ADR 0056). A query over 90 days takes seconds, and the bot handles one update at a time.

## Decision

`/stats [name] [chart] [24h|7d|30d|90d]` sends a chart image with its figures as the caption and buttons that change the chart in the same message.

| Source | Used for |
| --- | --- |
| `indexer.events` | Trades of launched tokens, launches, bonds, NFT sales |
| `indexer.v4_pools`, `indexer.v4_pool_hours_all` | Tokens with no launch event, and market-wide token totals |
| `indexer.nft_days` | Mints |
| DexScreener | Names and the current price of tokens with no launch event |
| OpenSea | Floor history and holders of collections, from the shared request budget |
| Kraken OHLC | Past ETH/USD, by day and hour |

- Amounts are shown in dollars. A quote currency other than ETH or a stablecoin is priced from its own v4 pools. Without a price, one token's amounts are shown in its quote currency; totals and rankings leave them out and say so. Without ETH/USD history, amounts are shown in ETH.
- A daily bar is one UTC day, and 7, 30 and 90 days end with today so far. 24 hours is shown by the hour.
- The charts of a token or a collection that first traded or sold inside the period start on that day, and Mints at the first mint. Rankings, launchpads and Ink as a whole cover the whole period. A token with no launch is new only when its earliest pool was also created inside the period, since stored pool hours can begin long after it first traded. Charts of counted things draw lines at whole numbers only. A collection keeps the whole period when its kind is still undecided, when the indexer marks it `legacy` (it minted before the stored history) or holds no record of it, and Mints does too when an earlier day has no mint count.
- On the image, a price with three or more zeros after the point counts them in a small digit, and the warning of a flagged token is in the text only.
- Up to 7 days, every day is dated under its bar. The money flow chart shows the net alone above its bars; money in and out are in the text. A collection's wallets are called holders.
- The command replies `Gathering data…` and returns. The chart replaces that message.
- At most two charts are built at a time. All charts together run at most three queries at once, so the database connections that alerts use stay free. Every query runs with a 20 second statement timeout. A finished chart is kept for 5 minutes, and requests for a chart being built share it.
- In a group only the person who asked can change a chart. Their Telegram id is in the button data and is not stored or logged.
- A token with no launch event has Price, Volume, Buys/Sells and Flow only: the other figures need wallet or supply data.
- A token HyperBloom flags as dangerous is left out of rankings and named slices, which take only from the first 24 tokens checked, and the text under its own chart carries the warning of ADR 0046.
- Images are drawn as SVG and rendered with a bundled copy of Inter (SIL Open Font License), so they do not depend on fonts installed on the server.

## Consequences

- A ranking can show fewer than eight tokens when most of the first 24 are flagged.
- A token with no launch event, traded only against a currency with no price, has no price chart.
- Token totals include curve trades and every v4 pool. Trader counts cover launched tokens, whose events name the wallet.
- Trending means the most trades or sales. Gainers and Losers compare the first and last price of a token's deepest v4 pool in the period, in dollars: each at the quote currency's rate of its own hour, or in ETH without ETH/USD history. A pool whose quote has no rate gives no change. A token is ranked only with at least $10,000 of volume, trades in at least 24 different hours of the period (6 over 24 hours) across its pools, and a name from its launch, MAKO's own table or DexScreener, which drops tokens whose pools are dead. The market cap ranking covers launched tokens.
- A 90 day floor chart uses OpenSea's one year history, which has about one point a day.
- The Mints chart over 24 hours shows 7 days, since mints are stored by day.
- Characters Inter does not have, such as Chinese characters or emoji in a name, are drawn as boxes. The caption shows them.
- A sale spread draws one dot per 8 px cell.
- Kept charts are in memory, so a restart builds them again.
