# TsukiBot adversarial review

**11 December 2026 · [43a1555](https://github.com/EthyMoney/TsukiBot/tree/43a1555185f294cac0e757afd82026f0c919847c) · 39 commands, 67 command paths**

**Release recommendation** — Fix private alert delivery, sensitive logging, asset identity and quote accuracy first. These issues affect people who use the commands as documented. Preserve pending alerts across delivery failures and show when price data is stale.

The review found **11 P1, 15 P2 and 1 P3 findings**. The locked test suite passed on Node 26, yet the failure simulations produced a public alert after a DM failure, a watchlist edit that corrupted another symbol and three commands that returned no reply while reporting success.

[Privacy and security](#privacy-and-security) · [Prices and portfolios](#prices-identity-and-portfolio-correctness) · [Delivery and data loss](#delivery-recovery-and-data-loss) · [Deployment](#deployment-and-maintenance) · [Rollout and features](#suggested-rollout-and-features) · [Test coverage](#coverage-and-verification)

| Priority | What to change first | What users should experience |
|---|---|---|
| P1 · Privacy | Keep alerts private, remove sensitive data from telemetry, minimize data sent to AI | A closed DM never makes a target public. Clearing a holding leaves no copy of its amount in analytics. |
| P1 · Accuracy | Preserve asset IDs and quote units, validate prices and freshness | The selected coin, venue, currency and observation time stay visible and consistent. |
| P1 · Reliability | Persist notifications until delivery, await replies, fix scheduled job accounting | Failures are visible, retryable and measured. |
| P2 · Deployment | Restore supported Node compatibility, reduce permissions, update dependencies, persist tags | A fresh install works with the documented runtime and survives container replacement. |

**How to read the findings.** “Reproduced” means a local test with synthetic data or an installed dependency demonstrated the behavior. “Code review” means the cited implementation supports the finding, but I did not reproduce the production condition. P1 indicates private data exposure, misleading financial output or lost deliveries. P2 covers broken workflows, operational risk and defense in depth. P3 covers narrower usability and maintenance issues. References use the reviewed revision.

## Privacy and security

### 01 · P1 · A private price alert can appear in the original channel

**Reproduced.** When a DM failed, the bot sent the original channel a user mention and an embed titled “BTC is above $95,000.00”. Any error fetching the user or sending the DM triggers this path. The command confirms a DM and uses an ephemeral response. The guide says alerts are private, then mentions the channel fallback further down. A transient Discord error is enough to change the audience. [Confirmation](../main.js#L3166-L3176) · [Delivery](../main.js#L3340-L3372) · [Guide](../common/commands.md#L154-L168)

Default to DM only. Provide a private failed-delivery inbox, a test-DM button and an explicit opt-in for any channel fallback. Keep even an opted-in public notice generic unless the user explicitly requests price details. Verify closed DMs, network errors, deleted channels and lost membership.

### 02 · P1 · Ephemeral commands leave identifiable copies outside the reply

**Reproduced.** A synthetic portfolio change stored the coin and amount together with the user ID in `usage_events`. An AI question retained its text. The console separately prints the username and complete command arguments. Analytics truncates strings to 300 characters and stores numbers intact. This includes alert targets, wallet queries, tag links and translation text. Autocomplete can retain an unsubmitted search. Deleting a holding only affects `holdings`. The guide discloses option collection, and pruning is manual. [Console](../main.js#L5404-L5412) · [Dispatch](../main.js#L5735-L5742) · [Event writer](../src/telemetry.js#L363-L400) · [Searches](../src/telemetry.js#L449-L479) · [Export](../main.js#L5448-L5475) · [Retention](../README.md#L66-L69)

Use a per-command allowlist before logging, buffering or exporting. Record command, result, latency and coarse counts. Exclude amounts, targets, wallet identifiers, raw questions, translations and links. Review the separate system events and tag/watchlist logs too. Provide an owner-controlled retention period, an informed cleanup plan for existing records and a user-facing privacy summary. A regression test should assert that a synthetic sensitive value never reaches the console, SQL parameters, report or CSV. [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)

### 03 · P1 · Alert-specific data enters a shared AI answer

**Code review.** With Anthropic configured, the first matching alert supplies its direction and exact target to the model. All alerts on that coin share the result for the scan and up to 30 minutes. A later user may receive commentary about the wrong move, and the model could echo the first target. This is a risk in the data flow. I did not observe a live model disclosing a target. Ordinary failed ticker lookups can also send free text to the model even outside explicit AI commands. [Shared work](../main.js#L3323-L3338) · [Cache](../main.js#L4376-L4410) · [Prompt](../src/ai.js#L570-L595) · [Suggestions](../main.js#L4250-L4275)

Generate shared commentary solely from public market facts keyed by asset and observation time. Compose target and direction locally. Make automatic AI enrichment configurable and disclose it where users enter data. Test two users with opposite directions and verify the provider request contains neither target.

### 04 · P2 · The invite, database role and container grant unnecessary authority

**Verified configuration.** The fixed invite points at the original app even on a fork. Its permission mask includes Manage Roles, Manage Guild, Manage Channels and Manage Messages. The only gateway intent is Guilds. The README advertises malicious-file protection, but the active bot has no incoming message or attachment scanner. Remove that claim. Generate the invite from the running application and request only the permissions used by active features. [Invite](../main.js#L447) · [Client](../main.js#L4962) · [Features](../README.md#L16-L40) · [Discord permission definitions](https://docs.discord.com/developers/topics/permissions)

Compose sets the bot login as the PostgreSQL bootstrap superuser. It also mounts the credentials directory read-write and deliberately disables Docker's default seccomp filter to accommodate Chromium. The non-root process and browser sandbox are useful safeguards. Create a migration role and a restricted runtime role, move secrets to read-only storage, and isolate rendering or test a narrower container profile with the browser sandbox enabled. [Connection](../main.js#L166-L170) · [Compose](../docker-compose.yml#L41-L127) · [Postgres image](https://hub.docker.com/_/postgres) · [Docker seccomp](https://docs.docker.com/engine/security/seccomp/)

### 05 · P2 · Dashboard links remain usable for the whole session

**Code review.** Loopback is the default, and the dashboard sets HttpOnly, SameSite and no-referrer. The sign-in URL token itself becomes the cookie and remains valid, normally for 12 hours. The optional LAN mode generates HTTP links. The cookie lacks Secure. Anyone holding the original link during its lifetime has report access. All application team members are included as admins and default recipients, as documented. [Tokens and cookie](../src/telemetry-dashboard.js#L244-L303) · [URL](../main.js#L342-L345) · [Recipients](../main.js#L5016-L5026) · [Link creation](../main.js#L5523-L5535)

Keep loopback as the default. Require HTTPS for remote access, exchange a short-lived single-use code for a distinct revocable session, suppress link previews and redact query strings from logs. Separate aggregate reporting from raw export and prune permissions. Verify that a second redemption fails while the first session still works. [OWASP session guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) · [Cookie attributes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie)

### 06 · P2 · Two production dependency paths contain affected ws releases

**Verified.** `npm audit --omit=dev` reported two high-severity entries associated with one [ws advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr). The locked tree resolves Discord's WebSocket dependency to 8.21.3 and CCXT's to 8.21.0. Puppeteer already resolves 8.23.0. The advisory lists 8.23.0 as fixed for this major. This establishes package exposure only. No live reachability or exploitation was tested. [Lockfile](../package-lock.json#L1663) · [Exchange guard](../test/ccxt-exchanges.test.js#L9-L35)

Update both affected paths, test a compatible override if necessary, and rerun the audit plus gateway and exchange smoke tests. Avoid blindly accepting the forced CCXT downgrade suggested by npm.

## Prices, identity and portfolio correctness

### 07 · P1 · Selecting an asset can silently select a different one

**Reproduced.** Two distinct ETH choices returned the same value, `eth`. Choosing the second resolved to Ethereum, the first match. The tracked metadata contains **2,056 case-insensitive ticker groups with multiple distinct slugs**, including six BTC and thirteen ETH entries. That is a property of the snapshot, not a count of live collisions. Autocomplete also offers coins beyond the market cache to `/info`, `/mc` and `/convert`, whose lookups only scan cached markets. [Picker](../main.js#L5161-L5247) · [Resolver](../main.js#L2745-L2811) · [First match](../main.js#L2921-L2934) · [Trending](../main.js#L3074-L3083)

`/cg` can silently substitute a fuzzy match. `/trending` joins a name to a price by symbol. `/movers` starts from IDs but shortens labels to six characters. A saved portfolio or alert preserves the ID **after** this initial selection. Return a stable, typed ID from autocomplete, distinguish fiat codes and exchange pairs, and ask before substituting ambiguous text. Show name and source ID on confirmation. Reuse the resolver for every applicable command. [Price matching](../main.js#L954-L1012) · [Display](../main.js#L1058-L1063)

### 08 · P1 · Exchange prices can use the wrong quote or percentage

**Reproduced with fixture tickers.** These are deterministic transformations inside the bot. Live exchange availability was not tested.

| Request or fixture | Observed result | Correction |
|---|---|---|
| [Bitfinex](../main.js#L1234-L1268) ETH/USD | Fetched ETH/USDT and labeled it USD | Keep requested and returned quote currencies distinct. Label any accepted substitution. |
| [Kraken](../main.js#L1282-L1294) BTC/JPY | Requested BTC/USD instead | Apply defaults only when `vs` is absent. The same always-true inequality pattern appears on [Binance](../main.js#L1434-L1444) and [Poloniex](../main.js#L1398-L1408). |
| [Poloniex](../main.js#L1416-L1423) with unified `percentage: 1` and raw `dailyChange` | Printed `NaN%` | Read the unified CCXT percentage and handle missing values explicitly. |
| [CryptoCompare](../main.js#L1194-L1204) with ETH/BTC and BTC/USD both up 10% | Printed 20% despite a direct USD change of 21% | Use the direct USD field or compound aligned returns. Identify any CMC fallback. |

Also review [BitMEX](../main.js#L1323-L1378). The hand-built quarterly contract code compares a string month to numbers with strict equality, so the rollover branches do not execute. Derive active instruments and their units from exchange markets. [Funding](../main.js#L1708-L1734) assumes eight hours for unknown intervals and averages raw rates across different periods. Show an unknown interval as unknown and normalize periods before summarizing.

### 09 · P1 · Formatting before calculation can return infinity or distort conversions

**Reproduced.** A token at $0.000000001 made `/convert 1 USD TINY` return `Infinity TINY` instead of one billion units. The conversion helper rounds to eight places and applies a display helper that rounds larger prices to cents. A second round of formatting feeds the divisor. [Single price](../main.js#L681-L707) · [Conversion](../main.js#L1937-L1959) · [Formatter](../src/util/format.js#L27-L35)

Use raw positive finite prices end to end and round once for display. Consolidate the slash command with the [AI conversion helper](../src/ai-tools.js#L145-L170), including zero-price validation, explicit fiat handling and an always-available USD base. Test tiny values, missing rates and round-trip conversions.

### 10 · P1 · Old prices look current and can drive alerts

**Reproduced.** The loader accepted a snapshot timestamped almost at the Unix epoch. A mocked HTTP 200 with an empty market array then replaced a good cache with zero rows. No maximum age protects the alert scan. A minute-by-minute scan reads a market feed refreshed every 30 minutes by default. A price can cross and reverse between samples without triggering. [Schedule](../main.js#L460-L466) · [Alert prices](../main.js#L3262-L3308) · [Disk load](../main.js#L7141-L7163) · [Refresh](../main.js#L7320-L7394)

Track each quote's provider time and last successful refresh. Validate page shape, core assets, data age and coverage before swapping in a snapshot. Keep the last known good cache with a clear age warning. Pause alert decisions on stale data and surface the pause. Describe alerts as sampled observations and show the next expected update. If users need crossings, offer an opt-in faster feed with an explicit cost ceiling.

### 11 · P1 · Partial portfolios can appear complete

**Reproduced in the card template.** When only seven-day performance existed, the headline displayed it as 24h. The valuation excludes missing prices but still labels the result “Total value”. Rows do show missing prices, but an entirely unpriced portfolio can show a $0 total. The donut receives only eight holdings and counts the remainder within those eight. [Valuation](../main.js#L3508-L3537) · [Chart inputs](../main.js#L3575-L3618) · [Labels](../main.js#L7654-L7674)

Show “Priced subtotal · 8 of 10”, omit the total if none can be priced, use the actual timeframe label and combine all remaining holdings into an accurate Other slice. Distinguish today's positions valued at earlier prices from actual investment profit or loss. Keep the text summary useful when image generation fails.

## Delivery, recovery and data loss

### 12 · P1 · Alerts are deleted before delivery

**Reproduced.** When both Discord routes failed, zero pending alerts remained. The atomic delete avoids duplicate claims, but it removes the entire triggered batch before optional AI work and sequential sends. A crash in that window loses the remaining notifications. A missing or non-text fallback channel can also leave the outcome marked successful. [Claim and send](../main.js#L3312-L3375)

Persist a pending notification in the same transaction as the trigger. Use a durable delivery identifier, bounded retries for transient failures and a visible failed state for permanent failures. Keep AI commentary outside the critical delivery path. Test restarts after claim, after sending and before recording the result. Explicitly handle uncertain delivery and possible duplicates.

### 13 · P1 · Scheduled jobs advance on failure and reports overstate success

**Reproduced.** I simulated a failed heatmap upload and an HTTP 503 for Fear & Greed. Both jobs advanced `last_run`, which `/schedule list` calls “last posted”. The second posted an apology and recorded success. The batch advances before the first send, so a restart can skip all remaining posts. The permission check omits Attach Files for heatmaps, yet a permissions failure can permanently remove a job. [Creation and listing](../main.js#L4514-L4608) · [Runner](../main.js#L4634-L4745) · [Fear & Greed](../main.js#L1603-L1645)

Separate `next_due`, `last_attempt` and `last_success`. Claim bounded batches with a recoverable lease and one execution record per job and scheduled time. Preserve the current minute alignment. Await actual sends and treat provider errors as failed attempts. Pause permission failures, notify a manager and allow resume. Test two workers, restart, permission restoration and a failed send. [PostgreSQL queue locking guidance](https://www.postgresql.org/docs/16/sql-select.html)

### 14 · P1 · The dispatcher can report success without a reply

**Reproduced.** In the 68-case dispatcher run every command event was marked `ok`. Three produced no reply under the following conditions.

| Command | Condition | Result |
|---|---|---|
| [`/cmc`](../main.js#L723-L737) | Empty CMC cache | Returned immediately after deferral. A separate $100,000 BTC fixture caused a negative repeat count at [line 779](../main.js#L779-L781), which was logged and swallowed. |
| [`/gas`](../main.js#L2352-L2368) | HTTP 503 | No response. A separate rejected fetch tried to call `send` on a null channel. |
| [`/mc`](../main.js#L2519-L2534) without a coin | HTTP 503 | Unhandled rejection. Dispatch had already recorded success. |

[Dispatch](../main.js#L5743-L5862) also launches exchange, stock, chart, watchlist and other work without waiting for completion. [The response adapter](../main.js#L5130-L5149) catches send errors and resolves. Slow first replies on `/fg`, `/gas`, global `/mc`, `/stats` and database-backed watchlists can miss [Discord's three-second acknowledgment deadline](https://docs.discord.com/developers/interactions/receiving-and-responding).

Defer before I/O. Have each handler return a promise for the completed response and an explicit outcome. Separate queue wait, provider time and send time. Bound network calls and DB pool waits. Run every handler against success, delay, timeout, invalid JSON, permission failure and missing configuration. Assert one acknowledgment, a final response when delivery is possible, and an accurate terminal outcome.

### 15 · P2 · Large multi-coin replies lose data

**Reproduced.** With a fixed BTC row and promotional text disabled, 49 input rows yielded no response. With 50, only the final row was returned. The first segment is cleared from the working string and only the channel branch sends it. The exact boundary depends on formatting. This also affects personal watchlists. [Split](../main.js#L1091-L1119) · [Send](../main.js#L1137-L1168)

Use one paginator for interactions and channels. Include headers, notices and links in the [2,000-character message limit](https://docs.discord.com/developers/resources/message), split only between rows, and await each send. Test an exact boundary, one extra row, multiple pages and blank input. Avoid calling every oversized list a “tbpa”.

### 16 · P2 · Watchlist edits corrupt other symbols

**Reproduced.** Removing `btc` from `{wbtc,btc,eth}` saved `{w,btc,eth}` and returned success. Removal uses substring replacement. Additions allow duplicates, and concurrent reads followed by whole-string overwrites can lose an edit. A delisted ticker can also leave an apparently nonempty profile whose filtered list produces no reply. [Edits](../main.js#L4855-L4937) · [Read path](../main.js#L4785-L4815) · [Schema](TsukiBotDB_Schema#L40-L54)

As an immediate fix, split into exact normalized tokens and use set operations in a transaction. Migrate to one row per user and coin ID with a unique constraint. Preserve ambiguous legacy tickers for user confirmation. Report the actual additions, removals and unknowns. Add a plain-language `/watchlist` entry point while retaining the old commands.

### 17 · P2 · Portfolio removal depends on a fresh lookup and clear is immediate

**Code review.** `amount:0` first resolves a market asset, so a delisted asset or an unavailable provider can prevent removal. It claims success even when no row matched. `/portfolio clear` immediately removes all holdings. Counts and writes for holdings, alerts and schedules are separate queries, which permits concurrent requests to exceed limits. [Set](../main.js#L3406-L3438) · [Clear](../main.js#L3670-L3675) · [Alert cap](../main.js#L3150-L3164) · [Schedule cap](../main.js#L4570-L4580)

Offer `/portfolio remove` populated from saved rows. Check the affected count. Confirm clear with the holding count and a short-lived cancel button. Enforce caps in transactions serialized per user or guild.

### 18 · P2 · Prune confirmation can delete more than previewed

**Reproduced in PGlite.** With one event older than seven days and a second just inside the boundary, the preview showed one. A confirmation 1.2 seconds later deleted two. The button contains a count, but execution only uses the number of days and recomputes the cutoff. [Preview](../main.js#L5495-L5506) · [Confirmation](../main.js#L5660-L5668) · [Queries](../src/telemetry-reports.js#L733-L752)

Bind confirmation to the requesting admin, a fixed UTC cutoff, a snapshot upper event ID and an expiry. Invalidate after use. If the affected selection changes, refresh the preview before deletion. Test both a boundary crossing and a late-arriving historical event.

### 19 · P2 · The watchdog may suppress an alert nobody received

**Reproduced.** A failed DM to every configured recipient still resolved `sendUsageReport` successfully. An empty recipient list also resolves. The watchdog only releases its once-per-day suppression on rejection. The digest and error summary can likewise claim success after zero deliveries. [Sender](../main.js#L5688-L5703) · [Suppression](../src/telemetry-insights.js#L672-L707) · [Outcome](../src/telemetry-insights.js#L853-L872)

Return per-recipient results. Reject zero deliveries, retry failed recipients with backoff and make the last successful owner notification visible locally. The existing watchdog test covers a rejecting sender. Add a test through the actual sending adapter.

## Deployment and maintenance

### 20 · P2 · Supported Node versions fail Ethereum tests

**Reproduced on Windows.** Node 22.22.2, 22.24.0 and 24.15.0 lacked `keccak-256` in `crypto.getHashes()`. Each failed the same six Ethereum tests with “Digest method not supported”. Node 26.15.0 passed. The package allows all four versions and the Dockerfile selects Node 22. Linux image behavior still needs direct verification. [Hashing](../src/util/ethereum.js#L33-L37) · [Engines](../package.json#L75-L78) · [Image](../Dockerfile#L15)

Use a tested portable Ethereum Keccak implementation and keep the known-vector tests on each supported runtime and the built image. SHA3-256 differs from Ethereum Keccak. If keeping a runtime dependency, check the algorithm at startup and disable the affected feature with an actionable explanation. [Node crypto API](https://nodejs.org/api/crypto.html)

**Separate correctness issue.** [ENS lookup](../main.js#L2287-L2316) reports the ETH balance of the registry owner. The registry owner can differ from the wallet address the name resolves to. Use [ENS forward resolution](https://docs.ens.domains/resolution/) and label the resolved address. Distinguish an unset record, an unregistered name and a provider error. Validate transaction and block response shapes before computing confirmations, and format wei using integer arithmetic.

### 21 · P2 · Tag persistence and validation fail in common setups

**Reproduced and code review.** The [documented example](../common/commands.md#L206-L229) `www.google.com` passes [the URL check](../src/util/format.js#L163-L170) but the locked Discord embed builder rejects it as an image URL. The bot uses every link as an image, accepts names that the view/delete branches reject, and assumes a guild in a globally registered command. [Creation](../main.js#L2035-L2094) · [Viewing](../main.js#L2197-L2245) · [Registration](../deploy-commands.js#L271-L280)

The bot acknowledges changes before disk persistence. [Compose](../docker-compose.yml#L86-L93) persists `common` while [the atomic snapshot](../main.js#L2012-L2032) lives in the application root. Recreating the container loses tags by default. Mounting just the file as suggested is a poor fit for atomic replacement.

Move tags into PostgreSQL with guild-scoped uniqueness or mount a persistent data **directory**. Confirm success after the write. Restrict to guilds, validate name and length consistently, normalize HTTP(S) URLs and render non-images as links. Retain the creator/moderator delete checks and default to suppressed mentions in user-derived replies.

### 22 · P2 · First boot and damaged files have inconsistent recovery

**Reproduced in part.** A synthetic password containing `#`, `/` or `?` failed parsing in the locked database driver when interpolated into the connection URL. Pass structured connection fields. Missing `keys.api` causes an exit before environment overrides run, despite the README. The development mode still requires a production token, points to the same database settings and starts a real market refresh after seeding fake prices. [DB initialization](../main.js#L166-L170) · [Configuration](../main.js#L7517-L7585) · [Development](../main.js#L7190-L7258)

A malformed ticker cache triggers append-and-reparse, so invalid contents can prevent boot. Missing metadata initializes to `{}`, which I verified breaks `/info` when it calls `metadata.data.find`. Specific `/mc` uses the same assumption. The tracked metadata normally masks this. [File loading](../main.js#L7465-L7514) · [Ticker writes](../getCoinsCG.js#L47-L48) · [Info](../main.js#L1524) · [Market cap](../main.js#L2630)

Apply environment settings before validation, isolate development data and use schema-checked defaults. Rename bad cache files aside, write replacements atomically and rebuild derived files. Test first run, missing files, truncated JSON, an unavailable logo and a read-only credentials mount.

### 23 · P2 · Shared chart workers can return the wrong context under load

**Code review.** Six browser workers serve interactive charts, portfolio cards and heatmaps. Submissions have no application-level queue bound or per-user fairness. Rapid timeframe clicks edit the same message, so the slowest render can overwrite the latest choice. A portfolio payload expires 60 seconds after enqueue. The screenshot routine does not check the navigation status before capturing the page. [Queue](../main.js#L6355-L6387) · [Buttons](../main.js#L5369-L5397) · [Portfolio renderer](../main.js#L3446-L3474) · [Payload lifetime](../main.js#L7611-L7624)

The Explain action discards the parsed exchange and fetches Binance spot candles, even for a chart explicitly showing a different venue. Its footer does name Binance when used. Skip supplemental statistics unless venue, instrument and interval agree. Escape provider-derived symbols in [portfolio HTML](../main.js#L7657-L7663) and isolate these local renders from third-party pages. [Explanation](../main.js#L5281-L5298) · [Chart identity](../main.js#L5334-L5354)

Coalesce repeated clicks, accept only the latest result, bound waiting time and check for a valid rendered page. Offer a text alternative with symbol, venue, interval and as-of time. Test slow renders, an expired payload and a chart from a non-Binance exchange.

### 24 · P2 · AI limits and CoinGecko credits are estimates

**Reproduced in part.** With $0.05 left on a synthetic $1 budget, two simultaneous AI requests were both admitted. Costs are added after a successful answer. In-flight spend is unreserved, prior calls can go uncounted when a later step fails, and process restarts reset counters as documented. `/why` checks the limit before reading its free cache. [Quota](../src/ai.js#L238-L295) · [Accounting](../main.js#L3753-L3805) · [Tool loop](../src/ai.js#L526-L564) · [Cache](../main.js#L4033-L4056)

CoinGecko reports count recorded `coingecko-call` attempts, including failures, while [coin lists](../getCoinsCG.js#L24-L48), [contract lookups](../coingecko-onchain.js#L54-L68) and [the separate metadata crawl](../getCoinMeta.js#L46-L59) use their own fetch paths. The crawl requests details individually for a full listing and only saves at the end. When sharing a key it can consume a substantial part of the plan without appearing in the bot's [credit totals](../src/telemetry-reports.js#L244-L258).

Use a shared persistent budget ledger, reserve estimated costs, reconcile completed calls even on partial failure, and deduplicate in-flight requests. Serve cached results before charging. Instrument all keyed requests by caller, show estimates separately from actual provider usage and make the crawler resumable.

### 25 · P2 · Human activity, DMs and errors are miscounted

**Reproduced in PGlite.** A fixture containing one human and a background API event produced two unique users. The background event also counted as a DM. Growth includes system rows while retention excludes them. One watchlist containing BTC twice counted as two BTC users. The watchdog error query excludes `expired` events. Public `/stats` adds guild membership counts and labels button presses as commands. [Overview](../src/telemetry-reports.js#L106-L143) · [Growth](../src/telemetry-reports.js#L639-L674) · [Watchlist](../src/telemetry-reports.js#L1282-L1289) · [Errors](../src/telemetry-reports.js#L1074-L1084) · [Throughput](../src/telemetry-reports.js#L170-L180) · [Stats](../main.js#L6227-L6242)

Define human commands, searches, component actions, automation and delivery outcomes separately in shared database views. Use distinct owners for adoption counts and report expired interactions as reliability failures. Add a known-answer fixture that verifies the same numbers in Discord, browser reports and the weekly digest.

### 26 · P2 · Readiness can disagree with service availability

**Code review.** Jobs are registered before login. Startup table creation and warmup run asynchronously, with most failures only logged. The ready watchdog starts after `client.login` resolves. The dashboard health route always reports OK once listening. A working dashboard therefore says little about gateway readiness, DB connectivity or the age of market data. [Timers](../main.js#L450-L469) · [Startup](../main.js#L4994-L5008) · [Login](../main.js#L8014-L8024) · [Health](../src/telemetry-dashboard.js#L315-L318)

Gate work on its actual prerequisites. Add bounded startup and migration retries, a separate readiness signal and an owner health view showing the last successful refresh, job, DM and telemetry flush. Keep basic help and unaffected commands working during outages.

### 27 · P3 · Help and configuration do not explain the active feature set

**Code review.** [`/help`](../main.js#L5102-L5105) sends a repository link. Optional provider keys and local browser support determine which commands work. Some missing integrations report “not configured”, others return a generic ticker error or nothing. `/cg` splits names on spaces despite advertising full-name and descriptive matching. The [tag guide](../common/commands.md#L206-L229) and [README](../README.md#L6-L14) also overpromise relative to current behavior.

Build an in-Discord, searchable guide from the registered commands with working examples, private/public visibility, approximate freshness, data sharing and current availability. Add a direct link to the relevant command section on validation errors. Keep the README aligned with observed features and limits. Let self-hosters configure support, donation and branding links.

## Suggested rollout and features

1. **Protect users immediately.** Remove automatic public fallback, stop collecting raw parameters, keep alert targets out of shared prompts and correct misleading permissions and feature claims. Review existing logs and exports before deciding how to handle historical data.
2. **Make quotes trustworthy.** Share a stable-ID resolver, a typed quote carrying venue, currency and timestamp, and a single conversion implementation. Add an asset picker showing full names, networks and contract suffixes for ambiguous matches.
3. **Make actions recoverable.** Add private delivery history, test DM, snooze and repeat options. Give server managers a preview, pause/resume, next run and last successful delivery. Prioritize safe retries over new notification types.
4. **Make failures measurable.** Extract the Discord dispatcher, market adapters and jobs from `main.js` behind injected clients. Keep the existing pure formatter tests. Add end-to-end handler tests, a PostgreSQL integration job, runtime matrix, locked dependency audit and built-image smoke test.
5. **Then improve everyday use.** Add a private portfolio export with price coverage, a data deletion workflow, timezone-aware scheduled posts, and an optional private chart workspace so one person's timeframe choice does not change everyone else's view.

## Coverage and verification

| Area | Commands reviewed | Additional checks |
|---|---|---|
| Markets | `/cg /price /cmc /cc /stocks /pop /movers /ath /compare /info /mc /convert /trending` | Fuzzy matching, stock suggestions and buttons, on-chain selection, provider fallbacks, formatting and caches |
| Network and sentiment | `/eth /gas /fg /ls /funding` | ENS, API failures, funding periods and missing venues |
| Visual and AI | `/c /hmap /ask /brief /why /translate` | Timeframe and Explain buttons, worker lifecycle, AI tools and quotas, unavailable-service paths |
| Saved state | `/alert /portfolio /schedule /tbpa /tbpa-add /tbpa-remove /tag` | Database queries, channel permissions, background execution and failed deliveries |
| General and owner tools | `/stats /help /invite /github /donate /avatar /id /usage` | Owner checks, all report subcommands, dashboard, SQL, digest, watchdog, export and prune |
| Operations | Command registration, startup, shutdown, PM2, Docker, schema and metadata scripts | Clean install, runtime compatibility, dependencies and configuration |

### Evidence and limits

- The original working tree was clean. Its installed dependencies were stale. The first `npm test` run reported 465 passes and three failures, including missing Anthropic helpers, ENS normalization and a missing Chart.js asset. I left that installation untouched.
- I exported the tracked revision to a temporary directory and ran `npm ci --ignore-scripts --no-audit --no-fund`. All **489 tests passed on Windows Node 26.15.0**. On Node 22.22.2, **483 passed and six failed**. The isolated Ethereum suite passed four and failed six on both 22.24.0 and 24.15.0. The latter two runs covered Ethereum only.
- I loaded the real command dispatcher with synthetic Discord interactions, in-memory files, disabled external clients and a disposable PGlite database. The final run exercised all **67 command paths plus global market cap**. Separate fixtures covered admin denial, alert fallback, failed job delivery, stale/empty caches, watchlist removal, quote conversions, pagination and timing. These were local simulations. A returned mock payload does not prove real Discord acceptance.
- I exercised 54 exported report, snapshot and retention functions using PGlite with the profile table shape and `docs/schema-additions.sql`. This verified SQL execution and selected results. It did not validate PostgreSQL 16 role setup, cross-process contention or production query cost.
- `docker compose config --quiet` passed with a dummy password. A focused ESLint run on production source with formatting rules disabled found ten unused initial assignments in `main.js`. No files were auto-fixed. The audit result is a point-in-time advisory check.
- I did not use production credentials, start the live bot, deploy commands, contact users, run an external security probe or change persistent application data. Live provider behavior, Discord permissions in real guilds, browser screenshots, container startup and recovery under sustained load remain unverified.

### Safeguards worth keeping

Parameterized queries and user/guild-scoped deletes, the separate owner command and component gates, ephemeral personal replies, loopback defaults, the Chromium sandbox, atomic market-cache replacement, chart self-tests and text fallback when portfolio rendering fails all reduce risk. Preserve these behaviors while changing the surrounding workflows.
