'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const database = require('../test-support/database');
const reports = require('../src/telemetry-reports');

test('telemetry-reports executes all SQL queries cleanly against PostgreSQL/PGlite', async (t) => {
  const db = await database();
  t.after(() => db.end());
  reports.init({ dbPool: db });

  // Seed realistic telemetry events spanning recent hours, baseline days, and prior windows.
  await db.query(`
    INSERT INTO tsukibot.usage_events
      (occurred_at, event_type, command, subcommand, user_id, username, guild_id, guild_name, channel_id, params, coins, outcome, error_kind, duration_ms)
    VALUES
      -- Recent user commands (within last 2 hours)
      (NOW() - INTERVAL '10 minutes', 'command', 'price', NULL, 'u1', 'NewAlice', 'g1', 'NewGuild', 'c1', '{"coin":"btc","exchange":"binance"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 2500),
      (NOW() - INTERVAL '20 minutes', 'command', 'price', NULL, 'u1', 'OldAlice', 'g1', 'OldGuild', 'c1', '{"coin":"eth","exchange":"binance"}'::jsonb, ARRAY['ETH'], 'error', 'HTTP 503', 3100),
      (NOW() - INTERVAL '30 minutes', 'command', 'cg', NULL, 'u2', 'Bob', NULL, NULL, 'dm1', '{"coins":"btc sol"}'::jsonb, ARRAY['BTC','SOL'], 'ok', NULL, 400),
      (NOW() - INTERVAL '40 minutes', 'command', 'portfolio', 'show', 'u1', 'NewAlice', 'g1', 'NewGuild', 'c1', '{}'::jsonb, NULL, 'ok', NULL, 300),
      (NOW() - INTERVAL '50 minutes', 'command', 'hmap', NULL, 'u2', 'Bob', 'g1', 'NewGuild', 'c1', '{}'::jsonb, NULL, 'expired', '10062', 3500),
      (NOW() - INTERVAL '55 minutes', 'command', 'price', NULL, 'u1', 'NewAlice', 'g1', 'NewGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 2600),
      (NOW() - INTERVAL '56 minutes', 'command', 'price', NULL, 'u1', 'NewAlice', 'g1', 'NewGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 2700),
      (NOW() - INTERVAL '57 minutes', 'command', 'price', NULL, 'u1', 'NewAlice', 'g1', 'NewGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 2800),
      (NOW() - INTERVAL '58 minutes', 'command', 'price', NULL, 'u1', 'NewAlice', 'g1', 'NewGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 2900),
      -- Autocomplete events (one converted, one abandoned without params.query)
      (NOW() - INTERVAL '11 minutes', 'autocomplete', 'price', NULL, 'u1', 'NewAlice', 'g1', 'NewGuild', 'c1', '{"option":"coin"}'::jsonb, NULL, 'ok', NULL, 9999),
      (NOW() - INTERVAL '3 hours', 'autocomplete', 'cg', NULL, 'u3', 'Carol', 'g1', 'NewGuild', 'c1', '{"option":"coins"}'::jsonb, NULL, 'ok', NULL, 50),
      -- Baseline commands (2 days ago, outside recent 6h window, inside 7d baseline)
      (NOW() - INTERVAL '2 days', 'command', 'price', NULL, 'u1', 'OldAlice', 'g1', 'OldGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 200),
      (NOW() - INTERVAL '2 days', 'command', 'price', NULL, 'u1', 'OldAlice', 'g1', 'OldGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 210),
      (NOW() - INTERVAL '2 days', 'command', 'price', NULL, 'u1', 'OldAlice', 'g1', 'OldGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 220),
      (NOW() - INTERVAL '2 days', 'command', 'price', NULL, 'u1', 'OldAlice', 'g1', 'OldGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 230),
      (NOW() - INTERVAL '2 days', 'command', 'price', NULL, 'u1', 'OldAlice', 'g1', 'OldGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 240),
      (NOW() - INTERVAL '2 days', 'command', 'price', NULL, 'u1', 'OldAlice', 'g1', 'OldGuild', 'c1', '{"coin":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 250),
      -- System events (CoinGecko calls, AI calls, coin-not-found, alerts)
      (NOW() - INTERVAL '15 minutes', 'system', 'coingecko-call', '/coins/markets', 'system', NULL, NULL, NULL, NULL, '{"endpoint":"/coins/markets","status":200,"keyed":"true"}'::jsonb, NULL, 'ok', NULL, 180),
      (NOW() - INTERVAL '14 minutes', 'system', 'coingecko-call', '/simple/price', 'system', NULL, NULL, NULL, NULL, '{"endpoint":"/simple/price","status":429,"keyed":"true"}'::jsonb, NULL, 'ratelimited', 'HTTP 429', 90),
      (NOW() - INTERVAL '12 minutes', 'system', 'ai-call', 'ask', 'u1', NULL, 'g1', NULL, 'c1', '{"est_cost_usd":"0.12","web_searches":"1"}'::jsonb, NULL, 'ok', NULL, 1200),
      (NOW() - INTERVAL '11 minutes', 'system', 'coin-not-found', 'cg', 'u2', NULL, 'g1', NULL, 'c1', '{"suggested":"ETH"}'::jsonb, NULL, 'ok', NULL, 5),
      -- Older error (18 hours ago, inside 24h but outside 6h window)
      (NOW() - INTERVAL '18 hours', 'command', 'mc', NULL, 'u2', 'Bob', 'g1', 'NewGuild', 'c1', '{}'::jsonb, NULL, 'error', 'CG timeout', 1500),
      -- Prior window event (10 days ago)
      (NOW() - INTERVAL '10 days', 'command', 'cg', NULL, 'u1', 'OldAlice', 'g1', 'OldGuild', 'c1', '{"coins":"btc"}'::jsonb, ARRAY['BTC'], 'ok', NULL, 300)
  `);

  await t.test('normalizeTimezone validates real IANA zones', () => {
    assert.equal(reports.normalizeTimezone('America/Chicago'), 'America/Chicago');
    assert.equal(reports.normalizeTimezone('UTC'), 'UTC');
    assert.equal(reports.normalizeTimezone('America/Not_A_Real_Zone'), 'UTC');
    assert.equal(reports.normalizeTimezone(''), 'UTC');
    assert.equal(reports.normalizeTimezone(null), 'UTC');
  });

  await t.test('watchdog queries exclude recent window from 7-day baseline', async () => {
    const errWin = await reports.getErrorRateWindows(6);
    // Recent 6h has 9 command events, 2 errors (HTTP 503 + expired 10062).
    assert.equal(Number(errWin.recent_events), 9);
    assert.equal(Number(errWin.recent_errors), 2);
    // Baseline (>7d+6h ago .. <=6h ago) has 6 price ok + 1 mc error = 7 events, 1 error — does NOT include the 9 recent events!
    assert.equal(Number(errWin.baseline_events), 7);
    assert.equal(Number(errWin.baseline_errors), 1);

    const regressions = await reports.getLatencyRegressions(6, 5);
    const priceReg = regressions.find(r => r.command === 'price');
    assert.ok(priceReg, 'expected price regression row');
    assert.ok(Number(priceReg.recent_p95_ms) >= 2500, 'recent p95 reflects slow recent calls');
    assert.ok(Number(priceReg.baseline_p95_ms) <= 300, 'baseline p95 is NOT polluted by recent slow calls');
  });

  await t.test('getTopUsers and getTopGuilds return latest display names instead of alphabetical MAX', async () => {
    const users = await reports.getTopUsers(7, 10, 'UTC');
    const u1 = users.find(u => u.user_id === 'u1');
    assert.equal(u1.username, 'NewAlice', 'must pick most recent username, not MAX(OldAlice)');

    const guilds = await reports.getTopGuilds(7, 10);
    const g1 = guilds.find(g => g.guild_id === 'g1');
    assert.equal(g1.guild_name, 'NewGuild', 'must pick most recent guild_name, not MAX(OldGuild)');
  });

  await t.test('getSlowestCommands excludes autocomplete events', async () => {
    const slowest = await reports.getSlowestCommands(7, 10);
    const price = slowest.find(r => r.command === 'price');
    assert.ok(price);
    // Autocomplete event had duration_ms = 9999; command max was 3100.
    assert.ok(Number(price.max_ms) <= 3100, `expected command-only max_ms <= 3100, got ${price.max_ms}`);
  });

  await t.test('getErrors supports sub-day hours window and total_occurrences', async () => {
    const all24h = await reports.getErrors(1, 1, { hours: 24 });
    assert.equal(all24h.length, 1);
    assert.equal(Number(all24h[0].total_occurrences), 3, 'total_occurrences sums all faults beyond LIMIT 1');

    const recent6h = await reports.getErrors(1, 10, { hours: 6 });
    assert.equal(Number(recent6h[0].total_occurrences), 2, '6h window excludes the 18h-old mc error');
  });

  await t.test('getAbandonedSearches works when raw query text is redacted', async () => {
    const abandoned = await reports.getAbandonedSearches(7, 10);
    assert.ok(abandoned.some(r => r.command === 'cg' && r.option === 'coins'),
      'abandoned autocomplete without params.query must still be reported by option');
  });

  await t.test('all remaining report queries execute without SQL errors', async () => {
    const overview = await reports.getOverview(7, 'America/Chicago');
    assert.ok(Number(overview.events) > 0);
    assert.ok(await reports.getOverviewComparison(7));
    assert.ok(Array.isArray(await reports.getDailySeries(7, 'UTC')));
    assert.ok(Array.isArray(await reports.getLatencyByDay(7, 'UTC')));
    assert.ok(Array.isArray(await reports.getTopCommands(7, 10, false)));
    assert.ok(Array.isArray(await reports.getTopCommands(7, 10, true, { priorWindow: true })));
    assert.ok(Array.isArray(await reports.getTopCoins(7, 10)));
    assert.ok(Array.isArray(await reports.getCoinMomentum(7, 10)));
    assert.ok(Array.isArray(await reports.getNewCoins(7, 10)));
    assert.ok(Array.isArray(await reports.getHourlyActivity(7, 'UTC')));
    assert.ok(Array.isArray(await reports.getWeekdayActivity(7, 'UTC')));
    assert.ok(Array.isArray(await reports.getActivityGrid(7, 'UTC')));
    assert.ok(Array.isArray(await reports.getSubcommandSplit('portfolio', 7)));
    assert.ok(Array.isArray(await reports.getOptionCoverage('price', 7)));
    assert.ok(Array.isArray(await reports.getParameterUsage('price', 7, 10)));
    assert.ok(Array.isArray(await reports.getGrowth(7, 'UTC')));
    assert.ok(Array.isArray(await reports.getRetention(7, 'UTC')));
    assert.ok(await reports.getChurn(7));
    assert.ok(Array.isArray(await reports.getSearchFunnel(7, 10)));
    assert.ok(Array.isArray(await reports.getAiUsage(7)));
    assert.ok(Array.isArray(await reports.getLookupMisses(7, 10)));
    assert.ok(Array.isArray(await reports.getApiCreditsByEndpoint(7)));
    assert.ok(await reports.getApiCreditTotals());
    assert.ok(Array.isArray(await reports.getApiCreditsByDay(7, 'UTC')));
    assert.ok(Array.isArray(await reports.getApiCreditsMonthToDate()));
    assert.ok(Array.isArray(await reports.getApiCreditsByDayAndEndpoint(7, 'UTC')));
    assert.ok(await reports.getApiCreditsMonthComparison());
    assert.ok(await reports.getRecentRateLimits(24));
    assert.ok(Array.isArray(await reports.getRecentErrorKinds(6, 5)));
    assert.ok(Array.isArray(await reports.getRecentEvents(7, 10)));
    assert.ok(Array.isArray(await reports.getRecentEventsFiltered({ days: 7, limit: 10, command: 'price', outcome: 'ok' })));
    assert.ok(await reports.getStorageStats());
    assert.ok(await reports.getActivityRate());
    assert.ok(await reports.getFeatureInventory(10));
    assert.ok(await reports.getFeatureActivity(7));
    assert.ok(await reports.recordFeatureSnapshot());
    assert.ok(Array.isArray(await reports.getFeatureSnapshots(7, 'UTC')));
    assert.ok(await reports.getFeatureSnapshotDelta(7));
    assert.equal(await reports.countOlderThan(365), 0);
    const emptyPreview = await reports.prunePreview(365);
    assert.equal(await reports.pruneOlderThan(365, emptyPreview), 0);
  });
});
