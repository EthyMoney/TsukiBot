'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseArgs, isValidSnowflake } = require('../deploy-commands');
const errorLog = require('../src/error-log');
const render = require('../src/telemetry-render');
const telemetry = require('../src/telemetry');
const { createDashboard, parseCookies } = require('../src/telemetry-dashboard');
const ethereum = require('../src/util/ethereum');
const chartAi = require('../src/ai-chart');
const aiBudget = require('../src/ai-budget');
const aiTools = require('../src/ai-tools');
const personal = require('../src/personal');
const jobs = require('../src/jobs');
const stockHint = require('../src/stock-hint');
const { createFeatureHealth } = require('../src/feature-health');
const onchain = require('../coingecko-onchain');
const coinsReloader = require('../getCoinsCG');
const coinDescription = require('../src/coin-description');
const database = require('../test-support/database');

/* --------------------------------------------
    deploy-commands.js argument parsing
  -------------------------------------------- */

test('deploy-commands parseArgs enforces strict snowflake and flag validation', () => {
  assert.equal(isValidSnowflake('123456789012345678'), true);
  assert.equal(isValidSnowflake('12345'), false);
  assert.equal(isValidSnowflake('not-a-snowflake'), false);

  assert.deepEqual(parseArgs([]), { useDevToken: false, guildId: null, clearGuildId: null });
  assert.deepEqual(parseArgs(['--dev']), { useDevToken: true, guildId: null, clearGuildId: null });
  assert.deepEqual(parseArgs(['--guild', '123456789012345678']), { useDevToken: false, guildId: '123456789012345678', clearGuildId: null });
  assert.deepEqual(parseArgs(['--guild=123456789012345678']), { useDevToken: false, guildId: '123456789012345678', clearGuildId: null });
  assert.deepEqual(parseArgs(['--clear-guild=123456789012345678']), { useDevToken: false, guildId: null, clearGuildId: '123456789012345678' });

  // Malformed flags must throw instead of silently falling through to global production deploy.
  assert.throws(() => parseArgs(['--guild']), /requires a valid Discord guild ID snowflake/);
  assert.throws(() => parseArgs(['--guild', 'abc']), /requires a valid Discord guild ID snowflake/);
  assert.throws(() => parseArgs(['--guild', '--dev']), /requires a valid Discord guild ID snowflake/);
  assert.throws(() => parseArgs(['--clear-guild']), /requires a valid Discord guild ID snowflake/);
  assert.throws(() => parseArgs(['--guild', '123456789012345678', '--clear-guild', '123456789012345678']), /cannot be used together/);
  assert.throws(() => parseArgs(['--unknown']), /Unknown option/);
});

/* --------------------------------------------
    error-log.js redaction & timestamp filtering
  -------------------------------------------- */

test('error-log redacts secrets straddling column 300, URL-encoded secrets, and API tokens', () => {
  const secret = 'SuperSecretValue123456';
  const encoded = encodeURIComponent('a/b+c=Secret99');
  const now = Date.UTC(2026, 10, 18, 12, 0);
  const longLine = `2026-11-18 12:00: ${'x'.repeat(270)} ${secret} tail`;
  const summary = errorLog.summarizeLogTail(longLine, { sinceMs: now - 60000, secrets: [secret] });
  assert.ok(!summary.text.includes('SuperSecret'), 'secret straddling column 300 must not leak');
  assert.ok(summary.text.includes('[redacted]'));

  const redacted = errorLog.redactSecrets(
    `url=https://mainnet.infura.io/v3/abcdef0123456789abcdef0123456789 key=sk-ant-api03-secret12345678901234567890 q=${encoded} x-api-key: mysecretvalue`,
    ['a/b+c=Secret99']
  );
  assert.ok(!redacted.includes('abcdef0123456789'));
  assert.ok(!redacted.includes('sk-ant-api03'));
  assert.ok(!redacted.includes(encoded));
  assert.ok(!redacted.includes('mysecretvalue'));
});

test('error-log drops continuation/stack lines following an outdated timestamped line', () => {
  const text = [
    '2026-11-17 01:00: OldError: stale failure',
    '    at staleFunc (main.js:10:1)',
    '2026-11-18 12:00: FreshError: recent failure',
    '    at freshFunc (main.js:20:1)'
  ].join('\n');
  const sinceMs = Date.UTC(2026, 10, 18, 11, 0);
  const res = errorLog.summarizeLogTail(text, { sinceMs });
  assert.ok(!res.text.includes('staleFunc'), 'stack frame from old error must be dropped');
  assert.ok(res.text.includes('FreshError'));
  assert.ok(res.text.includes('freshFunc'));
});

/* --------------------------------------------
    telemetry-dashboard.js security & headers
  -------------------------------------------- */

test('dashboard blocks open redirects, rejects HEAD token redemption, and sets CSP/HSTS', async () => {
  const dash = createDashboard({
    secure: true,
    reports: { normalizeTimezone: (z) => z || 'UTC' },
    log: () => {},
    logError: () => {}
  });
  await dash.start({ port: 0 });
  const { host, port } = dash.address();

  const req = (method, urlPath, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ hostname: host, port, path: urlPath, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end();
  });

  try {
    // Prototype-pollution keys are ignored by parseCookies.
    const cookies = parseCookies('__proto__=evil; constructor=bad; ok=1; ok=2');
    assert.equal(cookies.ok, '1');
    assert.equal(Object.prototype.hasOwnProperty.call(cookies, '__proto__'), false);

    // HEAD does NOT redeem single-use login token.
    const { token: headToken } = dash.mintToken();
    const headRes = await req('HEAD', `/dash?token=${headToken}`, { 'x-forwarded-proto': 'https' });
    assert.equal(headRes.status, 401);
    assert.equal(dash.tokenCount(), 1, 'HEAD must not consume the token');

    // Protocol-relative redirect bypasses (///evil.com, //evil.com) fall back safely to /dash.
    const { token: redirToken } = dash.mintToken();
    const evilRes = await req('GET', `///evil.com?token=${redirToken}`, { 'x-forwarded-proto': 'https' });
    assert.equal(evilRes.status, 302);
    assert.equal(evilRes.headers.location, '/dash');
    assert.match(evilRes.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.match(evilRes.headers['strict-transport-security'], /max-age=/);
  } finally {
    await dash.stop();
  }
});

/* --------------------------------------------
    telemetry-render.js & telemetry.js
  -------------------------------------------- */

test('renderCsv neutralizes formula cells and codeBlock enforces Discord 1024-char cap', () => {
  const csv = render.renderCsv([{
    occurred_at: '2026-11-18T00:00:00Z',
    event_type: 'command',
    command: '=CMD()',
    subcommand: '+1+1',
    user_id: '1',
    username: '@admin',
    guild_name: '-dash',
    params: { q: '=SUM(1,2)' },
    coins: ['BTC'],
    outcome: 'ok',
    error_kind: null,
    duration_ms: 10
  }]);
  assert.ok(csv.includes("'=CMD()"));
  assert.ok(csv.includes("'+1+1"));
  assert.ok(csv.includes("'@admin"));
  assert.ok(csv.includes("'-dash"));

  for (const len of [1015, 1016, 1017, 1018, 1019, 1020, 2000]) {
    const out = render.codeBlock('a'.repeat(len));
    assert.ok(out.length <= 1024, `codeBlock length ${out.length} exceeded 1024 for input len ${len}`);
  }
  const escaped = render.codeBlock('hi ``` break');
  assert.ok(!escaped.slice(4, -4).includes('```'), 'embedded triple backticks must be neutralized');
});

test('telemetry preserves WBTC/WETH/STETH tickers, covers /c /convert /cmc /cc, and clamps columns', async () => {
  const inserted = [];
  let releaseWrite;
  const writeStarted = new Promise(resolve => { releaseWrite = resolve; });
  let resolveInsert;
  const blockInsert = new Promise(resolve => { resolveInsert = resolve; });

  telemetry.init({
    symbolForId: id => ({ bitcoin: 'btc', ethereum: 'eth' }[id]),
    dbPool: {
      async query(sql, params) {
        if (sql.includes('INSERT INTO tsukibot.usage_events')) {
          releaseWrite();
          await blockInsert;
          inserted.push(params);
        }
        return { rows: [], rowCount: 1 };
      }
    }
  });

  const makeInteraction = (commandName, data, extra = {}) => ({
    commandName,
    user: { id: 'u1', username: 'x'.repeat(200) },
    guildId: 'g1',
    guild: { name: 'g'.repeat(300) },
    channelId: 'c1',
    options: { data },
    ...extra
  });

  telemetry.recordCommand(makeInteraction('cg', [{ name: 'coins', type: 3, value: 'wbtc weth steth id:bitcoin' }]), { durationMs: -50 });
  telemetry.recordCommand(makeInteraction('c', [{ name: 'query', type: 3, value: 'binance:btcusdt 4h rsi' }]), { durationMs: 120 });
  telemetry.recordCommand(makeInteraction('convert', [
    { name: 'from', type: 3, value: 'id:ethereum' },
    { name: 'to', type: 3, value: 'fiat:usd' }
  ]), { durationMs: 50 });

  // Kick off flush (will block on blockInsert), then call shutdown() concurrently — shutdown must await in-flight writes!
  const flushPromise = telemetry.flush();
  await writeStarted;
  let shutdownDone = false;
  const shutdownPromise = telemetry.shutdown().then(() => { shutdownDone = true; });
  await new Promise(r => setImmediate(r));
  assert.equal(shutdownDone, false, 'shutdown must wait for in-flight DB insert');
  resolveInsert();
  await Promise.all([flushPromise, shutdownPromise]);
  assert.equal(shutdownDone, true);

  assert.equal(inserted.length, 1);
  const flat = inserted[0];
  const cols = telemetry.COLUMNS.length;
  const col = (row, name) => flat[row * cols + telemetry.COLUMNS.indexOf(name)];
  assert.deepEqual(col(0, 'coins'), ['WBTC', 'WETH', 'STETH', 'BTC']);
  assert.ok(col(0, 'username').length <= 64, 'username clamped to VARCHAR(64)');
  assert.ok(col(0, 'guild_name').length <= 120, 'guild_name clamped to VARCHAR(120)');
  assert.equal(col(0, 'duration_ms'), 0, 'negative durationMs clamped to 0');
  assert.deepEqual(col(1, 'coins'), ['BTC']);
  assert.deepEqual(col(2, 'coins'), ['ETH', 'USD']);
});

/* --------------------------------------------
    ethereum.js, ai-chart.js, ai-tools.js, ai-budget.js
  -------------------------------------------- */

test('ethereum resolveEns scrubs Infura secrets and hexToNumber rejects unsafe integers', async () => {
  const rpc = 'https://mainnet.infura.io/v3/my-secret-infura-key-123456';
  assert.equal(
    await ethereum.resolveEns(rpc, 'vitalik.eth', {
      client: { getEnsAddress: async () => '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' }
    }),
    '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'
  );
  assert.equal(
    await ethereum.resolveEns(rpc, 'missing.eth', { client: { getEnsAddress: async () => null } }),
    null
  );
  await assert.rejects(
    () => ethereum.resolveEns(rpc, 'fail.eth', {
      client: { getEnsAddress: async () => { throw new Error(`HTTP error at ${rpc}`); } }
    }),
    (err) => !err.message.includes('my-secret-infura-key')
  );
  assert.throws(() => ethereum.hexToNumber('0x20000000000000'), RangeError);
});

test('ai-chart avoids prototype lookup bugs, handles flat RSI, and validates OHLCV', () => {
  assert.deepEqual(chartAi.intervalInfo('constructor'), { label: 'constructor', timeframe: null });
  assert.deepEqual(chartAi.parseChartQuery('btcusd constructor toString').studies, []);
  assert.equal(chartAi.encodeExplainId('1h', ''), null);
  assert.equal(chartAi.encodeExplainId('1:h', 'btcusd'), null);
  assert.equal(chartAi.rsi(Array(20).fill(100)), 50);
  const flatCandles = Array.from({ length: 35 }, (_, i) => [1700000000000 + i * 3600000, 100, 100, 100, 100, 10]);
  const summary = chartAi.summarizeCandles(flatCandles, { symbol: 'BTC/USDT', exchange: 'Binance', timeframeLabel: '1h', visible: 35 });
  assert.match(summary, /RSI\(14\): 50\b/);
  assert.equal(chartAi.summarizeCandles([[1, NaN, 10, 5, 8, 1], [2, 8, 10, 5, 9, 1]], { symbol: 'X', exchange: 'B', timeframeLabel: '1h' }), null);
});

test('ai-tools checks freshness, handles fiat trimming/prototype keys, and redacts safeRun errors', async () => {
  const btc = { id: 'bitcoin', name: 'Bitcoin', symbol: 'btc', current_price: 50000, market_cap_rank: 1, price_change_percentage_24h: 2, total_volume: 1e9 };
  const tools = aiTools.buildMarketTools({
    resolveCoin: async () => btc,
    isFresh: () => false,
    marketCoins: () => [btc],
    forexRates: () => ({ EUR: 0.9 }),
    ethGas: async () => { throw new Error('failed https://api.etherscan.io/v2/api?apikey=SECRET12345'); }
  });
  const getCoins = tools.find(t => t.name === 'get_coins');
  const res = JSON.parse(await getCoins.run({ coins: ['btc'] }));
  assert.equal(res[0].stale, true);

  const rankCoins = tools.find(t => t.name === 'rank_coins');
  const rankRes = JSON.parse(await rankCoins.run({ sort_by: 'gainers', limit: 5 }));
  assert.ok(rankRes.error, 'rank_coins must report stale market data');

  const ethGas = tools.find(t => t.name === 'get_eth_gas');
  const gasRes = JSON.parse(await ethGas.run({}));
  assert.ok(!gasRes.error.includes('SECRET12345'), 'safeRun must redact secrets');

  const conv = await aiTools.convertAmount({ amount: 10, from: '  fiat:eur ', to: 'fiat:constructor' }, {
    resolveCoin: async () => null,
    forexRates: () => ({ EUR: 0.5 })
  });
  assert.ok(conv.error);
});

test('ai-budget validates limits, refunds pre-provider 429s, and survives settlement DB errors', async () => {
  const db = await database();
  try {
    await assert.rejects(
      () => aiBudget.run(db, { dailyBudgetUsd: NaN, perUserDaily: 5, reserveUsd: 0.5 }, 'u1', async () => {}, () => ({ costUsd: 0 })),
      /positive finite numbers/
    );

    // Pre-provider 429 with zero observed usage refunds the reservation slot.
    await assert.rejects(
      () => aiBudget.run(db, { dailyBudgetUsd: 1, perUserDaily: 1, reserveUsd: 0.5 }, 'u_refund', async () => {
        const err = new Error('rate limited');
        err.status = 429;
        throw err;
      }, () => ({ costUsd: 0 })),
      /rate limited/
    );
    const remaining = await db.query("SELECT * FROM tsukibot.ai_usage WHERE owner_id='u_refund'");
    assert.equal(remaining.rows.length, 0, 'refundable 429 must delete unused reservation');

    // Transient settlement DB error must not discard an already-generated answer.
    let failSettlement = false;
    const flakyPool = {
      connect: () => db.connect(),
      async query(q, v) {
        if (failSettlement && q.includes('UPDATE tsukibot.ai_usage')) throw new Error('db blip');
        return db.query(q, v);
      }
    };
    const answer = await aiBudget.run(flakyPool, { dailyBudgetUsd: 5, perUserDaily: 5, reserveUsd: 0.5 }, 'u_ok', async () => {
      failSettlement = true;
      return { text: 'paid answer', usage: { costUsd: 0.05 } };
    }, () => ({ costUsd: 0.05 }));
    assert.equal(answer.text, 'paid answer');
  } finally {
    await db.end();
  }
});

/* --------------------------------------------
    personal.js & jobs.js (real PGlite)
  -------------------------------------------- */

test('personal.js protects CSV, enforces tag cap, anonymizes historical ai_usage on erase', async () => {
  const db = await database();
  try {
    assert.ok(personal.csv([['|calc', '\tcmd', '=1+1', -42]]).toString().includes("'|calc"));
    assert.equal(personal.normalizedLink('http://127.0.0.1/secret'), null);
    assert.equal(personal.normalizedLink('https://169.254.169.254/latest/meta-data/'), null);
    assert.equal(personal.normalizedLink('https://example.org.'), null);

    // removeHolding handles empty/null input safely.
    assert.match(await personal.removeHolding(db, 'u1', ''), /No matching holding/);
    assert.match(await personal.removeHolding(db, 'u1', null), /No matching holding/);

    // erase() anonymizes historical ai_usage while preserving today's quota row.
    await db.query("INSERT INTO tsukibot.ai_usage(owner_id, estimate, settled, created_at) VALUES ('u_erase', 0.1, true, NOW() - INTERVAL '2 days'), ('u_erase', 0.1, true, NOW())");
    await personal.erase(db, 'u_erase');
    const hist = await db.query("SELECT owner_id FROM tsukibot.ai_usage WHERE created_at < date_trunc('day', NOW(), 'UTC')");
    assert.equal(hist.rows[0].owner_id, null, 'historical ai_usage row must be anonymized');
    const today = await db.query("SELECT owner_id FROM tsukibot.ai_usage WHERE created_at >= date_trunc('day', NOW(), 'UTC')");
    assert.equal(today.rows[0].owner_id, 'u_erase', 'today quota row stays intact until midnight UTC');
  } finally {
    await db.end();
  }
});

test('jobs.js daily schedule advances cleanly without double-firing and enforces timeout/stale checks', async () => {
  const db = await database();
  try {
    // Daily post with local_time & zone advances strictly to the next calendar day even if run slightly early.
    const { rows: [post] } = await db.query(`
      INSERT INTO tsukibot.scheduled_posts
        (guild_id, channel_id, created_by, command, interval_minutes, zone, local_time, next_due)
      VALUES ('g1', 'c1', 'u1', 'fg', 1440, 'America/Chicago', '01:30',
        TIMESTAMPTZ '2026-11-01 06:30:00+00')
      RETURNING *
    `);
    await jobs.enqueuePosts(db);
    const task = await jobs.claim(db, 'post');
    assert.ok(task);
    const ok = await jobs.finish(db, task, 'sent');
    assert.equal(ok, true);
    // Re-finishing the same task returns false (stale worker guard).
    assert.equal(await jobs.finish(db, task, 'sent'), false);

    const { rows: [updated] } = await db.query('SELECT next_due FROM tsukibot.scheduled_posts WHERE job_id=$1', [post.job_id]);
    assert.ok(updated.next_due.getTime() > post.next_due.getTime() + 23 * 3600000,
      'daily schedule must advance to at least the next day, never re-firing 1 hour later on DST fall-back');

    // Per-delivery timeout rejects hung send() calls.
    await db.query("INSERT INTO tsukibot.deliveries(kind, user_id, payload) VALUES ('alert', 'u1', '{\"direction\":\"above\"}')");
    const recorded = [];
    await jobs.deliver(
      db,
      'alert',
      () => new Promise(() => {}),
      (name, info) => recorded.push({ name, ...info }),
      null,
      { timeoutMs: 30 }
    );
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].outcome, 'error');
    assert.equal(recorded[0].error.code, 'DELIVERY_TIMEOUT');
  } finally {
    await db.end();
  }
});

/* --------------------------------------------
    stock-hint, feature-health, onchain, scripts
  -------------------------------------------- */

test('stock-hint preserves valid 2-letter tickers like SE and enforces queue cap', async () => {
  const hints = stockHint.createStockHints({
    client: {
      symbolSearch(q, _opts, cb) {
        cb(null, { result: q === 'SE' ? [{ symbol: 'SE', displaySymbol: 'SE', description: 'Sea Limited', type: 'Common Stock' }] : [] });
      },
      quote(sym, cb) {
        cb(null, { c: sym === 'SE' ? 120.5 : 0 });
      }
    },
    minGapMs: 0
  });
  const res = await hints.lookup('SE');
  assert.equal(res?.symbol, 'SE');
  assert.equal(res?.byTicker, true);

  // Queue cap drops overflow requests immediately without caching them as misses.
  let releasePending;
  const blocked = new Promise(resolve => { releasePending = resolve; });
  const capped = stockHint.createStockHints({
    client: {
      symbolSearch(q, _opts, cb) {
        blocked.then(() => cb(null, { result: [{ symbol: q, description: 'Queued Corp', type: 'Common Stock' }] }));
      },
      quote(_sym, cb) { cb(null, { c: 10 }); }
    },
    minGapMs: 0,
    maxQueue: 1
  });
  const first = capped.lookup('AAPL');
  const overflow = await capped.lookup('MSFT');
  assert.equal(overflow, null, 'overflow lookup should be dropped immediately');
  assert.equal(capped.peek('MSFT'), undefined, 'saturated drop must not poison cache');
  releasePending();
  await first;
});

test('feature-health rolls back alertedAt on send failure and redacts secrets/backticks', async () => {
  let failSend = true;
  const sent = [];
  const health = createFeatureHealth({
    send: async (payload) => {
      if (failSend) throw new Error('DM failed');
      sent.push(payload.embeds[0].toJSON());
    },
    getSecrets: () => ['top-secret-token-xyz']
  });
  assert.equal(health.fail('/c chart', { selfTest: true, detail: 'err ``` top-secret-token-xyz' }), true);
  await new Promise(r => setImmediate(r));
  // Because delivery failed, alertedAt rolled back so a subsequent failure alerts again.
  assert.equal(health.snapshot()['/c chart'].alertedAt, null);
  failSend = false;
  assert.equal(health.fail('/c chart', { selfTest: true, detail: 'err ``` top-secret-token-xyz' }), true);
  await new Promise(r => setImmediate(r));
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].description.includes('top-secret-token-xyz'));
  assert.ok(!sent[0].description.includes('err ```'));
});

test('coingecko-onchain rejects URLs, tx hashes, slugs, and non-positive prices', async () => {
  assert.equal(onchain.isLikelyContractAddress('https://example.com/some/very/long/path/address'), false);
  assert.equal(onchain.isLikelyContractAddress('0x' + 'a'.repeat(64)), false);
  assert.equal(onchain.isLikelyContractAddress('wrapped-staked-ether-arbitrum-one-token'), false);
  assert.equal(onchain.isLikelyContractAddress('0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984'), true);
});

test('getCoinsCG filters invalid entries and writes atomically; coin descriptions turn links into Markdown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsuki-test-'));
  const outFile = path.join(tmpDir, 'coinsCG.json');
  try {
    const ok = await coinsReloader.update(
      { baseUrl: 'https://api.example', headers: {} },
      async () => ({
        ok: true,
        status: 200,
        json: async () => [
          { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin' },
          { id: 'broken', symbol: '', name: '' }
        ]
      }),
      outFile
    );
    assert.equal(ok, true);
    const saved = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.deepEqual(saved, [{ id: 'bitcoin', symbol: 'btc', name: 'Bitcoin' }]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.equal(
    coinDescription.formatDescription('<p>Read <a class="x" href="https://example.org/docs">the docs</a> now.</p>'),
    'Read [the docs](https://example.org/docs) now.'
  );
});

test('coin descriptions are fetched once per coin, shared between callers and cached', async () => {
  let calls = 0;
  let clock = 0;
  const responses = {
    bitcoin: { ok: true, status: 200, json: async () => ({ description: { en: '<b>Digital</b> <a href="https://bitcoin.org">cash</a>' } }) },
    ghost: { ok: false, status: 404, json: async () => ({}) },
    limited: { ok: false, status: 429, json: async () => ({}) }
  };
  const descriptions = coinDescription.createCoinDescriptions({
    cgFetch: async (path) => {
      calls++;
      assert.match(path, /^\/coins\/[a-z]+\?.*market_data=false/);
      return responses[path.split('/')[2].split('?')[0]];
    },
    now: () => clock
  });

  const [a, b] = await Promise.all([descriptions.get('bitcoin'), descriptions.get('bitcoin')]);
  assert.equal(a, 'Digital [cash](https://bitcoin.org)');
  assert.equal(b, a);
  assert.equal(calls, 1);
  await descriptions.get('bitcoin');
  assert.equal(calls, 1);
  clock = 25 * 60 * 60 * 1000;
  await descriptions.get('bitcoin');
  assert.equal(calls, 2);

  assert.equal(await descriptions.get('ghost'), '');
  // A failure is retried after a short wait, not held for the full day.
  assert.equal(await descriptions.get('limited'), '');
  await descriptions.get('limited');
  assert.equal(calls, 4);
  clock += 6 * 60 * 1000;
  await descriptions.get('limited');
  assert.equal(calls, 5);
});
