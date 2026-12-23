# 0037. Operator announcements

Date: 2026-12-23
Status: Accepted

## Context

The operator needs to send news and updates to the chats MAKO serves. Recipients must be able to opt out, a message must reach each chat once, and it must not delay alerts.

## Decision

- Announcements are operator commands in the bot. Each one picks its audience: DMs, groups, channels or a mix.
- A preview is stored in `bot.announcements`. Send sets `sent_at` and queues one `bot.deliveries` row per chat in one transaction, so a second tap or a restart queues nothing more. The dedupe key is `announce:<id>`.
- The rows use the existing sender, with the lowest priority of all and no late window: every pending alert goes first, and an announcement waits instead of being dropped.
- A blocked user or removed chat is handled as for an alert. A closed main thread skips that chat's announcement and leaves its alerts as they are.
- Each row keeps the Telegram message id. `/unannounce` deletes those messages and clears the id of each one deleted, so running it again takes the ones left over. A message in a chat that blocked or removed MAKO, or that moved to a new chat id, can never be deleted: its id is cleared too and the chat is reported as unreachable.
- Buttons open `/a/<id>/<n>` on the link server. The tap is logged as `announce_click` with the announcement and button number.
- Announcements are On for every chat unless its settings say otherwise.

## Consequences

- Nothing new is stored about users beyond the setting.
- Send and tap counts come from `bot.deliveries` and `bot.user_actions`, so they are kept for 90 days.
- A large audience takes longer than an alert: the sender's limit is 25 messages a second, shared with alerts.
