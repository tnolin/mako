# 0045. Watch and Remind me answer with a pop-up in groups

Date: 2026-12-29
Status: Accepted

## Context

Watch and Remind me on cards in groups and channels were links to a start payload. Every tap left the chat and opened MAKO's DM, including for people who already use MAKO.

## Decision

- On a group, supergroup or channel card, Watch and Remind me are callback buttons with the data `g:<start payload>`. One handler serves all of them.
- The tap acts for the person who tapped, on their own list, never for the chat.
- A user of MAKO gets a pop-up. A second tap never removes the watch.
- A person with no user row, or who blocked MAKO, is sent to the DM with the same start payload, through the `url` of `answerCallbackQuery`. The tap creates no user; `/start` does.
- The card is shared, so a tap sends no message and never edits it.
- Start links are unchanged: cards already posted and shared links use them.

## Consequences

- A blocked user is known only after a send to them has failed. Until then their tap adds the watch and shows the pop-up.
- A Watch tap on the card of a collection MAKO has no events for adds the watch, as the same button does in a DM.
