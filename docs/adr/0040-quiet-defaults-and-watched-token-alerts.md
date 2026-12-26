# 0040. Feed alerts off by default, and settings for watched tokens

Date: 2026-12-26
Status: Accepted

## Context

New users, groups and channels started with every token alert on, and DMs with the All collections NFT alerts on too. A watched token sent every token alert, with no switch for any of them.

## Decision

- A new user, group or channel starts with every token alert and every All collections NFT alert off. Watched NFT alerts, MINT REMINDER, MCAP TARGET and announcements keep their defaults.
- Stored rows keep the feeds they had: migration `0016` writes the previous default into each feed switch a row lacks.
- `settings.watched` holds the alerts of watched tokens: a switch for BONDING, PUMPING, BONDED, DEV SELL and BIG BUY/SELL, the BONDING marks, the BIG BUY/SELL percentage and the PUMPING gain. The token alerts screen controls the feed only.
- Everything in `settings.watched` is on by default. A DM starts at every BONDING mark and 5%. A group or channel starts at the default marks and 5%.
- A row without `watched` takes the values that applied to its watched tokens: its PUMPING gain, and in a group or channel its BONDING marks and BIG BUY/SELL percentage. The block is stored on the row's next save.
- Images have one switch per alert, on the token alerts screen, for feed and watched tokens.

## Consequences

- A watched token's switches don't remove a feed alert: a chat with the feed on receives it through the feed.
- Groups & channels lists every chat where the user is an admin, so each tap calls `getChatMember` once per chat.
