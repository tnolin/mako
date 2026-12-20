# 0033. Any Ink token, from DexScreener

Date: 2026-12-21
Status: Accepted

## Context

MAKO knew only tokens with a launch event from the indexer. Any other token on Ink, such as one from a launchpad the indexer does not read, got "I couldn't find a token", however much it traded.

## Decision

A token with no launch event is read from DexScreener's public API. It is the only new source. No indexer change and no RPC calls are needed.

| Part | Rule |
| - | - |
| Lookup | An address is tried as a launch event, then an NFT collection, then on DexScreener. Cached 30 seconds, 3-second timeout, at most 20 lookups a minute across all users. |
| Search | A ticker or name is matched whole, ignoring case, and ranked by 24-hour volume. A token outside the supported launchpads needs $1,000 of liquidity to be listed. |
| Storage | `bot.dex_tokens` keeps the address, name, ticker, image and links of a watched or muted token. It holds no user data. |
| Feed tokens | Every 2 minutes, the pools of WETH and of native ETH. Launched tokens and quote assets are left out. A token stays an hour after it was last listed. |
| Checks | A loop of its own, every 60 seconds, 30 tokens a request, up to 35 requests a minute, watched tokens first. |
| Guards | Nothing is sent when the pool differs from the previous check, or liquidity is missing or under $1,000. |
| Alerts | PUMPING and MCAP TARGET, through the existing routing and queue. PUMPING at most once an hour per token in each chat, read from the sent alerts. |
| Feed minimums | The feed's market cap minimum, $25,000 24-hour volume, $5,000 1-hour volume and $10,000 liquidity. Watchers have none. |

The 10-minute history is held in memory. A token with none takes its low from DexScreener's 5-minute price change, so one found during a rise can alert on its first check.

## Consequences

- An alert can come one to two minutes after the move. A rise and fall between two checks is not seen.
- DexScreener gives totals, so these tokens have no BIG BUY/SELL, DEV SELL or NEW TOKEN.
- The feed sees only the tokens in the pools DexScreener returns for WETH and ETH. Watching works for any token with a pool.
- A name shared by many tokens on other chains can push an Ink token out of the search results. Its address still works.
- Above 1,050 tokens in the checks, each is checked less than once a minute.
- DexScreener has no referral code, so these links carry none.
- The addresses and search text MAKO cannot answer from its own data are sent to DexScreener, with nothing about the user.
