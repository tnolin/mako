# 0034. Watching an upcoming launch

Date: 2026-12-21
Status: Accepted

## Context

A project can announce a launch days before it has a contract address. People want to be told the address the moment it is known. Tokens and collections can copy a launch's name, supply and artwork, so a name never identifies the official contract.

## Decision

A launch is watched by name. The address is added by hand, from the project's own announcement, and only then does anything go out.

| Part | Rule |
| - | - |
| Operator | The Telegram user id in `OPERATOR_TELEGRAM_ID`. Only that user, in a private chat, can use `/upcoming` and `/live`. Anyone else, or an empty setting, gets what any unknown command gets. |
| `/upcoming` | Adds or updates a launch: name, X link, optional website, description, image. The slug is the name in lowercase letters and digits joined with `_`, at most 40 characters. A slug equal to the first part of an existing redirect path is refused. |
| Watching | The watch link `?start=u_<slug>`, the short link `<LINKS_BASE_URL>/<slug>`, or `/watch <name>`. A name that equals a launch, ignoring case, spaces and punctuation, comes before tokens and collections. It counts toward the 50 watched NFTs. |
| `/live` | Reads each address over RPC: it must have code. A DN404 pair is found from either address. The operator sees both addresses with their names and symbols, the announcement and the number of recipients, and confirms within 10 minutes. |
| Confirm | One transaction stores the addresses, turns every upcoming watch into a token watch and an NFT watch and deletes it (a watch the person already had stays as one), and queues one card per watcher. Paused, removed and blocked destinations get nothing. The card has the highest queue priority and ignores the chat's alert settings. |
| Correction | `/live` after a confirmation with other addresses replaces them and sends an ADDRESS CORRECTED card. Only the watches Confirm made on the replaced addresses are removed; watches people made themselves stay. |
| Short links | The redirect server answers a slug from memory, refreshed every minute, never from the database. A click is logged as `upcoming_click` with the slug and nothing else. Known bots are not counted. |

Tables: `bot.upcoming`, `bot.upcoming_watches` and `bot.upcoming_followers`, in migration 0013. The followers are the watchers a confirmed launch was sent to, with a record of which watches Confirm made for them.

## Consequences

- A token or collection that shares the name is never alerted on, and no address is stored without the operator's confirmation.
- A confirmation is once-only: the launch row is locked, the stored addresses are compared, and a delivery for the same addresses and destination is never inserted twice.
- A preview waits in memory, so a restart means sending `/live` again.
- A watch made before the launch is a normal token and NFT watch afterwards, with the normal alerts, mutes and limits.
- A new short link is known to the redirect server within a minute.
