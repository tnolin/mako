# 0031. Sentry card warnings and late card edits

Date: 2026-12-19
Status: Accepted

## Context

A Sentry launch can reuse a name, a link or a website, and one wallet can launch repeatedly. Sentry can also list a token's logo and links after the launch, in which case the indexer writes a `launchpad.details` event.

## Decision

Warnings:

- Cards carry `warnings`, shown in bold under the rows. The shared-link check of NEW TOKEN and first-appearance NFT cards reports there.
- A Sentry NEW TOKEN card also warns from the creator's 3rd launch and counts earlier launches with the same name. Copied names are warned about, not blocked.

Late logo and links:

- A delivery stores the id of its Telegram message and whether it is a photo.
- A details event changes the token's queued and sent NEW TOKEN cards. A sent card is marked for an edit. A card that changes while it is being sent is marked too.
- The sender makes edits with the send budget that new alerts leave, under the same per-chat spacing. A chat with an alert ready gets no edit in that pass.
- A text message gets the logo through `editMessageMedia`. A failed edit is logged and not sent again as a new message.

## Consequences

- An edit can trail its details event for as long as the chat has alerts queued.
- A card too long for a photo caption gets its links without the logo.
