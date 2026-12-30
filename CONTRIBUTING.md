# Contributing

Outside pull requests open once our contributor license agreement (CLA) is in place. Until then, please open an issue to report a bug or suggest a change.

## Development

- Node 22.12 or later and pnpm 12.
- `pnpm install`, then `pnpm test`. Tests start a throwaway Postgres automatically, or use `TEST_DATABASE_URL` if set. The tests create four databases named after that one (`<name>_1` to `<name>_4`) and drop the `bot` and `indexer` schemas in them, so the database user needs permission to create databases. `DATABASE_URL` is never used for tests.
- `pnpm lint`, `pnpm typecheck` and `pnpm format`.

## Smoke test without Telegram

`pnpm smoke` runs commands, button taps and stored events through the bot's own handlers and prints every Bot API call as one JSON line. Nothing is sent to Telegram, so it needs no account or bot token. `DATABASE_URL` must point at a local database that holds the `indexer` events, such as the one `pnpm db:dev` starts in ink-indexer. The run writes to the `bot` schema of that database: rows for fake user `1` (and group `-1001`), the command counters and, with `OPENSEA_API_KEY` set, the OpenSea cache. Prices, RPC and OpenSea are read as in the running bot.

```
pnpm smoke "/start" "/t 0x…"        # a private chat
pnpm smoke --chat group "/setup"    # a supergroup with user 1 as admin
pnpm smoke --tap "t:r:0x…"          # a button tap, by its callback data
pnpm smoke --event 123456           # the cards the rules make for stored event 123456
```

Each Trade button also prints `trade_target`, the page the link redirects to. The exit code is 1 when a handler logs an error. `--event` shows how each alert looks. It does not choose recipients or apply the poller's launch-flood, NFT backfill cutoff, late-write and PUMPING re-arm checks, so it can print a card the bot would not send. Use `scripts/queue-from.ts` for the full path.

## Rules

- Write the failing test first.
- Conventional commit messages: `feat:`, `fix:`, `docs:`, `test:`, `chore:`, `ci:`, `refactor:`.
- CI (lint, typecheck, tests, secret scan, dependency audit, CodeQL and the name check) must pass before merge. The name check reads repository secrets, so pull requests from forks skip it with a warning.
- Never commit secrets or `.env` files. `.env.example` lists every variable with an empty value.
- Record significant technical decisions as a dated ADR in `docs/adr/`.
- Minor versions (0.x.0) get a GitHub Release with highlights; patch versions are tagged and listed in the CHANGELOG.

## Writing style

- Write for outside developers. Use plain technical wording: name the exact thing and what it does.
- No metaphors or figures of speech (a check "reports", not "catches"; a range is "doubled", not "regrown"; an endpoint is "suspended", not "benched").
- No first person in docs or comments; say "MAKO", "the indexer" or "the source".
- Comments explain why the code works as it does. Do not restate what the code says, and do not record how a change came about.
- Commit messages and PR titles are short and conventional: `type(scope): what changed`, under about 60 characters.
- CHANGELOG entries say what changed for someone using the project, one change per line, in plain words.
- Docs state what the project does, not what it is not or how it compares.
- Prefer a list or a table to a paragraph longer than about five sentences.
