# 0048. A group or channel can open launchpads from Trade

Date: 2026-12-30
Status: Accepted
Extends: 0044

## Context

ADR 0044 sends most Trade buttons to HyperBloom. A group or channel may want its members to trade on the token's launchpad.

## Decision

- Chat settings carry `links`: `hyperbloom` (the default) or `launchpad`. Any other stored value reads as `hyperbloom`.
- With `launchpad`, Trade on token alerts and on `/t` cards carries the `new` mark of ADR 0044, so the redirect opens the launchpad and still reads no database.
- The setting is read when an alert or card is sent or edited. If the read fails, the message goes out with the normal link.
- Tokens on no launchpad open HyperBloom. A flagged token has no Trade button. DMs, warnings, NFT links, labels and click logging do not change.
- The setting is changed in the database. A settings menu can set the same field.

## Consequences

- A button on a message already sent keeps its link until the message is edited or refreshed.
