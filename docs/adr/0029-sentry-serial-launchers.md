# 0029. Sentry serial launchers

Date: 2026-12-19
Status: Accepted

## Context

Sentry tokens start in a pool and never bond. The serial launcher rule for curve launchpads needs a bonded count, so it does not apply to them ([ADR 0024](0024-hookit-tokens.md)). Sentry launches are cheap to repeat: up to block 64,093,191 one wallet made 2,170 of the 2,909 V4 launches, many copying known tickers, and two wallets made 174 of the first 215 V5 launches. Flood mode counts launches before any rule runs, so those launches would also start floods and fill the NEW TOKENS cards.

## Decision

- A Sentry launch sends no NEW TOKEN when its creator already has 10 or more earlier Sentry launches. V4 and V5 count together. Launches on other launchpads do not count, and other launchpads keep their rule.
- Only NEW TOKEN is affected. Trading alerts, watches and `/t` work for every Sentry token.
- The same launches are left out of the history flood mode reads, so they neither start a flood nor appear on a NEW TOKENS card. The flood query counts at most 10 earlier launches per creator on the `events_launch_creator` index.
- The `dev` row counts the creator's launches on every launchpad and leaves out the bonded count on a Sentry card.

## Consequences

- A creator's later Sentry launches are not announced, whatever the earlier ones did.
- A creator who uses a new wallet for each batch still gets 10 announcements per wallet.
- Counting V4 launches matters: over the same blocks, counting V5 launches alone would announce 62 of the V5 launches instead of 37.
