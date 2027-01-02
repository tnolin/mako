# MAKO

![MAKO](docs/images/banner.webp)

[![CI](https://github.com/tnolin/mako/actions/workflows/ci.yml/badge.svg)](https://github.com/tnolin/mako/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

MAKO sends real-time alerts for memecoins and NFTs on Ink to Telegram. It is open source.

MAKO reads launches, trades, mints and sales from the chain, as normalized events from [ink-indexer](https://github.com/tnolin/ink-indexer), and looks up other Ink tokens on [DexScreener](https://dexscreener.com/ink). Join the community: [@MakoOnInk](https://t.me/MakoOnInk).

## Quick start

    pnpm install
    cp .env.example .env    # set DATABASE_URL (an ink-indexer database), TELEGRAM_BOT_TOKEN and LINKS_BASE_URL; OPENSEA_API_KEY and OPERATOR_TELEGRAM_ID are optional
    pnpm start

## What's inside

| Path | What it does |
| --- | --- |
| [`src/rules`](src/rules) | Turns launchpad events and pool swaps into token alerts: NEW TOKEN, BONDING, PUMPING, BONDED, DEV SELL, BIG BUY/SELL, MCAP TARGET |
| [`src/nft`](src/nft) | Collection state, mint and market rules, watches, mint reminders, OpenSea item reads |
| [`src/delivery`](src/delivery) | Routing, queue, per-chat throttling, overflow summaries, admin notices |
| [`src/stats`](src/stats) | `/stats` charts: figures, queries and the image renderer |
| [`src/menus`](src/menus) | Button screens: menu, Tokens, NFTs, cards, watched and muted lists, alert settings, groups and channels |
| [`src/platforms/telegram`](src/platforms/telegram) | grammY bot, HTML rendering, sending |
| [`scripts/deploy`](scripts/deploy) | systemd units, Caddy, backups for a single VPS |

## Platforms

MAKO currently works with:

- **InkyPump:** memecoin launches, bonding progress, and trading in each token's Uniswap pool after it bonds.
- **ink.fun:** memecoin launches, bonding progress, and trading in each token's Uniswap pool after it graduates.
- **Tsunami:** memecoin launches, bonding progress, and trading in each token's Calamari pool after it graduates.
- **Hookit:** tokens launched on Hookit.fun, the Uniswap v4 launchpad with programmable hook combinations.
- **Chimera:** new Chimera-404 collections, and trades of each collection's token from launch. Trade buttons open HyperBloom.
- **Sentry:** tokens launched on Sentry (V4 and V5), against ETH or a tokenized stock, and their trades from launch.
- **DexScreener:** any other token with a pool on Ink: card, search by name, watching, PUMPING and MCAP TARGET.
- **HyperBloom:** Trade and Chart buttons open the token there, with its chart, a sell check and the best price across Ink's exchanges. NEW TOKEN alerts, and InkyPump and ink.fun tokens, open the launchpad. It also provides the [token check](https://docs.hyperbloom.xyz/api-reference/token-check): token alerts and token cards show its warnings, PUMPING alerts of dangerous tokens are dropped unless the chat watches the token, and `/t` and `/watch` lists mark them. A dangerous token has a Chart button.
- **OpenSea:** NFT collection details, floors, listings, rarity ranks and mint schedules. View and Buy buttons open OpenSea.
- **NFTX:** collections with an NFTX market on Ink: pool price, sales, listings and auctions. View and Buy buttons open NFTX for these.

## Alerts

### Token alerts

Feed alerts start off for new users, groups and channels. Watched tokens have their own switches and thresholds for BONDING, PUMPING, BONDED, DEV SELL and BIG BUY/SELL, on by default, under Token alerts → Watched Alerts.

| Alert | When it fires |
| --- | --- |
| NEW TOKEN | A token launches, unless its creator has 10 or more launches and none bonded. A Sentry token is not announced when its creator has 10 or more earlier Sentry launches. It is also not announced when it is the creator's 3rd or later Sentry launch in 24 hours, when the creator launched the same name or ticker before, or when 10 or more earlier tokens have the name. When more than 10 launch on one launchpad within 5 minutes, they are grouped into one message per minute until it slows down. Chimera launches are announced by NEW COLLECTION instead. |
| BONDING | A token's bonding curve passes 80% or 90%. A 50% mark can be turned on in My alerts. |
| PUMPING | On the curve: the curve rises 15 points or more within 10 minutes, at most once an hour per token in each chat. In a pool (after bonding, or from launch for Hookit, Chimera and Sentry tokens): the market cap rises 20% or more over its lowest point in the last 10 minutes (15%, 30% or 50% can be chosen), once until the rise falls back under 5%. Feeds get it from a $50K market cap (adjustable); the floor doesn't apply to watched tokens. A token from none of the launchpads follows the pool rule, at most once an hour per token in each chat, and reaches feeds only with $25,000 of 24-hour volume, $5,000 of 1-hour volume and $10,000 of liquidity. |
| BONDED | A token fills its curve and its liquidity moves to a Uniswap pool. |
| DEV SELL | The wallet that created a token sells some of it, on the curve or in its pool. |
| BIG BUY / BIG SELL | One trade of 5% or more of the token's bond target, or, in a pool (after bonding, or from launch for Hookit, Chimera and Sentry tokens), of its pool's liquidity and worth at least $1,000. 2.5% or 10% can be chosen in My alerts. |
| MCAP TARGET | A watched token's market cap reaches the target set with `/watch <token> <amount>`. Sent once, then the target is cleared. |

**Links only** is a per-chat setting, off by default, for tokens without an X, Telegram or website link: New Tokens skips their NEW TOKEN alerts, and All Tokens skips every token alert for them, DexScreener tokens included. The filter never applies to watched tokens.

A token from none of the launchpads under Platforms has PUMPING and MCAP TARGET, checked about once a minute.

### NFT alerts

#### All collections

When turned on: Every collection that passes MAKO's quality checks. When turned off: Only receive alerts on NFTs you watch.

| Alert | When it fires |
| --- | --- |
| UPCOMING MINT | A new mint or NFTX auction is scheduled. |
| MINT STARTING | A mint's public stage opens, or an NFTX auction starts. |
| MINTED | A watched collection's total mints passes your chosen threshold (for example, 50% is 50 of 100 mints), or a watched auction's minimum bid rises 25% or more. |
| SOLD OUT | A collection mints out completely, or an NFTX auction ends. |
| NEW COLLECTION | A collection launches on Chimera or opens on NFTX. |

#### Watched only

These alerts are only for NFTs you added to your watchlist.

| Alert | When it fires |
| --- | --- |
| UNDER FLOOR | An item lists 20% or more under floor. |
| RARE LISTING | A top 10% item lists near floor. |
| FLOOR MOVE | The floor moves 20% or more in 24 hours. |
| SWEEP | One wallet buys 5 or more items in 10 minutes. |
| BIG SALE | An item sells for 0.1 ETH or more, and at least 2x its floor. |
| SOLD | An item sells for 0.05 ETH or more. |
| REMINDERS | A message 15 minutes before each mint stage, and 1 hour before an auction you follow ends. |

Each alert can be turned off, and its image hidden, in My alerts. MCAP TARGET has no switch or image setting: it goes only to whoever set the target.

## Watching and muting

- **Any Ink token:** An address, `$TICKER` or name finds any token with a pool on Ink. When several share it, MAKO lists them by 24-hour volume and asks which one. A verified token opens directly, and with two or more verified only those are listed. Verified NFT collections are found the same way by name, and count in feed alerts, mint lists and rankings.
- **Watching:** For tokens and NFTs on your watchlist, MAKO sends token alerts and the NFT alerts under All collections even when they are turned off. The Watched NFT alerts (UNDER FLOOR, RARE LISTING, FLOOR MOVE, SWEEP, BIG SALE, SOLD and REMINDERS) send for a watched collection only while they are turned on.
- **Market cap target:** `/watch $GOBLO 500k` watches the token and sends MCAP TARGET when its market cap reaches $500K. An amount below the current market cap alerts when it drops to it. Amounts read like `500k`, `1.5m`, `$500k` or `500000`. A new amount replaces the old one, and the Watched tokens list shows it. A token can be named by address, `$TICKER` or name.
- **Upcoming launches:** A launch announced by name can be watched before it has a contract address, from its watch link or `/watch <name>`. MAKO sends the address when the project's announcement gives it, and the watch becomes a normal token and NFT watch.
- **Stop watching:** The token or NFT can still appear in your feeds.
- **Muted:** MAKO sends no alerts on tokens or NFTs that you mute. If a muted item is on your watchlist, it is removed automatically.
- **Remind me:** Available for an NFT's upcoming mint stages and NFTX auctions. Select Remind me to get a notification 15 minutes before each mint stage, or 1 hour before an auction ends, without adding the collection to your watchlist.

## Menus and settings

- **Tokens:** Alerts and lists for tokens launched on Ink.
- **NFTs:** Alerts and lists for NFT collections on Ink.
- **My alerts:** Choose which alerts MAKO sends you.
- **Token alerts:** Choose which token alerts you receive.
- **NFT alerts · All collections:** Alerts for every collection that passes the quality checks.
- **NFT alerts · Watched only:** Alerts for NFTs on your watchlist.

## Commands

| Command | What it does |
| --- | --- |
| `/start` | Opens the menu in a private chat, or a deep link to a token, a watch, an NFT watch, a mint reminder or a chat's settings. In a group, shows the setup guide. |
| `/menu` | Opens the main menu (private chat). |
| `/alerts` | Opens My alerts (private chat). |
| `/help` | Shows the help pages. |
| `/deletedata` | Asks for confirmation, then deletes your settings, watchlist, mutes and queued alerts (private chat). |
| `/t <token>` | Looks up a token by address, `$TICKER` or name. |
| `/watch <token or collection> [mcap]` | Watches a token or an NFT collection by name, `$TICKER` or address, with an optional market cap target for a token. Group admins can use it for the group. |
| `/nft <collection> [1h\|24h\|7d\|30d]` | Shows a collection's card with its sales over the chosen window (default 24h). |
| `/nft <collection> <id>` | Looks up one NFT. |
| `/stats [name] [chart] [24h\|7d\|30d\|90d]` | Sends a chart of Ink, all tokens or NFTs, a launchpad, a token or a collection (default 30d). Its buttons change the chart; in a group, only for the person who asked. |
| `/setup` | Makes the topic or chat where it runs the default for alerts; topics set with `/route` keep their alerts (group admins). |
| `/route` | Picks which alerts go to the topic where it runs (group admins). |

## Group setup

1. Tap Add to group or channel in the menu, and make MAKO an admin so it can post in topics.
2. In the topic where alerts should go, send /setup.
3. Want different alerts in different topics? Send /route in another topic and pick which alerts go there.
4. All alerts start off. Tap Open settings to turn some on, or send /watch to get a token's or collection's alerts.

### Tips

- Give each alert type its own topic, like New tokens, Bonding and Mints, so chat doesn't bury them.
- Close alert topics so only MAKO can post there.
- In busy groups, turn images off to keep alerts compact.
- Use /watch for the tokens and collections your community cares about, so market alerts stay focused.

## Privacy

MAKO is an open source project built to store as little data as possible. It does not store personal information like your name, username, phone number or messages. MAKO only stores your Telegram user ID, to remember your notification settings, the tokens and NFTs you watch or mute, your mint reminders, and the alerts queued for you (kept for 90 days). MAKO also keeps public X handles for wallets their owners have posted publicly, to show them on buy and sell cards.

An address, ticker or name that MAKO can't answer from its own data is sent to DexScreener to look it up, without anything about you. To check a token for an alert, a list or a card, only the token address is sent to HyperBloom.

You can delete your data in Settings → Delete my data. Server backups are deleted after 14 days.

## How it works

```text
 ink-indexer: indexer.events (confirmed)
        │  poll every second
        ▼
 rules ──► cards ──► bot.deliveries (queue) ──► sender ──► Telegram
 (token rules, NFT rules      ▲  per-chat throttles, late drop, summaries
  over collection state)      │
 menus (grammY) ─ settings, watches, mutes ─┘
```

## Documentation

- [Architecture](docs/architecture.md)
- [Deployment](docs/deploy.md)
- [Reliability](docs/reliability.md)
- [Decision records](docs/adr)
- [AGENTS.md](AGENTS.md), for coding agents

## Contributing, security and license

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). MIT licensed, see [LICENSE](LICENSE).
