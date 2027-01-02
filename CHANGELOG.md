# Changelog

Notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.22.0] - 2027-01-03

### Added

- BIG BUY/SELL, DEV SELL, BONDING, BONDED, MCAP TARGET and PUMPING alerts show HyperBloom's warning about a dangerous token.
- Alerts and token cards warn about a launch tax, an early sell cost, a high trading cost and pool problems.
- The launch tax warning shows for 1 hour after HyperBloom's test, and the early sell cost warning for 24 hours.

### Changed

- A name or ticker with one verified token or collection opens it in `/t`, `/watch`, `/nft` and `/stats`. With two or more, only the verified ones are listed.
- A verified collection is included in feed alerts, mint lists, `/stats` rankings and name searches, whatever its indexer verdict. `/verify` and `/unverify` apply without a restart.
- Gainers and Losers take a token's price change from a pool that traded in 24 or more hours of the period (6 for 24h).
- A token HyperBloom flags as dangerous has a Chart button that opens HyperBloom, on alerts and token cards.
- The labels `Fake balance` and `Volume farm` replace `Dangerous` for those findings.

## [0.21.3] - 2027-01-01

### Changed

- UNDER FLOOR and RARE LISTING alert once per NFT every 24 hours, or sooner when its price drops another 10%. This replaces the limit of 3 listing alerts per collection an hour. After 10 UNDER FLOOR alerts from one collection within an hour, more are sent only for prices at least 10% below the lowest of them.

### Fixed

- The default RPC endpoint, `rpc-qnd.inkonchain.com`, no longer answers and is replaced by `rpc-gel.inkonchain.com`.

## [0.21.2] - 2026-12-31

### Fixed

- Tokens paired with SENTRY show dollar amounts, and their market cap targets, dollar BIG BUY/SELL watches and PUMPING alerts work.
- `/stats` counts the trades of tokens paired with SENTRY.

## [0.21.1] - 2026-12-30

### Fixed

- Alerts and /stats charts wait less on database lookups.
- `/stats` no longer counts USDe, USDC.e and three wrapped stocks as tokens, which had inflated token volume.
- Gainers and Losers leave out tokens that barely traded and dead tokens without a name.
- Gainers and Losers measure price changes in dollars, so a move of the currency a pool is priced in counts.

## [0.21.0] - 2026-12-30

### Added

- `/stats` sends a chart of Ink, all tokens or collections, a launchpad, one token or one collection over 24 hours, 7, 30 or 90 days, with its figures and buttons to switch chart and time.
- `/stats tokens` and `/stats nfts` rank tokens and collections by volume, trades, market cap or floor, price change and more.
- Lookup cards of tokens HyperBloom flags as dangerous show a warning with its label, such as Honeypot, and have no Trade or Chart button. Needs `HYPERBLOOM_API_KEY`.
- `/t` and `/watch` lists put flagged tokens last, with the label in place of the volume.
- A group or channel can have the Trade buttons on its alerts and token cards open the token's launchpad. HyperBloom stays the default. The setting is `links` in the chat's stored settings.

### Fixed

- Restarting the bot no longer sends alerts a second time when they were being sent as it stopped.

### Upgrade

- Upgrade ink-indexer to 0.14.0 and run its pool backfills. `/stats` reads its pool and NFT totals, and its market totals and rankings are partial until the backfills finish.
- Then run `scripts/deploy/grants.sql` again (step 7 of [Deployment](docs/deploy.md)). It lets the `mako` role read `indexer.v4_pools`, `indexer.v4_pool_hours_all` and `indexer.nft_days`.

## [0.20.0] - 2026-12-29

### Added

- PUMPING alerts are no longer sent for tokens HyperBloom marks as dangerous, such as ones that can't be sold. Watched and verified tokens still send them.

### Changed

- Trade and Chart buttons open the token on HyperBloom. NEW TOKEN alerts, and InkyPump and ink.fun tokens, still open the launchpad.
- Watch and Remind me on cards in groups and channels now work without leaving the chat. People who haven't started MAKO are still taken to its DM.

### Upgrade

- Add `HYPERBLOOM_API_KEY=<key>` to the bot's environment file to turn the token check on. Without it PUMPING alerts are sent unchecked.
- Add `HYPERBLOOM_REF_CODE=<code>` to the bot's environment file to add a referral code to HyperBloom links. Without it they are plain.

## [0.19.0] - 2026-12-27

### Added

- Buy and sell cards show the X handle of known traders.
- Alerts warn when a token or collection has the same name or ticker as a verified one.
- Search results show the verified badge, with verified results first.

## [0.18.0] - 2026-12-26

### Added

- Watched token alerts: choose which alerts and thresholds watched tokens send.
- Watched token alerts: BIG BUY/SELL can be set to a USD amount ($50, $100, $500 or $1,000).

### Changed

- New users, groups and channels start with every feed alert off.
- Groups & channels lists every group or channel where you are an admin.

## [0.17.4] - 2026-12-25

### Added

- Cards for a token with a confirmed contract backdoor carry a warning and no Trade or Chart button. INKU (`0x4804…c3B2`) is the first.

## [0.17.3] - 2026-12-25

### Fixed

- Tokens paired with currencies that only Hookit prices, such as HKT and wANTx, show USD values and get USD-gated alerts again.

## [0.17.2] - 2026-12-24

### Added

- Primordia and WIRED NFT cards say they earn Ink Points, with a link to each program.

## [0.17.1] - 2026-12-23

### Added

- A verified badge after the ticker on token cards and after the name on NFT cards, for established tokens and collections and for those confirmed with `/live`.
- Operator commands `/verify <address>` and `/unverify <address>` add and remove the badge.
- Announcements from the operator with `/announce`, sent to DMs, groups, channels or any mix, with a photo, formatting, up to two link buttons and an option to pin in groups.
- `/announcements` lists what was sent, failed or blocked and the taps on each button; `/unannounce` deletes an announcement everywhere within 48 hours.
- An Announcements setting, On by default, in DM settings and in each group's and channel's settings.

### Changed

- Check marks such as ✓ and ✅ are removed from token and collection names, tickers and descriptions.
- A collection with the verified badge no longer shows OpenSea's ✓ as well.
- Alerts for tokens and collections named after an `/upcoming` launch are held only when their name, ticker or symbol is exactly that name, ignoring case, spaces and punctuation. After `/live` none are held.

### Fixed

- A trade that makes a BIG BUY or BIG SELL and another alert, such as PUMPING or BONDING, now sends both.

## [0.17.0] - 2026-12-22

### Added

- Links only setting on Token alerts, set per chat: Off (the default), New Tokens or All Tokens. New Tokens skips NEW TOKEN alerts for tokens without an X, Telegram or website link; All Tokens skips every token alert for them. Watched tokens always send.
- With Links only on, Sentry alerts from a token's first minute wait for its links: NEW TOKEN with New Tokens, every token alert with All Tokens. A token's NEW TOKEN alert, or the grouped card naming it, is sent before its other alerts.
- DexScreener PUMPING and MCAP TARGET cards show the token's links under the contract address, and All Tokens skips those without one.

## [0.16.0] - 2026-12-22

### Added

- Cards of Hookit tokens and Sentry V5 tokens show a line under the name: "Earns Hookit Ink Points" or "Earns Sentry Ink Points", linking to the program's page. It appears on NEW TOKEN, BIG BUY, PUMPING, MCAP TARGET, BONDING and BONDED cards and on the token lookup card, not on BIG SELL or DEV SELL.

### Fixed

- Tapping Watch or Watching on the card of an upcoming launch now changes the card's text as well as the button.
- Refresh on a token card sent as a photo edits its caption when the visible text fits the limit, instead of posting a new text message because tags pushed the HTML over it.

## [0.15.0] - 2026-12-21

### Added

- A launch announced by name can be watched before it has a contract address, from a watch link, a short link or `/watch <name>`, and appears first in Watched NFTs.
- When the operator confirms the addresses, everyone watching gets one card with them, and their watches become normal token and NFT watches.
- `OPERATOR_TELEGRAM_ID` sets who may add and confirm launches with `/upcoming` and `/live`.

### Changed

- A name that equals an upcoming launch is matched before tokens and collections in `/watch`, `/t` and `/nft`.
- An upcoming launch counts toward the 50 watched NFTs.

### Upgrade

- The bot applies migration `0013` when it starts.
- Add `OPERATOR_TELEGRAM_ID=<Telegram user id>` to the bot's environment file to use `/upcoming` and `/live`. Without it those commands are off.

## [0.14.0] - 2026-12-21

### Added

- Any token with a pool on Ink can be found by address, ticker or name, with a card from DexScreener.
- Tokens outside the supported launchpads can be watched and muted, with PUMPING and market cap targets.
- Feeds with PUMPING on also get it for busy Ink tokens outside the supported launchpads.

### Changed

- `/t` accepts a ticker or name, and names shared by several tokens are listed by 24-hour volume.
- The trade link for an unknown token opens its DexScreener page.
- Privacy: an address, ticker or name MAKO does not recognise is sent to DexScreener, with nothing about the user.

### Upgrade

- The bot applies migration `0012` when it starts. No other step is needed.

## [0.13.2] - 2026-12-20

### Changed

- Sentry launches using a name that 10 or more earlier tokens have are not announced.
- A creator's 3rd and later Sentry launches within 24 hours are not announced.
- Sentry launches repeating the creator's earlier name or ticker are not announced.

## [0.13.1] - 2026-12-20

### Fixed

- A slow logo download for a card already sent no longer delays new alerts.
- Sentry launches by serial creators no longer slow down the alerts after them.
- A `⚠ SAME X AS` or `⚠ SAME WEBSITE AS` line is removed when the token's updated links are no longer shared.

## [0.13.0] - 2026-12-19

### Added

- Sentry NEW TOKEN cards show the starting market cap, a trade fee above 1%, and the best market cap of the creator's earlier tokens.
- Sentry NEW TOKEN cards warn about a creator's 3rd and later launches and about names used by earlier tokens.
- A logo or links that Sentry lists after the launch are added to NEW TOKEN cards already sent, and show on `/t`.

### Changed

- The shared-link notice is a bold `⚠ SAME NAME AS`, `⚠ SAME X AS` or `⚠ SAME WEBSITE AS` line above the address.
- Needs ink-indexer 0.13.0. The bot adds its new columns when it starts.

## [0.12.0] - 2026-12-19

### Added

- Cards name the HKT and wANTx pairs.
- Dollar values and dollar-based alerts for pairs InkyPump doesn't list, such as HKT, wANTx, wGOOGLx and kBTC, priced from Hookit's API.

## [0.11.0] - 2026-12-19

### Added

- NEW TOKEN and trading alerts for tokens launched on Sentry (V4 and V5), against ETH or a tokenized stock.

### Changed

- A wallet that already has 10 Sentry launches sends no NEW TOKEN for its next ones. Their trading alerts, watches and `/t` still work.
- Those launches no longer count toward a launch flood.
- The `dev` row of a Sentry card shows the wallet's launches without a bonded count.

## [0.10.0] - 2026-12-18

### Added

- BIG BUY/SELL cards show the number of tokens traded, the price per token, and links to the buyer or seller and the transaction.

### Changed

- The caption limit is measured on the visible text, the way Telegram counts it, so a long card that used to go as text without its image now goes as a photo.

### Fixed

- NFT cards and the NFT menus show the current image after a collection reveals its items or changes its image. Before, they kept the first image the bot sent for that item or collection.

## [0.9.4] - 2026-12-17

### Fixed

- RARE LISTING is no longer sent for unrevealed NFTs. OpenSea's rank for an unrevealed item does not describe the item once it is revealed.

### Changed

- README: commands table, quick start first, plain wording.
- Bot profile and help: plain wording; the Watched & Muted help page is now Watching and muting.

## [0.9.3] - 2026-12-17

### Added

- `pnpm smoke` runs bot commands and stored events locally and prints the Bot API calls, with no Telegram account.

## [0.9.2] - 2026-12-16

### Fixed

- BIG SALE is sent only when the collection's floor is known and the sale is at least 2x it. A sale in a collection without a floor still sends SOLD.
- BIG SALE shows the seller.
- Chimera token alerts and the token screen show the image of the token's paired NFT collection.

## [0.9.1] - 2026-12-11

### Fixed

- Sentry issues for health and price reports are titled with what happened, and health issues are tagged with the check and whether it failed or recovered.

## [0.9.0] - 2026-12-10

> **Operator note:** Chimera token alerts start once ink-indexer `indexer-v0.10.0`, which indexes Chimera tokens and swaps, is deployed. Deploy this release first. No migration and no new setting.

### Added

- Tokens launched on Chimera get BIG BUY, BIG SELL, DEV SELL, PUMPING and MCAP TARGET alerts, `/watch` and `/t` from launch, in the feeds like other launchpads. Their market cap counts the token's full supply, including tokens held as NFTs. Trade opens Chimera's home page, since Chimera has no public token pages.
- Chimera launches send no NEW TOKEN: NEW COLLECTION announces them.

### Changed

- NEW COLLECTION is sent again when a collection launches on Chimera, once its page has a name and an image.
- The NFTs screen lists Chimera, and `/nft` reads `· Chimera` for a collection launched there.

## [0.8.1] - 2026-12-02

### Changed

- A `⚠ shared` row on NEW TOKEN, UPCOMING MINT, MINT STARTING, NEW COLLECTION and NOW ON NFTX cards when an earlier token or collection uses the same X account, the same website, or the same name as an NFT collection. The row names the earliest match, for example `X also used by Example Club (NFT, 0x1234…abcd)`; an X link counts whether it is in the creator's X or website field, and the X wins over the website, which wins over the name. A handle, website or name used by 3 or more other projects, a launchpad or marketplace site, and a collection the quality checks filtered are never matched. The card sends as before.

## [0.8.0] - 2026-12-01

> **Operator note:** migration `0010` seeds the backup time on start, and `mako-update` installs the new `backup.sh`.

### Added

- A health check that reports when the last good nightly backup is more than 26 hours old, or none is on record, with a recovered note when a newer one lands (see [ADR 0028](docs/adr/0028-backup-success-check.md)). `backup.sh` records the time of each fully successful backup in `bot.state`.
- CI runs a dependency audit, CodeQL and a check for names that stay out of the repository, with every action pinned to a commit.
- The deploy guide explains replaying a skipped or paused indexer source.

### Changed

- The deploy guide's backfill commands use the indexer's default block reads, and say a first backfill of a platform's history takes hours.

### Fixed

- `@sentry/node` 11.21.0, which clears the advisories on `glob` and `minimatch`.

## [0.7.3] - 2026-11-26

### Changed

- NEW TOKEN skips launches by a creator with 10 or more launches and none bonded. Tokens that start in a pool always send, and the token's other alerts are unchanged.
- BIG SALE needs a price of at least 2x the floor when the sale has a known floor. A sale with no floor keeps the chat's ETH minimum alone, and SOLD is unchanged.

## [0.7.2] - 2026-11-24

### Fixed

- NFTX auctions bid in wQQQx now send their alerts, with amounts shown in wQQQx.

## [0.7.1] - 2026-11-23

### Fixed

- Searching a collection by name no longer lists filtered copies. A pasted address or OpenSea link still opens them.
- A name that matches a single collection opens it straight away instead of offering a one-button pick list.
- The collection card of a collection that trades on NFTX and has no OpenSea page reads `· NFTX`, and View opens NFTX.
- A card image that takes up to 8 seconds to fetch is sent with the card instead of dropped, and a wait that runs out is logged.

## [0.7.0] - 2026-11-19

### Added

- NFTX on NFT cards: SOLD, BIG SALE, RARE LISTING, FLOOR UP/DOWN and SWEEP for NFTX trades read `· NFTX` and their View and Buy buttons open NFTX. SOLD and BIG SALE show how the trade happened, a purchase from or sale into the pool names `NFTX pool`, and RARE LISTING shows the listing's multiple of the floor and when a Dutch listing ends. The collection card has an `nftx` row with the pool's price and size (see [ADR 0026](docs/adr/0026-nftx-marketplace-and-auctions.md)).
- NOW ON NFTX, sent as NEW COLLECTION when a collection opens on NFTX.
- UPCOMING AUCTION, AUCTION LIVE, MINIMUM BID RAISED, AUCTION ENDING SOON and AUCTION ENDED for NFTX auctions, under the UPCOMING MINT, MINT STARTING, MINTED, REMINDERS and SOLD OUT switches. MINIMUM BID RAISED goes to watchers when the minimum bid rises 25% or more. Remind me on an auction sends AUCTION ENDING SOON an hour before it ends (see [ADR 0027](docs/adr/0027-remind-me-for-auctions.md)).
- Mint alerts of a collection that NFTX trades and OpenSea has no page for read `· NFTX` and link to NFTX, and the collection lists name it by its token.

### Changed

- NEW COLLECTION is for collections opening on NFTX, and Chimera launches no longer send it. The NFTs screen lists OpenSea and NFTX.
- SWEEP no longer counts sales to an NFTX pool or purchases routed into it.
- SOLD OUT for a collection without mint stages has no mint price.
- Listing alerts no longer require a listing to stay up for an hour.
- The collection card header always reads `· OpenSea`.
- The alert descriptions in the menus, Help and README name auctions, and the Remind me paragraph covers auctions.

## [0.6.1] - 2026-11-10

### Fixed

- The one-time migration to the root-owned layout in the deploy guide no longer stops after `/opt/mako` is replaced: the `node_modules` loop no longer returns a failed status for a tree without `apps/` or `packages/`. The migration also checks out the release you set in `mako_tag` and `indexer_tag` instead of the tag already running, and refuses to start when an env file is missing, a tag is unset, equals the running one or doesn't exist on GitHub. After a successful install it writes the new tag to `SENTRY_RELEASE` in the env file.

## [0.6.0] - 2026-11-10

### Added

- Hookit tokens in every token alert and in `/t`, with Trade links to the token's Hookit page and a `hooks` row listing its hook modules (see [ADR 0024](docs/adr/0024-hookit-tokens.md)).
- Tokens that trade in a pool from launch: NEW TOKEN has no `bonds at` row, `/t` shows the token's age, and PUMPING, BIG BUY/SELL, DEV SELL and MCAP TARGET work from launch.
- Tokens with several pools: NEW TOKEN shows the first pair and the number of other pairs, and market cap, PUMPING, MCAP TARGET and `/watch` targets follow the pool with the most liquidity.
- Tokens whose launch uses a custom hook are kept out of feeds, the grouped NEW TOKEN card and the Hot now, Near bonding and Recently bonded lists; people who watch the token still get its alerts.
- wNFLXx, kHYPE and hNVDAx3L quote symbols.

### Changed

- NFT item lookups that reach OpenSea are limited to 5 a minute per user, a 404 or failed lookup is remembered for 10 minutes, and with no free request in the shared budget a lookup answers that details are unavailable right away instead of waiting up to 5 seconds.
- The deploy guide now keeps `/opt/mako` and `/opt/ink-indexer` root-owned, with the service users writing only `node_modules`. `mako-update` replaces `scripts/deploy/update.sh` and runs git as root with hooks off, and the nightly dump runs `/usr/local/lib/mako/backup.sh`. Servers set up earlier need the one-time migration in [Moving an existing server to the root-owned layout](docs/deploy.md#moving-an-existing-server-to-the-root-owned-layout) before the next update; the guide also sets `X11Forwarding no` (see [ADR 0025](docs/adr/0025-root-owned-deploy-and-abuse-limits.md)).
- The restore drill runs as an unprivileged `restore` login instead of postgres.
- Click and other action rows in `bot.user_actions` are deleted after 90 days, and the redirect server skips click logging while more than 20 writes are in flight. The deploy guide adds a firewall rate limit for the redirect.
- The `liquidity` row counts both sides of the pool, so pools with a narrow price range show their full liquidity.
- DEV SELL leaves out `dev pnl` when the developer's trades are in several quote currencies.

### Fixed

- Volume across pools in different currencies is summed in USD instead of adding raw amounts.

## [0.5.1] - 2026-11-02

### Changed

- BIG SALE now fires only for collections you watch, or that a group's admins watch with `/watch`, instead of for every collection that passes the quality checks. It is on by default in DMs, groups and channels, keeps its 0.1 ETH default minimum (0.05, 0.25 or 0.5 ETH can be chosen), and its settings are on the Watched Alerts screen. Saved settings have BIG SALE switched on, so watched collections keep their BIG SALE alerts; switch it off on Watched Alerts to stop them.
- Help's Watched & Muted page, the README and the My alerts note now say which alerts a watch sends while they are turned off, and that the Watched NFT alerts need their switch on.
- The quiet-day health note no longer lists the biggest sale of the day.

## [0.5.0] - 2026-11-01

### Added

- Tsunami tokens in every token alert and in `/t`, with Trade links to the token's Tsunami page.
- Live market cap in `/t` for tokens in Calamari pools.
- Tokens quoted in USDC, USDG, USD₮0, kBTC and uniBTC, with amounts in each currency's own decimals. USDG, USDC and USD₮0 are valued at $1 and WETH at the ETH price. kBTC, uniBTC and the other currencies without a USD price (InkyPump's stock wrappers keep theirs) show their own amounts without a dollar value, so pool BIG BUY/SELL, MCAP TARGET and the PUMPING feed minimum do not fire for them.

### Fixed

- `/t` follows a token's pool when it moves.

## v0.4.0 (2026-10-31)

### Added

- ink.fun tokens in every token alert and in `/t`, with Trade links to the token's ink.fun page.

### Fixed

- Launch and bond rows written long after their block, for example by a backfill, no longer queue alerts, flood notices or "alerts skipped" summaries.
- A bonded token's `/t` market cap uses the circulating supply once the token has traded in its pool.

## v0.3.0 (2026-10-30)

### Added

- MCAP TARGET: `/watch <token> <amount>` (for example `/watch $GOBLO 500k`) sends one alert when the token's market cap reaches the amount, or drops to it when the amount is below the current market cap, then clears the target. It works in DMs and, for admins, in groups, where it can be routed to a topic. A new amount replaces the old one, and Watched tokens shows it.
- `/watch` finds a token by `$TICKER` or name as well as by address. When several tokens share the name, it lists them to pick from, bonded tokens first.
- PUMPING after bonding: a bonded token's PUMPING fires when its market cap rises over its lowest point in the last 10 minutes by the chat's threshold, +20% by default (+15%, +30% or +50% in Token alerts). It sends once, then waits until the rise falls back under +5%. Feeds get it from a market cap of $50K by default ($25K to $250K in Token alerts); watched tokens always do.
- BIG BUY/SELL on pool trades: after bonding, one trade worth 5% or more of the pool's liquidity (your 2.5%, 5% or 10% setting), and at least $1,000, sends BIG BUY or BIG SELL.
- DEV SELL on pool trades: the creator selling in the pool sends DEV SELL, with PnL over the creator's curve and pool trades.
- Trade buttons open each token's own launchpad.
- Token search ranks tokens that started in a pool with the bonded ones.

### Changed

- The PUMPING and BIG BUY/SELL descriptions in Token alerts and the welcome card cover pool trades.
- A bonded token's `/t` card counts its pool swaps in its volume and trades.
- NEW TOKEN leaves out the bond target for a token that starts in a pool.
- The skipped-alerts summary counts only alerts that were crowded out by volume. An alert that was already late when it was queued is skipped without being counted.

### Fixed

- The Chimera link on the NFTs screen opens Chimera's home page; the discover page it used now requires a login.
- Curve trades and pool swaps written more than 30 minutes after their block, such as an indexer backfill, no longer queue alerts or "alerts skipped" summaries.

## v0.2.9 (2026-10-29)

### Changed

- All collections now sends MINT STARTING only when a mint's public stage opens (or a mint without stages starts). Allowlist and other private stages no longer alert there, and MINTED no longer does either.
- Watched collections are unchanged: they send MINT STARTING for every stage other than a Team stage, and MINTED at your marks.
- The MINT STARTING and MINTED descriptions in the settings and help now say this.

## v0.2.8 (2026-10-27)

### Added

- MINT UPDATED: a watched collection whose drop page changes, before or during its mint, sends a card with what changed (price, start and end times, per-wallet limit, stages added or removed, supply), each as old → new with the stage name. A DM gets it when it watches the collection and REMINDERS is on; a group or channel that watches the collection always gets it. It skips Team stages, and stops once the mint sells out or ends.
- Rank rows show OpenSea's rarity tier when the rank is in the top 1%, 10% or 25% of the collection, for example `2 / 865 (top 1%)`. It appears on UNDER FLOOR, RARE LISTING and sale cards and in the collection menu.

### Changed

- A mint without stages now sends MINT STARTING, titled without a stage label. The MINT STARTING setting covers it, and a mint that already sent MINT LIVE does not send a second card.
- RARE LISTING shows the same tier as the other cards (top 1%, 10% or 25%) in place of a rounded percentage.
- Routing an alert to a topic in `/route` also turns that alert on, and the reply says it is on and where it posts. Removing the route leaves the alert as it was.

### Removed

- The MINT LIVE alert and its setting.

## v0.2.7 (2026-10-27)

### Changed

- The nightly backup now also holds the indexer schema: cursors, collection verdicts, manual marks, OpenSea data and snapshots, and events. The raw chain tables (`nft_mints`, `nft_burns`, `nft_seadrop_mints`, `nft_sales`) are dumped without rows, since a backfill rebuilds them, which keeps the dump near 20 MB. The deploy guide's restore section covers refilling them.

## v0.2.6 (2026-10-27)

### Changed

- Listing alerts (UNDER FLOOR, RARE LISTING) now compare against a floor read within the last 15 minutes, down from 2 hours, so a stale floor no longer triggers or hides an alert.

## v0.2.5 (2026-10-26)

### Fixed

- A collection that turns real while its mint is already running no longer gets a MINT STARTING or MINT LIVE alert unless the stage started within the last hour. Long-running public stages used to alert days after they began.

## v0.2.4 (2026-10-25)

### Added

- Health checks every 5 minutes: they report when the indexer stops writing events, falls behind the chain, the bot falls behind the indexer, or deliveries keep failing, and again when it clears. A day with no alerts sent gets one note with a summary. Reports go to the log and, when set, to Sentry.

### Changed

- A group's settings show the default topic and its routed alerts by topic name, in Token Alerts and NFT Alerts sections. `/route` names the topic it routes to.

## v0.2.3 (2026-10-25)

### Fixed

- NFT alerts keep their image when the artwork is an animated file over 5 MB, such as WIRED. NFT images up to 10 MB are accepted.

## v0.2.2 (2026-10-25)

### Fixed

- MINT STARTING, SOLD OUT and the collection card read the right stage's end time, limit and price when the drop lists its stages in a different order.
- A MINT REMINDER is not sent twice when a drop's stage list changes order.

## v0.2.1 (2026-10-25)

### Fixed

- No MINT STARTING, MINT LIVE, MINTED or SOLD OUT alerts for a collection that finished minting long ago and mints again.

## v0.2.0 (2026-10-25)

MAKO now covers NFTs on Ink. Get alerts for new mints, sell-outs and big sales across every collection, and watch the collections you care about for floor moves, rare listings and sweeps. Groups can watch tokens too.

### Added

- NFT alerts for Ink collections: upcoming mints, mint progress, sell-outs, new collections and big sales, plus under-floor, rare listing, floor move, sweep and sold alerts for watched collections.
- /nft lookups for collections and single NFTs, and pasted collection addresses and OpenSea links.
- Watch, Mute and Remind me buttons on alerts and cards, with the active state in green.
- A new main menu with Tokens, NFTs and My alerts, and separate NFT alert settings for all collections and watched ones.
- Groups can watch tokens and collections with /watch. Group settings open in the admin's DM.

### Changed

- The main menu no longer has a launchpad button.
- New bot profile descriptions.
- Card images load faster and more reliably.

## v0.1.0 (2026-10-17)

- Telegram bot: six alerts, onboarding, menus, token cards, watchlist, group and channel feeds.
- Alert header: the alert name now sits on its own bold line above the ticker.
- Token images are padded to a square, uploaded once per token and reused, on alerts and token cards.
- Supply shares in alerts are bare percentages, such as `60.1M (6.0%)`; `/help` explains them.
- PUMPING leads with how much it pumped.
- Hot now ranks tokens by trades in the last 24 hours, or 7 days when nothing traded, and names the window.
- Near bonding lists unbonded tokens that traded in the last 7 days and are at 10% or more of the curve, highest first.
- Just bonded is now Recently bonded.
- Token cards use the alert layout. Curve tokens show 24h volume and trades; bonded tokens show when they bonded.
- Bonded token cards show the current market cap from the token's Uniswap pool.
- Refresh on a token card works once every 15 seconds per person.
- Two-column main menu. Groups & channels moved into Settings and Community into Help.
- Launch floods: when a launchpad has more than 10 launches in 5 minutes, NEW TOKEN alerts for it are grouped into one message per minute.
