# 0035. Links only filter and held NEW TOKEN alerts

Date: 2026-12-22
Status: Accepted

## Context

Chats can skip tokens without an X, Telegram or website link. Sentry lists a token's links about 30 seconds after the launch, in a `launchpad.details` event, so a Sentry launch has no link when its NEW TOKEN is queued.

## Decision

- The setting is per chat: Off, New Tokens or All Tokens. A watched token is never filtered.
- A NEW TOKEN from a launchpad marked `linksAfterLaunch` is queued for a filtered chat with `needsLink` and a `send_after` of 60 seconds after the launch. A details event with a link releases it at once. At the deadline a row that still needs a link is skipped.
- A grouped NEW TOKENS card holds single entries the same way and waits up to 60 seconds after its minute.
- Other alerts are not held. They use the links known when they are queued.

## Consequences

- A hold survives a restart, because it is stored in the delivery row.
- Chats with the filter off get NEW TOKEN with no delay.
- Under All Tokens, a Sentry trade alert in the seconds before the details event is skipped.
- A token whose links are listed more than 60 seconds after its launch gets no NEW TOKEN in a filtered chat.
