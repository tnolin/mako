# 0035. Links only filter and held alerts

Date: 2026-12-22
Status: Accepted

## Context

Chats can skip tokens without an X, Telegram or website link. Sentry lists a token's links about 30 seconds after the launch, in a `launchpad.details` event, so a Sentry launch has no link when its first alerts are queued.

## Decision

- The setting is per chat: Off, New Tokens or All Tokens. A watched token is never filtered.
- A token's links are those on its launch, merged with any details event already stored. A token with no launch event has the links DexScreener reports in the check that builds its alert, which its card shows; its alerts are never held.
- For a launchpad marked `linksAfterLaunch`, an alert the chat filters, for a token with no link yet and an event within 60 seconds of the launch, is queued with `needsLink` and a `send_after` of 60 seconds after the launch. A details event with a link releases every row held for the token at once. At the deadline a row that still needs a link is skipped.
- A grouped NEW TOKENS card holds single entries the same way and waits up to 60 seconds after its minute.
- An alert released from a hold sends after the chat's pending NEW TOKEN for the token, single or grouped, whatever their priority. So does any alert of a `linksAfterLaunch` token queued for a filtered chat, with or without links yet: with New Tokens, a trade is not held itself but follows the held NEW TOKEN. A NEW TOKEN that is sent, skipped or failed holds nothing back. While alerts wait on it, it sends at the most urgent priority among them, so a busy chat does not push them past their window. Chats with the filter off keep the priority order.
- A grouped card whose last held entry gets its links goes back to the usual 30 seconds after its minute.
- Once a link is known, alerts for the token are queued with no hold.
- A held pool PUMPING counts for its once-per-rise only when it is released. While it waits, no second one is queued beside it. A held curve PUMPING that is dropped does not count toward the hourly limit.
- Alerts dropped for want of links are not counted in the throttled notice.

## Consequences

- A hold survives a restart, because it is stored in the delivery row.
- Chats with the filter off get NEW TOKEN with no delay.
- In a filtered chat, while a grouped NEW TOKENS card waits for its minute, those alerts for its tokens wait with it.
- Under All Tokens, a Sentry trade alert in the seconds before the details event arrives with that delay.
- A token whose links are listed more than 60 seconds after its launch gets no alert for its first 60 seconds in a filtered chat.
