# Architecture

MAKO sends real-time alerts for tokens and NFTs on Ink to Telegram. It reads normalized events from [ink-indexer](https://github.com/tnolin/ink-indexer) and turns them into alerts, cards and menus. Tokens with no launch event are read from DexScreener (ADR 0033). The protocols it covers are listed in ink-indexer's [event sources](https://github.com/tnolin/ink-indexer/blob/main/docs/architecture.md#event-sources).

## Users

| User | Where | What they want |
| --- | --- | --- |
| Memecoin trader | Telegram DMs and alpha groups | Know early when a token is moving on its curve, close to bonding, or just bonded |
| NFT collector | Telegram DMs | Mints, sales, floor moves and rare listings for the collections they watch |
| Group owner | Their own Telegram group or channel | A feed in their chat, filtered to what their members care about |

## Flow

```text
 ink-indexer: Postgres `events` table
                │
                ▼
 ┌──────────────────────────────┐
 │  src/rules, src/nft/rules    │  token rules; NFT rules over an in-memory
 │  events to candidate alerts  │  collection state rebuilt up to the cursor
 └──────────────────────────────┘
                │
                ▼
 ┌──────────────────────────────┐
 │  src/delivery/recipients     │  who gets each candidate: feeds, watches,
 │                              │  mutes, thresholds, caps, topics
 └──────────────────────────────┘
                │
                ▼
 ┌──────────────────────────────┐
 │  src/cards                   │  one platform-neutral payload
 └──────────────────────────────┘
                │
                ▼
 ┌──────────────────────────────┐
 │  src/delivery                │  queue, per-destination throttles,
 │                              │  summaries, deliveries log
 └──────────────────────────────┘
                │
                ▼
         platforms/telegram
   (grammY, HTML, inline keyboards)
```

Rules and delivery don't depend on the chat platform. The Telegram adapter renders the payload.

Tokens with no launch event have a loop of their own (`src/delivery/dex-checks`, every 60 seconds). It reads DexScreener and writes to the same queue without moving the event cursor.

NFT events are applied to the collection state before anything else, so history from the indexer's backfill still builds the state. Rules skip NFT events older than the alerts start time (`NFT_ALERTS_SINCE`, or the time the bot first ran with NFT rules), so backfilled history sends nothing.

## Alerts

Alert settings are edited in the user's DM, for the user and for each group or channel they administer. New users get the menu, then a picker for the token alerts.

**Token alerts**

| Alert | Fires when |
| --- | --- |
| NEW TOKEN | A token is created, unless its creator has 10 or more launches and none bonded. Sentry tokens have their own rules, below |
| BONDING | A token's curve passes 80% or 90% (50% is optional) |
| PUMPING | A token's curve rises 15 points within 10 minutes; in a pool (after bonding, or from launch for a Hookit, Chimera or Sentry token), its market cap rises a chat's threshold (+15%, +20%, +30% or +50%) over the 10-minute low (ADR 0021, ADR 0024) |
| BONDED | A token bonds and its liquidity moves to a pool |
| DEV SELL | The launch's creator wallet sells its token |
| BIG BUY / BIG SELL | One trade of 5% (2.5% or 10%) or more of the bond target, or in a pool (after bonding, or from launch for a Hookit, Chimera or Sentry token) of the pool's quote side before the trade, worth at least $1,000 |
| MCAP TARGET | A watched token's market cap reaches the user's or chat's target (ADR 0020) |

**Tokens with no launch event** (ADR 0033) have PUMPING and MCAP TARGET, from their market cap over the last 10 minutes. A check sends nothing when the pool changed or liquidity is under $1,000. PUMPING is sent at most once an hour per token in each chat. Watchers always get it; a feed also needs $25,000 of 24-hour volume, $5,000 of 1-hour volume, $10,000 of liquidity and its market cap minimum. The tokens checked are the watched ones and those in DexScreener's WETH and ETH pools, read every 2 minutes.

**Token check** (ADR 0043). With `HYPERBLOOM_API_KEY` set, a PUMPING alert is not sent for a token HyperBloom marks as dangerous. Without a `true` or `false` answer, a launchpad token's alert is sent, and another token's is held for up to its 3 minutes. Verified tokens and chats that watch the token always get it.

**NFT alerts, All collections**

| Alert | Fires when |
| --- | --- |
| UPCOMING MINT | A mint is scheduled, or an NFTX auction (UPCOMING AUCTION, ADR 0026) |
| MINT STARTING | The public stage of a mint opens; a mint without stages sends it with no stage label. A watched collection also sends it for each stage other than a Team stage. An NFTX auction starts (AUCTION LIVE) |
| MINTED | A watched collection's mint passes a mark (25%, 50% or 75%). A watched auction's minimum bid rises 25% or more over the last one alerted (MINIMUM BID RAISED), at least 30 minutes apart, without regard to the marks |
| SOLD OUT | A collection mints out, or an NFTX auction ends (AUCTION ENDED). A collection without mint stages shows no mint price |
| NEW COLLECTION | A collection launches on Chimera, once its page has a name and an image, or opens on NFTX (NOW ON NFTX), and passes the quality checks |

**NFT alerts, Watched only**

| Alert | Fires when |
| --- | --- |
| UNDER FLOOR | An item lists 10%, 20% or 30% or more under floor |
| RARE LISTING | A top 1%, 5% or 10% item lists at most 10% over floor |
| FLOOR MOVE | The floor moves 10%, 20% or 30% or more in 24 hours |
| SWEEP | One wallet buys 5 or 10 items within 10 minutes |
| BIG SALE | A sale at or above 0.05, 0.1, 0.25 or 0.5 ETH (0.1 by default), and at least 2x the floor |
| SOLD | A sale at or above a minimum (any, 0.01, 0.05, 0.1, 0.5 or 1 ETH) |
| MINT REMINDER | 15 minutes before each stage that isn't a Team stage, from the REMINDERS switch or a Remind me tap |
| AUCTION ENDING SOON | 1 hour before an NFTX auction of at least 2 hours ends, from the REMINDERS switch or a Remind me tap (ADR 0027) |

**Routing**

- Muted first: a muted token or collection never sends anything, and a token or collection is watched, muted or neither.
- Until a launch added with `/upcoming` is confirmed with `/live`, no alert goes to any chat for a token or collection whose name, ticker or symbol is the launch's name, compared by letters and digits only (ADR 0036).
- An All collections alert reaches a chat when the collection passes MAKO's quality checks and the alert is on, or when the chat watches the collection. A watch ignores the switch and the quality checks, and keeps the thresholds.
- A Watched only alert reaches a chat only when it watches the collection, the alert is on and the thresholds hold.
- A token watch, a user's or a chat's, sends the alerts switched on under Watched token alerts, at its BONDING marks, BIG BUY/SELL percentage and PUMPING gain, whatever the feed switches say. It never sends NEW TOKEN. Bonded PUMPING skips the market cap minimum (ADR 0040).
- MCAP TARGET goes only to the user or chat whose target fired, beside any other alert for the same event, and clears the target in the same transaction as the delivery.
- Links only (off by default, ADR 0035) skips NEW TOKEN, or every token alert, for a token without an X, Telegram or website link. It never applies to a token the chat watches. In a filtered chat, the alerts of a token whose links follow its launch send after its pending NEW TOKEN, which takes their priority. A filtered Sentry alert from the first 60 seconds after launch is held until the links arrive, or dropped at 60 seconds. Released alerts send after the token's NEW TOKEN.
- One alert per event per chat, the highest priority first. BIG BUY/SELL (ADR 0036), MCAP TARGET and the alerts a collection turning real owes are sent beside it. Paused and topic routes apply to every kind.
- Every token alert and All collections alert is off by default. Watched token alerts are on, with every BONDING mark in DMs and 80% and 90% in groups and channels. The Watched only NFT alerts are on except SOLD.
- UNDER FLOOR and RARE LISTING alert once per NFT per chat every 24 hours, or sooner when the price is at least 10% below the latest of those alerts (ADR 0049).
- After 10 UNDER FLOOR alerts from one collection in a chat within an hour, another is sent only at a price at least 10% below the lowest of them. RARE LISTING does not count and is not limited by this (ADR 0050).
- One FLOOR MOVE per collection and direction per chat every 6 hours. UNDER FLOOR and RARE LISTING need a floor read within 15 minutes of the listing (ADR 0018).
- Priorities, from first to last: DEV SELL; BONDED, MCAP TARGET, SOLD OUT, AUCTION ENDED; BONDING, MINT STARTING, AUCTION LIVE, MINT REMINDER, AUCTION ENDING SOON, RARE LISTING; PUMPING, UPCOMING MINT, MINTED, UNDER FLOOR, SWEEP, BIG SALE, NEW COLLECTION, UPCOMING AUCTION, MINIMUM BID RAISED; BIG BUY/SELL, FLOOR MOVE; NEW TOKEN, SOLD; announcements.
- A collection that turns real after its mint started gets one MINT STARTING that reads "started Nm ago", with no back-filled marks. One that turns real while its NFTX auction is upcoming or running also gets that auction's card.
- Auction cards need the collection to pass the quality checks, watched or not. MINIMUM BID RAISED goes to watchers only. A card is labelled NFTX, and its View and Buy open NFTX, for NFTX sales, listings, floor moves, auctions and NOW ON NFTX, and for mint alerts of a collection with no OpenSea page (ADR 0026). SWEEP leaves out sales to an NFTX pool.
- A user or chat watches up to 50 tokens and 50 collections, counted separately.

**Dedupe:** one alert per token per threshold. Curve PUMPING has a per-token cooldown; bonded PUMPING re-arms when the 10-minute gain falls under +5%. A bond alert replaces any pending progress alert for that token. NFT alerts dedupe on the sale or stage they describe.

**Creator sell:** a sell by the launch's creator wallet, on the curve or in the pool, fires DEV SELL, with realized PnL from the creator's curve trades and pool swaps and the creator's current share of supply.

**Sentry launches without a NEW TOKEN** (ADRs 0029 and 0032):

- The creator has 10 or more earlier Sentry launches.
- It is the creator's 3rd or later Sentry launch within 24 hours, by block time.
- The creator launched the same name or ticker before, on any launchpad.
- 10 or more earlier tokens on any launchpad have the same name.

Names and tickers ignore case and outer spaces, and empty ones match nothing. These launches also stay out of flood detection and NEW TOKENS cards. Every other alert, watches and `/t` work for them.

**Sentry cards:** NEW TOKEN shows the starting market cap, a trade fee above 1% and the best market cap of the creator's earlier tokens. It warns from the creator's 3rd launch and counts earlier launches with the same name. A logo or links listed after the launch are edited into the cards already sent (ADR 0031).

**Shared links:** a NEW TOKEN, UPCOMING MINT, MINT STARTING, NEW COLLECTION or NOW ON NFTX card gets one bold `⚠ SAME X AS`, `⚠ SAME WEBSITE AS` or `⚠ SAME NAME AS` line when an earlier token or collection uses the same X account, else the same website, else the same name as an NFT collection, and the line names it. A handle, host or name used by 3 or more other projects, a launchpad or marketplace site, and a collection the quality checks filtered are never matched. The card still sends, and the creator's links stay on it.

**USD prices** of a quote currency come from the first source in this table that applies:

| Quote | Source | Read every | Fresh for |
| --- | --- | --- | --- |
| ETH, WETH | Kraken's ETH/USD ticker | 1 minute | 10 minutes |
| USDG, USDC, USD₮0 | Fixed at $1 | | |
| Pairs InkyPump lists | InkyPump's quote asset list | 5 minutes | 30 minutes |
| Other pairs | Hookit's launch list (ADR 0030) | 5 minutes | 30 minutes |

A currency with no fresh price shows no dollar value.

**USD gates:** the PUMPING feed minimum, the $1,000 pool BIG minimum and MCAP TARGET need a current USD price for the quote asset (ADR 0022). Without one, bonded PUMPING reaches watchers only, and pool BIG BUY/SELL and MCAP TARGET send nothing to anyone, watchers included.

## Points line

A card whose trades earn Ink Points has a bold line under its name line that links the program. `src/points.ts` picks it:

- Token cards: Hookit tokens and Sentry V5 tokens. Sell alerts carry none.
- NFT cards and alerts: the Primordia and WIRED collections, matched by contract address.

## Upcoming launches

The operator (`OPERATOR_TELEGRAM_ID`) adds a launch by name with `/upcoming` and confirms its addresses with `/live`, both in a private chat with the bot. Users and groups watch it by name before it has an address. Confirming stores the addresses, makes normal token and NFT watches from every watch, and queues one GO LIVE card per watcher at the highest priority. See [ADR 0034](adr/0034-upcoming-launch-watch.md).

## Verified badge

Token and NFT cards for an address in `bot.verified` carry a custom emoji badge after the ticker or name. `/live` adds the addresses it confirms, and the operator adds or removes one with `/verify <address>` and `/unverify <address>` in a private chat with the bot. See [ADR 0038](adr/0038-verified-badge.md).

A token or collection with the same name or ticker as a verified one, at another address, carries a warning on its cards that links to the verified one. The NEW TOKENS card and the pick lists mark verified entries. `bot.verified` holds the names compared. See [ADR 0042](adr/0042-same-name-warning.md).

## Known traders

Buy and sell cards for a wallet in `bot.known_wallets` show the owner's X handle with MAKO's verified badge. The operator adds and removes wallets with `/kol` in a private chat with the bot. See [ADR 0041](adr/0041-known-traders.md).

## Flagged tokens

`src/warnings.ts` lists token addresses with a confirmed contract fault, each with its warning. Every card for a listed address, alerts and `/t` alike, shows the warning above its rows, below the name and points lines, and has no Trade or Chart button. Addresses are matched without regard to letter case, never by ticker. See [ADR 0039](adr/0039-flagged-token-warning.md).

## Stats charts

`/stats` draws a chart of Ink, a token, a collection or a launchpad from the indexer's events, hourly pool totals and daily NFT totals, with DexScreener, OpenSea and Kraken for names, floor history, holders and past ETH prices. Charts are built off the update loop, two at a time, and kept for 5 minutes. See [ADR 0047](adr/0047-stats-charts.md).

## Announcements

The operator sends announcements in a private chat with the bot. Anyone else gets the reply for an unknown command. See [ADR 0037](adr/0037-operator-announcements.md).

| Command | Result |
| --- | --- |
| `/announce <dm\|groups\|channels\|all> [pin]` | Previews the message on the lines after the command, or in a photo's caption, with a count of the chats it reaches. Buttons: Send test to me, Send, Cancel. Send expires after 10 minutes and works once. |
| `/announcements` | The last 10: audience, messages sent, failed and blocked, taps per button, and whether it was deleted |
| `/unannounce <number>` | After Confirm, deletes the message from every chat it reached and unpins it. Chats that blocked or removed MAKO, or moved to a new chat id, are reported as unreachable. Telegram allows this for 48 hours. |

- Audiences can be comma-joined, for example `dm,groups`. Groups and channels that are paused or removed, users who blocked MAKO and chats with Announcements off are left out.
- `pin` pins the message, without a notification, in groups where MAKO has the right to pin.
- Bold, italic, underline, code and links, bare or inline, are kept. A text is at most 4096 characters and a caption 1024.
- Trailing lines reading `button: <label> | <https link>` become link buttons: at most 2, labels of at most 24 characters. A link to a platform with a referral code gets the code, in the text and on a button.
- A group gets the message in its main thread.
- Every DM's Settings screen and every group's and channel's settings screen has an Announcements row, On by default.

## Interaction design

Buttons are the main interface, and slash commands open the same screens. Pasting a token or collection address, or an OpenSea link, opens its card. An address is tried as a launch event, then an NFT collection, then on DexScreener.

**Main menu** (`/start`, `/menu`)

| Row | Buttons |
| --- | --- |
| 1 | Add to group or channel |
| 2 | Tokens · NFTs |
| 3 | My alerts · Settings |
| 4 | Help |
| 5 | Community · X |

Tokens and NFTs list the discovery screens: Hot now, Near bonding and Recently bonded for tokens; Minting now, Upcoming and Trending for NFTs. My alerts holds Token alerts, NFT alerts (All collections and Watched only), and the Watched and Muted lists for tokens and NFTs. Settings holds Groups & channels, Delete my data and the Announcements switch. Help has four pages: Alerts explained, Group setup, Watched & Muted and Privacy.

**Buttons:** an active state is green and reads Watching, Muted or Reminder set; tapping it undoes it. Alert switches are green when on and grey when off. Group buttons never change state. A Watch or Remind me tap in a group or channel adds to the tapper's own list and answers with a pop-up; someone who hasn't started MAKO, or blocked it, is taken to its DM (ADR 0045).

**Token card buttons:** Trade, Watch, Refresh, Explorer. A token with no launch event has Chart in place of Trade. A flagged token has neither.

**Where Trade and Chart go** (ADR 0044):

| Button | Opens |
|---|---|
| Trade on a NEW TOKEN alert, and Token on a go-live card | The token's launchpad |
| Trade for an InkyPump or ink.fun token, on any card | The launchpad |
| Every other Trade, and every Chart | The token on HyperBloom |

**NFT collection card buttons:** the 1h, 24h, 7d and 30d windows, Watch, Recent sales, View.
**Group settings** open in the admin's DM from `/setup`'s Open settings button: Token alerts, NFT alerts, Watched tokens, Watched NFTs, Pause, Remove MAKO, Announcements.

**Commands**

| Group | Commands |
| --- | --- |
| Lookup | `/t <token>` token card · `/nft <collection> [1h\|24h\|7d\|30d]` collection card · `/nft <collection> <id>` one NFT |
| Watching | `/watch <token or collection> [mcap]` · `/alerts` |
| Group admin | `/setup` · `/route` |
| Utility | `/start` · `/menu` · `/help` · `/deletedata` |

In a group `/watch` is for admins and watches for the chat. A token is found by address, `$TICKER` or name; an amount sets a market cap target.

**Token card**

1. Header: ticker, name, launchpad, phase (curve or bonded).
2. Rows: market cap, volume and trades, age, and the creator's trades. A bonded token shows when it bonded.
3. Button rows.

A token with no launch event shows market cap, liquidity, 24-hour volume and trades, and pool age.

When the token has an image, the card is the caption of a square photo. A bonded token's card shows its current market cap, read from the token's Uniswap v4 pool.

**NFT card:** the collection card shows supply, floor, volume and sales for the chosen window, holders, listed count and creator. The NFT card (`/nft <collection> <id>`) adds rank, traits, best offer and best listing from a live OpenSea read, with a cache and a refresh cooldown (ADR 0014).

**Telegram:** messages are HTML with inline keyboards, edited in place as people navigate.

## Data model

The bot owns the `bot` schema in the same Postgres as the indexer. It reads `indexer.events`, `indexer.cursors`, `indexer.v4_pools`, `indexer.v4_pool_hours_all` and `indexer.nft_days`, and calls `indexer.opensea_take(int)` and `indexer.opensea_block(int)` with `EXECUTE` only (ADR 0006, ADR 0014).

| Table | Purpose |
| --- | --- |
| `users` | One row per Telegram user: numeric id, settings (JSON), blocked time |
| `chats` | Groups and channels the bot serves: Telegram chat id, kind, owner, settings (JSON), active flag |
| `subscriptions` | A user's watched tokens and muted tokens, with a watch's market cap target |
| `chat_token_watches` | The tokens a group or channel watches, with their market cap targets |
| `nft_watches` | The collections a user or a chat watches, with the user's reminder switch |
| `collection_mutes` | The collections a user or a chat mutes |
| `reminders` | A user's Remind me taps: user and collection |
| `deliveries` | The send queue, the dedupe record and the source for usage metrics |
| `delivery_daily` | Daily delivery counts by alert, chat type and status, rolled up from rows older than 90 days |
| `commands_daily` | Daily command counts |
| `user_actions` | Button and command events with no user column, for product metrics |
| `notices` | Admin notices already sent to a chat, one per reason |
| `announcements` | Operator announcements: text, image, buttons, audience, and when each was sent and deleted |
| `upcoming` | Launches announced by name: slug, name, description, image, links, and the token and NFT addresses once confirmed |
| `upcoming_watches` | A user's or a chat's watch of a launch by slug |
| `upcoming_followers` | The watchers a confirmed launch was sent to, and which of their watches Confirm made |
| `dex_tokens` | Name, ticker, image and links of watched or muted tokens with no launch event |
| `verified` | Token and collection addresses whose cards carry the verified badge |
| `known_wallets` | X handles of wallets their owners have posted publicly |
| `token_images` | The Telegram file id of each uploaded token image |
| `state` | Key-value state such as the poller cursor and the NFT alerts start time |

## Reliability

- Every send goes through a queue with per-destination throttles. Telegram allows about 30 messages per second overall and about 20 per minute to one group. A group over budget gets one summary message.
- An alert that waits longer than its window is dropped from the queue and counted in one summary message per chat. The window is 3 minutes, or 30 for DEV SELL, BONDED, MCAP TARGET, the go-live card of an upcoming launch, UPCOMING MINT, MINTED, SOLD OUT, NEW COLLECTION, FLOOR MOVE, SWEEP, BIG SALE and SOLD. An alert that was already past its window when it was queued is dropped without being counted. Announcements have no window.
- A curve trade or pool swap the indexer wrote more than 30 minutes after its block (a backfill, or catching up after an outage) never reaches the rules.
- Launch floods: when a launchpad has more than 10 launches in 5 minutes, its individual NEW TOKEN alerts stop. Every chat with NEW TOKEN on gets one notice per flood, then one NEW TOKENS card per minute listing that minute's launches, until it slows down. Floods are worked out from the launch events alone, so a restart or replay gives the same result.
- The NFT state is rebuilt from the cursor after a failed pass, so a collection turning real is seen once.
- Group and channel settings are admin-only, with a live admin check on every tap.
- DexScreener requests run apart from the event poller and the sender. A failed one skips its tokens until the next minute, and 30 minutes of failures are reported once. Lookups are capped at 20 a minute.
- Token check requests start from the sender and are never waited for. A request has a 3 second limit, at most 190 are sent a minute, and 30 minutes of failures are reported once.
- Secrets live in env vars. A secret scanner runs in CI.

## Links and referrals

Outbound trade and marketplace links carry referral codes where the platform offers one (InkyPump and HyperBloom). ink.fun, Tsunami, Hookit and Sentry links are plain. Chimera links are plain too and open its home page, since it has no public token pages.

- Trade and Chart buttons open `go.makobot.xyz/t/<address>`, which redirects to the launchpad or to `www.hyb.ag/token/<address>` (ADR 0044). A link that carries `new=1` (NEW TOKEN alerts and go-live cards) opens the launchpad. InkyPump and HyperBloom links carry `?ref=<code>`, which tags the visitor, when `INKYPUMP_REF_CODE` or `HYPERBLOOM_REF_CODE` is set.
- The Tokens screen links the launchpad through `go.makobot.xyz/inkypump`, which redirects to the launchpad's referral join page.
- NFT buttons (View, Recent sales, the NFT card) open OpenSea through `go.makobot.xyz/n/…`. OpenSea links carry no referral code. NFTX cards open the NFTX page through `go.makobot.xyz/n/x/<slug>` and `go.makobot.xyz/n/xi/<slug>/<id>`, or `go.makobot.xyz/p/nftx` when a card has no slug. The NFTs screen links OpenSea and NFTX through `go.makobot.xyz/p/…`.
- A launch announced by name has a short link, `go.makobot.xyz/<slug>`, which redirects to the bot's watch link for it. The slugs are held in memory and refreshed every minute.
- An announcement's button opens `go.makobot.xyz/a/<number>/<button>`, which redirects to the button's link and counts the tap.
- The redirects log a click with no user data. Clicks on the join link have no token and kind `join`.

## Decisions

Dated decision records live in [`adr/`](./adr).
