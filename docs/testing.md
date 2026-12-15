# Testing and upgrading TsukiBot

## Offline checks

Use the latest Node 26 LTS (minimum 26.13.0). After upgrading from Node 22 or 24, reinstall dependencies with `npm ci` before starting the bot. For offline tests in a fresh checkout, run the following.

```sh
npm ci --ignore-scripts
npm test
npm audit --omit=dev
```

Ethereum address checks and ENS lookups use `keccak-256` from `node:crypto`. Custom OpenSSL builds can omit it. Run `node --test test/ethereum.test.js` to verify the runtime against known checksums and ENS hashes. If the digest is unavailable, use an official Node 26 LTS build.

Tests use fake Discord interactions, synthetic prices and disposable PostgreSQL databases through PGlite. The optional `TSUKIBOT_TEST_DB` setting runs the storage tests on an empty PostgreSQL database named `tsuki_ci`. This creates a schema and leaves the test rows in that database. CI uses a disposable PostgreSQL 16 service.

## Try it in Discord

Use a separate application, a test guild and a database named `tsukibot_dev`. For local development, a PostgreSQL login that owns that database can initialize the tables on first launch. Configure `devToken`, `dbUser`, `tsukibot` (database password) and `dbAddress` in an untracked JSON file. In PowerShell you can select that file and run the following.

```powershell
$env:TSUKIBOT_KEYS_FILE = 'C:\path\to\dev-keys.json'
npm run deploy:dev -- --guild YOUR_TEST_GUILD_ID
npm run dev
```

The registration command replaces that application's commands in the chosen guild. Development uses simulated BTC and ETH quotes. External commands, including charts and AI, can still contact their providers when configured. The dashboard and chart servers use ports 8090 and 8086 respectively. Choose a different dashboard port if production uses the same host.

- Use `/help`, `/usage health` and `/cg coins:id:bitcoin id:ethereum`. Check the test label and the age. Use an autocomplete result to test a shared ticker.
- Set `/portfolio set coin:id:bitcoin amount:2 cost:100`, export the CSV and cancel a clear. Add and remove BTC from a watchlist that also contains WBTC.
- Check `/alert test` and `/alert history` with DMs open and closed. Test snoozing, repeating and retrying. The static development prices will stay fixed. The offline suite exercises actual threshold changes and failed delivery.
- Create a price schedule, preview it privately, pause it, resume it and delete it. Set `TSUKIBOT_DEV_JOBS=true` **only in a test environment** to enable development deliveries. This can send real Discord DMs and channel posts. Jobs are off by default in development.
- With Chromium available, try `/c query:ethusd 4h private:true` and change the interval twice. The latest request should win.
- From the owner account, open a dashboard link once, verify reuse fails and run `/usage revoke`. Try a prune preview and cancel. A regular user should be denied access.
- Use `/privacy erase:true` only with a disposable account when testing deletion.

## PostgreSQL and Compose

Back up the existing database, historical tag file, caches and operator configuration before an upgrade. Stop older bot workers before switching. The first migration copies existing watchlists once. Ambiguous tickers keep a legacy marker until an exact ID is saved. Legacy `tags.json` imports once on a production start if present in the working directory. For Compose, mount an existing file read-only at `/app/tags.json` for that first start. The bot stores future tag changes in PostgreSQL.

**New Compose installations** use separate credentials. Set `POSTGRES_ADMIN_PASSWORD` for bootstrap administration and `POSTGRES_PASSWORD` for the restricted runtime role, matching the `tsukibot` field in `common/keys.api`. Make the key file readable by the container's non-root user. The bot gets that file read-only. The new `bot_cache` volume holds generated files separately from the key. Copy any metadata you want to keep into that volume or run the metadata crawler there. The Compose project keeps its existing `pgdata` volume name.

**Existing Compose installations** retain the current database administrator password until you change it in PostgreSQL. Use that existing administrator credential as `POSTGRES_ADMIN_PASSWORD` and choose a new, distinct runtime password. Set `POSTGRES_PASSWORD` and the keys file to the runtime value. With the new Compose configuration, start only the database and run the migrations once as the administrator.

```sh
docker compose up -d postgres
docker compose exec postgres psql -v ON_ERROR_STOP=1 -U bigboi -d tsukibot -f /docker-entrypoint-initdb.d/20-additions.sql -f /docker-entrypoint-initdb.d/30-upgrade.sql -f /docker-entrypoint-initdb.d/40-runtime.sql
docker compose up -d --build bot
```

Fresh volumes run those scripts automatically. The role creation script preserves existing role passwords. On a non-container host use the same order with `docs/schema-additions.sql`, `src/schema.sql` and `docs/runtime.sql`. Start with a database named `tsukibot` and a schema containing the legacy profiles table. For a fresh database apply `docs/base.sql` first. Supply `TSUKIBOT_RUNTIME_PASSWORD` to psql, then set `TSUKIBOT_DB_USER=tsuki_runtime` and `TSUKIBOT_SKIP_DDL=true` in the bot environment. Keep migration credentials out of the bot.

Re-register production commands with `npm run deploy` after setting `ownerGuild`. The bot keeps basic commands available during database recovery. Check `/usage health` after restarting. The Docker image uses the default seccomp profile and a sandboxed Chromium. Some hosts block Chromium's user namespaces. Check actual chart rendering on the target host.

## Operational boundaries

- Alerts use DM delivery only. Triggering creates a durable private delivery. Retries use a lease and Discord nonces. A crash between sending and committing can still duplicate a message after Discord's deduplication window. Use the delivery ID to recognize repeats. Repeated delivery failures pause schedules and notify the creator. Sent deliveries expire after 30 days. Failed DMs remain available for retry or deletion.
- Quotes older than `MAX_QUOTE_AGE_MS` (default one hour) cannot drive alerts or portfolio subtotals. A sampled feed can miss crossings. The bot checks alerts each minute and normally refreshes top coins every 30 minutes.
- `TSUKIBOT_FAST_ALERT_REQUESTS` sets an optional UTC daily cap on additional CoinGecko requests for faster sampling. It defaults to zero and stays disabled in development. With a positive cap, `/alert add fast:true` requests extra one-minute checks. Each batch of up to 100 assets counts once, even on failure. Normal sampling continues after the cap. The cap covers additional requests only.
- The default dashboard listens on loopback. `/livez` reports liveness. `/healthz` and `/readyz` report readiness. For remote access isolate the backend behind a trusted TLS reverse proxy, set `TSUKIBOT_DASHBOARD_URL` to the HTTPS origin and have the proxy overwrite `X-Forwarded-Proto` with `https`. A non-loopback bind also needs `TSUKIBOT_DASHBOARD_PROXY=true`. Restrict inbound access to the proxy and exclude query strings from access logs.
- Usage retention is opt-in through `usage.retentionDays`. Existing usage rows, logs and prior exports need a separate review. `/usage prune` previews a bounded selection. User erasure excludes shared server content, external systems and short-lived AI accounting. Protect backups and dispose of them under your retention rules.
- AI cost and CoinGecko credits are estimates. Configure spending limits with providers. Optional AI coin suggestions and alert commentary default off. The standalone `node getCoinMeta.js` crawler uses API calls and checkpoints every 25 coins. Restarting resumes the checkpoint. With database configuration it records attempts in the same usage reports. Never run it as part of an offline test.
