# 0028. Backup success check

Date: 2026-12-01
Status: Accepted

## Context

The nightly backup (`scripts/deploy/backup.sh`) runs at 02:30 UTC as a systemd timer. When it failed, nothing reported it: the dump, the off-site copy or the bucket prune could stop working and the first sign would be a restore that needed a backup that was not there. [ADR 0017](0017-health-checks.md) already reports outages from the bot's 5-minute checks.

## Decision

- `backup.sh` records the time of its last success in `bot.state`, under the key `backup:last_success`, as its last step. The script stops at the first failing command, so only a run in which the dump, the local copy, the off-site copy and the bucket prune all succeeded is recorded.
- Migration `0010` inserts the key with the migration time unless a value is already there, so a server has a value from its first start and a new server alerts if no backup succeeds within 26 hours of install.
- The bot has a fifth health check, `backup`. It reports an error, through the incident and recovered flow of ADR 0017, when the recorded time is more than 26 hours old (`Health: no good backup for <age>`), or is missing or not a number (`Health: no good backup on record`). It sends `Health recovered: nightly backup older than 26 hours (lasted <age>)` when a newer time lands.
- 26 hours is the 24 hours between nightly runs plus about 2 hours of slack after the 02:30 UTC start. The timer is persistent, so a run missed while the server was down is made up when it starts.
- No new table. The key does not start with `health:`, so the incident reader never takes it for an incident.

## Consequences

- A failed or skipped backup reaches Sentry and the bot's log within 5 minutes of the 26-hour mark.
- A failed bucket prune leaves the time unrecorded, so it raises the alert after 26 hours even when that night's dump and off-site copy succeeded.
- A restore brings back the older value stored in its dump, so the check fires until the next nightly backup runs.
