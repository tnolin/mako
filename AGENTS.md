# AGENTS.md

## Layout

- `src/rules`: one file per token alert. Each turns an indexer event, plus that token's history, into candidate cards. `stats.ts` holds the pure trade math, and `pump-arm.ts` the re-arm state of PUMPING after bonding.
- `src/nft`: NFT alerts. `state.ts` is the in-memory collection state, `rules/mint.ts` and `rules/market.ts` the rules, `policy.ts` the thresholds and limits, `watches.ts` the watches, mutes and reminders, `opensea.ts` the live item reads.
- `src/cards`: the platform-neutral `Card` type and money formatting (ADR 0002).
- `src/delivery`: `poller.ts` (events to `bot.deliveries`), `recipients.ts` (who gets what: feeds, watches, mutes, thresholds, caps), `sender.ts` (queue drain and throttles), `notices.ts` (admin DMs), `retention.ts`.
- `src/platforms/telegram`: grammY bot, card rendering, sending, error classification.
- `src/menus`: button screens. All settings live in DMs, including a group's; `/setup`, `/route` and an admin's `/watch` run in groups.
- `src/history.ts` and `src/stats/queries.ts`: the only SQL that reads the indexer. They may read what `scripts/deploy/grants.sql` grants: `indexer.events`, `indexer.cursors` and, for `/stats`, `indexer.v4_pools`, `indexer.v4_pool_hours_all` and `indexer.nft_days`.
- `src/stats`: `/stats` charts. `parse.ts` reads the command and button data, `token.ts`, `nft.ts` and `market.ts` work out the figures, `render.ts` draws the image (ADR 0047).
- `docs/adr`: dated decision records. Read them before changing behaviour they cover.

## Conventions

- `shortcut:` comments mark deliberate simplifications. Each names its limit and the upgrade path. Search for `shortcut:` before scaling a part of the system.

## Writing style

- Write for outside developers. Use plain technical wording: name the exact thing and what it does.
- No metaphors or figures of speech (a check "reports", not "catches"; a range is "doubled", not "regrown"; an endpoint is "suspended", not "benched").
- No first person in docs or comments; say "MAKO", "the indexer" or "the source".
- Comments explain why the code works as it does. Do not restate what the code says, and do not record how a change came about.
- Commit messages and PR titles are short and conventional: `type(scope): what changed`, under about 60 characters.
- CHANGELOG entries say what changed for someone using the project, one change per line, in plain words.
- Docs state what the project does, not what it is not or how it compares.
- Prefer a list or a table to a paragraph longer than about five sentences.

## Commands

- `pnpm test`: all tests. A throwaway Postgres starts automatically unless `TEST_DATABASE_URL` is set.
- `pnpm lint`, `pnpm typecheck`, `pnpm format`, `pnpm db:migrate`, `pnpm start`.
- `scripts/check-names.sh` runs in CI as the `guard` job, reading the `GUARD_PATTERN` and `GUARD_ALLOW` repository secrets. It is the same file as ink-indexer's: change it there first, then copy it here unchanged.
- Local data: run ink-indexer's `pnpm db:dev` and point `DATABASE_URL` at that database. MAKO adds its `bot` schema next to `indexer`.
- `pnpm tsx --env-file=.env scripts/export-fixture.ts <name> --token <address>` exports real events as a test fixture.

## Adding an alert

1. Add the kind to `AlertKind`, `PRIORITY`, `ALERT_LABEL`, `ALERT_DESC` and the preset in `src/settings.ts`. A token alert also goes in `TOKEN_ALERTS` and `ALERT_HELP`; an NFT alert goes in `NFT_ALL_ALERTS` or `NFT_WATCHED_ALERTS`, with its thresholds in `src/nft/policy.ts`.
2. Write the rule in `src/rules/<alert>.ts` (tokens) or `src/nft/rules/` (NFTs) with tests, and register it in `src/rules/index.ts`. A token rule that applies after bonding also goes on the swap path there: `swapCtx` loads a pool swap's context, and the swap rules sit beside the trade rules.
3. Its settings row and routing button come from `ALERTS`, and the button callback patterns in `src/menus/alerts.ts`, `src/menus/start.ts` and `src/menus/chats.ts` are built from `ALERT_PATTERN` in `src/settings.ts`, so they need no edit. A threshold needs a picker in `src/menus/alerts.ts`. Describe its format in the PR.

## Adding a launchpad

1. Add an entry to `LAUNCHPADS` in `src/launchpads.ts`: name, trade URL, referral parameter, referral page and env var.
2. The indexer must emit its events with that `launchpad` key. No rendering code changes.
