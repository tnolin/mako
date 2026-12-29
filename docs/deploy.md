# Deploying MAKO and ink-indexer

One VPS runs Postgres, the indexer, the bot and Caddy (ADR 0009). You buy the server in step 1, write the secrets in step 6 and set up DNS in step 8.

## 1. Server

- A single Ubuntu 24.04 VPS with 2 vCPUs, 4 GB RAM and about 40 GB of disk. Turn on your provider's backups and snapshots if it offers them.
- A sudo user that logs in with your SSH key. Cloud images usually ship one, such as `ubuntu`. Install your key with `ssh-copy-id <user>@<ip>` and confirm that key login works before going on.
- Note the connect times to the RPCs and Telegram:

```bash
for h in rpc-qnd.inkonchain.com ink.drpc.org rpc-gel.inkonchain.com api.telegram.org; do
  curl -s -o /dev/null -w "$h connect=%{time_connect} ttfb=%{time_starttransfer}\n" https://$h
done
```

## 2. Base system

Run the rest of this guide as root (`sudo -i` from your sudo user). Keep your current SSH session open until a new key login works after the restart below.

Ubuntu's cloud image ships `/etc/ssh/sshd_config.d/50-cloud-init.conf` with `PasswordAuthentication yes`, and sshd uses the first value it reads, so the hardening goes in a drop-in that sorts before it:

```bash
apt update && apt -y upgrade && apt -y install unattended-upgrades ufw git curl ca-certificates rclone
[ -f /var/run/reboot-required ] && reboot   # then reconnect, `sudo -i`, and continue from the next line
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nX11Forwarding no\n' > /etc/ssh/sshd_config.d/00-hardening.conf
systemctl restart ssh
sshd -T | grep -Ei '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin|x11forwarding) '   # all four: no
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable
```

`ufw` is the firewall.

## 3. Software

- Postgres 18 from the PGDG apt repository (https://www.postgresql.org/download/linux/ubuntu/).
- Node 24 LTS from NodeSource, then `corepack enable`.
- Caddy from its official apt repository (https://caddyserver.com/docs/install#debian-ubuntu-raspbian).

## 4. Users and checkouts

Both checkouts belong to root, including their `.git` directories. A service user can write only to `node_modules` and to its home directory (`/var/lib/<user>`), so code that runs as a service can't change what root or postgres later run. Git runs as root with hooks disabled.

```bash
groupadd --system ink
useradd --system --gid ink --home-dir /var/lib/ink-indexer --create-home --shell /usr/sbin/nologin ink-indexer
useradd --system --gid ink --home-dir /var/lib/mako --create-home --shell /usr/sbin/nologin mako
git clone https://github.com/tnolin/ink-indexer.git /opt/ink-indexer
git clone https://github.com/tnolin/mako.git /opt/mako
git -C /opt/mako -c core.hooksPath=/dev/null -c advice.detachedHead=false checkout <mako tag>
install -d -m 0755 /usr/local/lib/mako
install -m 0755 -o root -g root /opt/mako/scripts/deploy/backup.sh /usr/local/lib/mako/backup.sh
install -m 0755 -o root -g root /opt/mako/scripts/deploy/update.sh /usr/local/sbin/mako-update
install -D -m 0644 /opt/mako/scripts/deploy/journald-retention.conf /etc/systemd/journald.conf.d/retention.conf
systemctl restart systemd-journald && systemd-analyze cat-config systemd/journald.conf | grep -i MaxRetentionSec
```

## 5. Postgres

```bash
sudo -u postgres psql -c "create database ink"
sudo -u postgres psql -c "create role indexer login" -c "create role mako login"
sudo -u postgres psql ink -c "create schema indexer authorization indexer" -c "create schema bot authorization mako"
sudo -u postgres psql -c "grant create on database ink to indexer, mako"
sudo -u postgres psql -c "create role restore login nosuperuser nocreaterole nocreatedb"
```

The `grant create` is needed because each service's migration runs `create schema if not exists`, which checks CREATE on the database even when the schema already exists.

Peer auth, no passwords. Add to `pg_ident.conf`:

```
ink   ink-indexer   indexer
ink   mako          mako
restore   postgres   restore
```

And add these lines to the top of `pg_hba.conf`:

```
local   ink   indexer   peer map=ink
local   ink   mako      peer map=ink
local   scratch   restore   peer map=restore
```

`restore` runs the restore drill (see Restore drill). It has no superuser, CREATEROLE or CREATEDB rights and belongs to neither `mako` nor `indexer`, so a restored dump can't run code with their rights or the postgres user's.

Keep `listen_addresses = 'localhost'`, then `systemctl reload postgresql`.

## 6. Secrets

Write the env files from each repo's `.env.example`. systemd reads them as root, so only root needs access:

```bash
install -d -m 0750 -o root -g ink /etc/ink
install -m 0600 -o root -g root /dev/null /etc/ink/indexer.env
install -m 0600 -o root -g root /dev/null /etc/ink/mako.env
```

`/etc/ink/indexer.env`: `DATABASE_URL=postgres:///ink`, `PGHOST=/var/run/postgresql`, `PGUSER=indexer`, `INK_RPC_WS_URLS=`, `INDEXER_SOURCES=`, `SENTRY_DSN=…`, `SENTRY_RELEASE=…`.

`INDEXER_SOURCES` is a comma-separated list of the platforms the indexer follows. Empty means every platform the release knows; the names are listed in ink-indexer's `.env.example`.

`/etc/ink/mako.env`: `DATABASE_URL=postgres:///ink`, `PGHOST=/var/run/postgresql`, `PGUSER=mako`, `TELEGRAM_BOT_TOKEN=…`, `INKYPUMP_REF_CODE=…`, `HYPERBLOOM_REF_CODE=…`, `LINKS_BASE_URL=https://go.makobot.xyz`, `OPENSEA_API_KEY=…`, `SENTRY_DSN=…`, `SENTRY_RELEASE=…`, and `HYPERBLOOM_API_KEY=…` for the token check before PUMPING alerts.

`OPENSEA_API_KEY` is the same key as the indexer's: the bot's NFT card and Trending list spend the indexer's shared request budget through `indexer.opensea_take` and `indexer.opensea_block`, which `grants.sql` (step 7) grants to the `mako` role with `EXECUTE` only. Without a key those screens say details are unavailable. Optional: `OPERATOR_TELEGRAM_ID` (the Telegram user id that may add and confirm upcoming launches, verify addresses, link wallets to X handles with `/kol add <@handle> <address>` and `/kol remove <address|@handle>`, and send announcements; empty turns those commands off), `NFT_ALERTS_SINCE` (Unix seconds; NFT events with an earlier block time never alert, and the default is the time the bot first ran with NFT rules) and `BUTTON_COLOURS=0` (alert switches read `: on` and `: off` instead of showing green).

`/etc/ink/backup.env`, from `scripts/deploy/backup.env.example`: an S3-compatible bucket, its endpoint, rclone's provider name for the service, and a key that can only read and write that bucket. Give the bucket a lifecycle rule that deletes objects 13 days after upload.

```bash
install -m 0600 -o root -g root /dev/null /etc/ink/backup.env
```

postgres.js reads the socket directory and role from `PGHOST` and `PGUSER` when the URL has no host.

## 7. Indexer

Check out the latest `indexer-v*` release tag of ink-indexer. `events-v2` is the event schema version mako builds against, not a deploy tag.

```bash
cd /opt/ink-indexer && git -c core.hooksPath=/dev/null -c advice.detachedHead=false checkout <indexer tag>
for d in . apps/* packages/*; do [ -f "$d/package.json" ] && install -d -o ink-indexer -g ink "$d/node_modules"; done
sudo -u ink-indexer pnpm install --frozen-lockfile
cp /opt/mako/scripts/deploy/ink-indexer.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now ink-indexer
journalctl -u ink-indexer -f   # backfill from block 45,252,770 to head
sudo -u postgres psql ink -f /opt/mako/scripts/deploy/grants.sql
```

## 8. Bot, redirect and backups

DNS: point an `A` record for `go` at the server IP, not proxied. Only `go.makobot.xyz` points at this server; the website on `makobot.xyz` is hosted elsewhere.

Caddy has no request rate limit without a plugin, so the redirect is limited at the firewall instead. Anyone can request a link. Add these rules to the `*filter` section of `/etc/ufw/before.rules` (IPv4) and `/etc/ufw/before6.rules` (IPv6, limited per /64), before each file's `COMMIT`, then `ufw reload`. They drop new connections to port 443 beyond 30 a minute from one address. Requests on an open connection are not counted; the cap on click writes below bounds what those can cost.

```
-A ufw-before-input -p tcp --dport 443 --syn -m hashlimit --hashlimit-name go-redirect --hashlimit-mode srcip --hashlimit-above 30/minute --hashlimit-burst 30 -j DROP
```

In `before6.rules`:

```
-A ufw6-before-input -p tcp --dport 443 --syn -m hashlimit --hashlimit-name go-redirect --hashlimit-mode srcip --hashlimit-srcmask 64 --hashlimit-above 30/minute --hashlimit-burst 30 -j DROP
```

The bot also skips click logging while more than 20 click writes are in flight, and deletes click rows after 90 days.

```bash
cd /opt/mako
for d in . apps/* packages/*; do [ -f "$d/package.json" ] && install -d -o mako -g ink "$d/node_modules"; done
sudo -u mako pnpm install --frozen-lockfile
cp scripts/deploy/Caddyfile /etc/caddy/Caddyfile && systemctl reload caddy
cp scripts/deploy/mako-bot.service scripts/deploy/mako-backup.service scripts/deploy/mako-backup.timer /etc/systemd/system/
install -d -m 0700 -o postgres -g postgres /var/backups/mako
systemctl daemon-reload && systemctl enable --now mako-bot mako-backup.timer
```

## Updating

The bot applies its database migrations when it starts. If a release changes `scripts/deploy/grants.sql`, run it again as in step 7.

1. Take a snapshot of the server at your provider. Delete the previous one first.
2. `sudo mako-update <ink-indexer|mako> <tag>` asks for the snapshot, then checks out the tag as root with git hooks off, installs as the service user, refreshes the root-owned copies of `backup.sh` and `mako-update` from the new tree and restarts.
3. Check `journalctl -u <unit>` and the bot, then delete the snapshot. Never keep it longer than 14 days: it holds user data, and `/help` says backups are deleted after 14 days.

To roll back, restore the snapshot. Checking out the previous tag without restoring it leaves queued NFT alert and reminder rows that the older bot can't send; they fail or age out within 30 minutes.

### A release that adds a platform

An indexer release can add a platform to the ones `INDEXER_SOURCES` names. With `INDEXER_SOURCES` empty, the first start after the update follows the new platform from the cursor onward with none of its earlier history. To bring it in with its history, keep it out of the live service until it has been backfilled. The blocks and backfill sources below are placeholders. `--sources` takes backfill source names, which can differ from the platform name: the `opensea` platform's are `nft-mints,nft-sales`. A launchpad's include `v4-swaps` beside its own name (`inkfun` is `inkfun,v4-swaps`), and the release's changelog names a new platform's.

1. Before `mako-update ink-indexer <tag>`, set `INDEXER_SOURCES` in `/etc/ink/indexer.env` to the platforms that already run, without the new one. The running service logs them at start. If the journal has no such line (it keeps 14 days), they are the platforms the running release lists in `/opt/ink-indexer/.env.example`, so read that file before you update:

   ```bash
   journalctl -u ink-indexer -o cat | grep '"msg":"sources"' | tail -1
   ```

2. Run `mako-update`, then backfill the new platform beside the running service. The service user can't read `/etc/ink/indexer.env`, so the backfill runs as a transient systemd unit that loads the file as root and then runs as `ink-indexer`. `<start block>` is the first block the platform has data from, and `<end block>` comes from the cursor (`sudo -u postgres psql ink -tc "select block from indexer.cursors where source = 'inkypump'"`), at or below it:

   ```bash
   since=$(date '+%F %T')
   sudo systemd-run --unit=ink-backfill --collect --uid=ink-indexer --gid=ink \
     -p EnvironmentFile=/etc/ink/indexer.env -p WorkingDirectory=/opt/ink-indexer \
     -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
     /usr/bin/node --import tsx apps/indexer/src/main.ts backfill \
     --from <start block> --to <end block> --sources <backfill sources>
   journalctl -u ink-backfill --since "$since" -f
   ```

   A first backfill from a platform's start takes hours on public RPC endpoints (the NFTX one took 6 h 10 min for 9.25M blocks), with the indexer running meanwhile, and at the default log level it prints the block ranges that held events and an `rpc calls` summary every 10 minutes, so long quiet stretches are normal. It has finished when the journal shows `"msg":"backfill done"` and systemd then logs `ink-backfill.service: Deactivated successfully` (exit status 0); press Ctrl-C to leave `journalctl`. A failure ends with `Failed with result 'exit-code'`, and the lines before it, `"level":"error","msg":"backfill failed"` among them, give the error. Do not go on to the next step after a failure. If the endpoints refuse a block for 10 minutes, the error gives the `--from`, `--to` and `--sources` to resume with. `--collect` unloads the unit after a failed run too, so the same command can be run again.

3. Backfill the tail. Stop the service so the cursor stops moving, read the cursor again, and run the same command with `--from` set to the first run's `--to` plus 1 and `--to` set to the cursor block. When it has finished, add the platform to `INDEXER_SOURCES` and start the service:

   ```bash
   systemctl stop ink-indexer
   sudo -u postgres psql ink -tc "select block from indexer.cursors where source = 'inkypump'"
   # backfill the tail as in step 2, then add the platform to INDEXER_SOURCES in /etc/ink/indexer.env
   systemctl start ink-indexer
   ```

### A skipped or paused source

When the database refuses one source's rows as bad data, the indexer runs that span again without the source, so the other sources keep their rows, and records a skip. If the same source fails again within its next two spans that carried its data, or an event refers to a launch that was never stored, the source is paused: the live service leaves it out, also after a restart, until the pause is cleared. A skip needs no clearing.

Each skip and pause is a row in `indexer.quarantine`, a warning (skip) or an error (pause) in Sentry, and a log line that carries the replay steps. Skip rows are never cleared, so the list below grows over time. Open pauses are the rows with `cleared_at` empty:

```bash
journalctl -u ink-indexer -o cat | grep -E 'paused from block|skipped blocks'
sudo -u postgres psql ink -c "select id, source, kind, mode, from_block, to_block, replay_sources, created_at from indexer.quarantine where kind = 'skip' or cleared_at is null order by id"
```

What a paused source stops:

- a launchpad source (`inkypump`, `inkfun`, `tsunami`, `hookit`, `sentrylauncher`): that launchpad's launches and curve trades. Pool swaps of its bonded tokens continue through `v4` for pools already registered.
- `v4`: pool swaps and burns for every launchpad. Launches and curve trades continue.
- `nft`: chain mints, burns, sales and Chimera launches. The OpenSea services keep running.
- `nftx`: NFTX collections, prices, sales, listings and auctions, and the floor stops combining NFTX prices.

The steps are the ones in the log line and the Sentry report. Each backfill runs beside the service as a transient unit, like the backfill above; set `<from_block>` from the row and `<replay_sources>` to its `replay_sources` value:

```bash
since=$(date '+%F %T')
sudo systemd-run --unit=ink-backfill --collect --uid=ink-indexer --gid=ink \
  -p EnvironmentFile=/etc/ink/indexer.env -p WorkingDirectory=/opt/ink-indexer \
  -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
  /usr/bin/node --import tsx apps/indexer/src/main.ts backfill \
  --from <from_block> --to <to block> --sources <replay_sources>
journalctl -u ink-backfill --since "$since" -f
```

`<to block>` is a block at or below the cursor, read as in the section above. Wait for `"msg":"backfill done"` before the next step.

**A paused source**, once the cause is fixed and released:

1. Deploy the fixed release with `mako-update`. The source stays paused through the restart.
2. Run the backfill above with `--from <from_block>` and `--to` a block at or below the cursor, beside the running service. For a launchpad source, `replay_sources` includes `v4-swaps`, so the swaps of pools it registered during the pause are read.
3. Stop the service, read the cursor, run the backfill again with `--from` set to the previous `--to` plus 1 and `--to` set to the cursor block, then clear the pause and start the service. `quarantine clear` is short, so it runs in the foreground and prints its result in the terminal; it logs `quarantine cleared`, or `no open pause`, and refuses a name that is not a source:

   ```bash
   sudo systemctl stop ink-indexer
   sudo -u postgres psql ink -tc "select block from indexer.cursors where source = 'inkypump'"
   # backfill the tail as above, then:
   sudo systemd-run --pipe --collect --uid=ink-indexer --gid=ink \
     -p EnvironmentFile=/etc/ink/indexer.env -p WorkingDirectory=/opt/ink-indexer \
     -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
     /usr/bin/node --import tsx apps/indexer/src/main.ts quarantine clear <source>
   sudo systemctl start ink-indexer
   ```

**A skip** of `inkypump`, `v4` or `nft` is replayed beside the service, with no stop and no clear: run the backfill with `--from <from_block> --to <to_block> --sources <replay_sources>`. For `inkypump` also run it with `--from <from_block> --to` a block at or below the cursor and `--sources v4-swaps`.

**A skip** of `inkfun`, `tsunami`, `hookit`, `sentrylauncher` or `nftx` replays to the cursor, because these sources follow only the curves or collections they loaded, so a launch from the skipped span would lose its later events. Run the backfill with `--from <from_block> --to` a block at or below the cursor and `--sources <replay_sources>` beside the service. Then stop the service, read the cursor, run it again with `--from` set to that `--to` plus 1, `--to` set to the cursor block and the same sources, and start the service. There is no `quarantine clear`.

**A backfill row** (`mode` is `backfill`) is a resume note for a backfill run, and never paused the service. Run the `resume with` command from its log line or report; it needs no clear.

### Moving an existing server to the root-owned layout

> **Operator note (upgrading to 0.6.0):** run this migration once before using `mako-update` for any later release. `mako-update` and the root-owned layout replace `scripts/deploy/update.sh` and user-owned checkouts, so a server on the old layout cannot update until it has moved.

One-time, for a server set up with checkouts owned by the service users. It replaces both checkouts with fresh root-owned clones, so nothing written under the old trees carries over. Run it as root.

Set the release to deploy first. The block checks out these tags, so they must differ from the ones running now (`SENTRY_RELEASE` in each env file). The block refuses to start if an env file is missing, a tag is unset, a tag equals the running one or a tag doesn't exist on GitHub. After a successful install it writes each tag to `SENTRY_RELEASE` in its env file.

```bash
mako_tag=v0.6.1
indexer_tag=indexer-v0.7.1
```

```bash
(
  set -euo pipefail
  for r in mako ink-indexer; do
    if [ $r = mako ]; then env=/etc/ink/mako.env tag=${mako_tag:-}; else env=/etc/ink/indexer.env tag=${indexer_tag:-}; fi
    [ -n "$tag" ] || { echo "set mako_tag and indexer_tag first" >&2; exit 1; }
    [ -f "$env" ] || { echo "missing $env" >&2; exit 1; }
    running=$(grep -h -m1 '^SENTRY_RELEASE=' $env | cut -d= -f2 | tr -d "\"'" || true)
    [ "$tag" != "$running" ] || { echo "$tag is already running: set a different tag" >&2; exit 1; }
    git ls-remote --exit-code https://github.com/tnolin/$r.git "refs/tags/$tag" >/dev/null || { echo "no tag $tag in $r" >&2; exit 1; }
  done
  systemctl stop mako-bot ink-indexer mako-backup.timer
  for r in mako ink-indexer; do
    if [ $r = mako ]; then env=/etc/ink/mako.env tag=$mako_tag; else env=/etc/ink/indexer.env tag=$indexer_tag; fi
    mv /opt/$r /opt/$r.old
    git clone https://github.com/tnolin/$r.git /opt/$r
    git -C /opt/$r -c core.hooksPath=/dev/null -c advice.detachedHead=false checkout "refs/tags/$tag"
    (cd /opt/$r && for d in . apps/* packages/*; do if [ -f "$d/package.json" ]; then install -d -o $r -g ink "$d/node_modules"; fi; done)
    (cd /opt/$r && sudo -u $r pnpm install --frozen-lockfile)
    sed -i '/^SENTRY_RELEASE=/d' $env
    echo "SENTRY_RELEASE=$tag" >> $env
  done
  install -d -m 0755 /usr/local/lib/mako
  install -m 0755 -o root -g root /opt/mako/scripts/deploy/backup.sh /usr/local/lib/mako/backup.sh
  install -m 0755 -o root -g root /opt/mako/scripts/deploy/update.sh /usr/local/sbin/mako-update
  cp /opt/mako/scripts/deploy/ink-indexer.service /opt/mako/scripts/deploy/mako-bot.service /opt/mako/scripts/deploy/mako-backup.service /opt/mako/scripts/deploy/mako-backup.timer /etc/systemd/system/
)
systemctl daemon-reload && systemctl start ink-indexer mako-bot mako-backup.timer
```

Once both services are running, remove the old trees with `rm -rf /opt/mako.old /opt/ink-indexer.old`. If the block stops early, the old trees are still in place as `/opt/<name>.old`.

Then create the restore role and its two `pg_ident.conf` and `pg_hba.conf` lines from step 5, and add `X11Forwarding no` to `/etc/ssh/sshd_config.d/00-hardening.conf`.

## Monitoring

Sentry is optional. Set `SENTRY_DSN` (and `SENTRY_RELEASE`) in `/etc/ink/mako.env` to your own Sentry project to get alerts by email. Without it, the same problems appear in the journal (`journalctl -u mako-bot`).

With Sentry, the cron monitor `ink-pipeline` gets a check-in from the bot every minute. It reports `error` when the indexer cursor hasn't moved for 10 minutes, and a missed check-in means the bot or the server is down.

The bot also runs health checks every 5 minutes (ADR 0017) and reports them to Sentry when it's set:

| Check | Level | Fires when |
| - | - | - |
| Indexer events | error | the newest event is more than 60 minutes old |
| Indexer cursor | error | the cursor is more than 100 blocks behind the chain head |
| Bot lag | error | the bot is more than 500 events behind the indexer for 10 minutes |
| Failed deliveries | error | 10 or more failed in the last hour |
| Backup | error | the last good nightly backup is more than 26 hours old, or none is on record |
| Quiet day | info | no alert was sent in 24 hours, at most once a day, with a summary of the day |

Each error opens one Sentry issue per incident, and a `Health recovered` info note follows when it clears. Open incidents are kept in `bot.state` under `health:<check>`, so a restart doesn't repeat them. To get the info notes by email too, add an alert rule for the project that covers info-level issues.

The same reports go to the bot's log, so an instance without `SENTRY_DSN` sees them too. Each report is a `"msg":"health"` line with its `kind` (`error`, `recovered` or `quiet`), the check and the message. Each run writes one `"msg":"health checks"` line with every check's result: `ok`, `failing` or `skipped`.

```bash
journalctl -u mako-bot --since "-1h" -o cat | grep '"msg":"health'
```

## Backups and restore

`mako-backup.timer` runs `scripts/deploy/backup.sh` every night. Each `bot-<date>.dump` holds the `bot` schema and the `indexer` schema, is kept 14 days on the server and 14 days in the bucket, and is about 20 MB.

`backup.sh` writes the time to `bot.state` under the key `backup:last_success` as its last step, only after the dump, the local copy, the off-site copy and the bucket prune have all succeeded. The Backup health check watches it: it fires when the time is more than 26 hours old, or missing. The 26 hours are the 24 between nightly runs plus about 2 hours of slack after the 02:30 UTC start. A new install seeds the key with the install time, so a server alerts if no backup succeeds within 26 hours of install. A restored dump brings back its own, older value, so the check fires until the next nightly backup, which is expected.

```bash
sudo -u postgres psql ink -tc "select to_timestamp(value::bigint) from bot.state where key = 'backup:last_success'"
```

The indexer schema is dumped with its rows except for the raw chain tables `indexer.nft_mints`, `indexer.nft_burns`, `indexer.nft_seadrop_mints` and `indexer.nft_sales`. Their definitions are in the dump and their rows are about 700 MB on a synced instance. Everything else in `indexer` is dumped with its rows: the cursor, collection verdicts, manual marks (`nft_overrides`), OpenSea data and the request budget, and the events table the bot reads.

After restoring on a new server, the four chain tables are empty while the cursor is at its old position. Set `NFT_HISTORY_START_BLOCK` in the indexer's env file to the block your mint history started from (the first stored mint) so collections keep their `legacy` status, then refill the tables:

```bash
since=$(date '+%F %T')
sudo systemd-run --unit=ink-backfill --collect --uid=ink-indexer --gid=ink \
  -p EnvironmentFile=/etc/ink/indexer.env -p WorkingDirectory=/opt/ink-indexer \
  -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
  /usr/bin/node --import tsx apps/indexer/src/main.ts backfill --from <that block> --sources nft-mints,nft-sales
journalctl -u ink-backfill --since "$since" -f
```

Run it before you start the indexer service on the restored server, and start the service once the journal shows `"msg":"backfill done"`. The unit runs as `ink-indexer` with the service's env file, which only root can read.

## Restore drill

The drill runs as the `restore` login from step 5, never as postgres. A dump holds code the `mako` and `indexer` roles control, such as functions in constraints and views, and a superuser restore would run it with full rights. `restore` owns `scratch`, has no CREATEROLE or CREATEDB and is a member of neither role. `--no-owner --no-privileges` leaves ownership and grants out of the restore, and the comparison queries run as `restore` too.

From the local dump:

```bash
sudo -u postgres createdb -O restore scratch
sudo -u postgres pg_restore -U restore -d scratch --no-owner --no-privileges /var/backups/mako/bot-<date>.dump
sudo -u postgres psql -U restore scratch -c "select count(*) from bot.users"   # compare with ink
sudo -u postgres psql -U restore scratch -c "select count(*) from indexer.nft_overrides"   # compare with ink
sudo -u postgres psql -U restore scratch -c "select * from indexer.cursors"   # compare with ink
sudo -u postgres dropdb scratch
```

From the off-site copy, as if the server were lost. The subshell keeps the credentials out of your shell:

```bash
(set -a; . /etc/ink/backup.env; set +a
 export RCLONE_S3_PROVIDER="${S3_PROVIDER:-Other}" RCLONE_S3_NO_CHECK_BUCKET=true RCLONE_S3_ENDPOINT="$S3_ENDPOINT" \
   RCLONE_S3_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" RCLONE_S3_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY"
 rclone lsf ":s3:$S3_BUCKET"                                            # at most 14 bot-<date>.dump files
 rclone copyto ":s3:$S3_BUCKET/bot-<date>.dump" /var/backups/mako/offsite.dump)
chown postgres /var/backups/mako/offsite.dump
sudo -u postgres createdb -O restore scratch
sudo -u postgres pg_restore -U restore -d scratch --no-owner --no-privileges /var/backups/mako/offsite.dump
sudo -u postgres psql -U restore scratch -c "select count(*) from bot.users"   # compare with ink
sudo -u postgres psql -U restore scratch -c "select count(*) from indexer.nft_overrides"   # compare with ink
sudo -u postgres dropdb scratch && rm /var/backups/mako/offsite.dump
```

Retention: provider backups and snapshots hold user data too, so keep none longer than 14 days; delete the update snapshot once the update is verified. `pg_dump` files are deleted after 14 days on the server and in the bucket, where the lifecycle rule also expires them. journald keeps 14 days of logs.
