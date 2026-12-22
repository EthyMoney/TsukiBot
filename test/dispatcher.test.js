'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const root = require('node:path').resolve(__dirname, '..');
const load = require('node:module').createRequire(root + '/main.js');

test('a defer Discord already acknowledged continues, other defer errors do not', async () => {
  const { dispatch, deferReply } = load('./src/dispatcher');
  const run = async (code) => {
    const sent = [], recorded = [], logged = [];
    const interaction = {
      commandName: 'fg', options: {}, user: {}, deferred: false, replied: false,
      deferReply: async () => { throw Object.assign(new Error('refused'), { code }); },
      editReply: async function (p) { this.replied = true; sent.push(p); },
      reply: async function (p) { this.replied = true; sent.push(p); }
    };
    await dispatch(interaction, {
      dbReady: true, telemetry: { recordCommand: (i, r) => recorded.push(r.outcome) },
      handle: ({ reply }) => reply.send('42'), log: (...m) => logged.push(m)
    });
    return { sent, recorded, logged: logged.length };
  };
  assert.deepEqual(await run(40060), { sent: ['42'], recorded: ['ok'], logged: 0 });
  assert.deepEqual(await run(10062), { sent: [], recorded: ['expired'], logged: 1 });
  // Already deferred: a second defer is a bug in the caller, so it must still surface.
  await assert.rejects(deferReply({ deferred: true, deferReply: async () => {
    throw Object.assign(new Error('again'), { code: 40060 });
  } }), { code: 40060 });
});

test('Discord-side reply failures are described without the interaction token', () => {
  const { describeReplyFailure } = load('./src/dispatcher');
  const at = (path, extra) => Object.assign(new Error('Service Unavailable'),
    { method: 'POST', url: 'https://discord.com/api/v10/' + path, ...extra });
  const line = describeReplyFailure(at('interactions/123/TOKEN/callback', { status: 503 }));
  assert.equal(line, '503 Service Unavailable (POST interaction 123 callback)');
  assert.ok(!describeReplyFailure(at('webhooks/1/TOKEN/messages/@original', { status: 404, code: 10062 })).includes('TOKEN'));
  // Our own bad payloads, ordinary channel sends and plain errors keep the full report.
  assert.equal(describeReplyFailure(at('interactions/123/TOKEN/callback', { status: 400, code: 50035 })), null);
  assert.equal(describeReplyFailure(at('channels/1/messages', { status: 503 })), null);
  assert.equal(describeReplyFailure(undefined), null);
});

// Load the real interaction listener with fake Discord and provider clients. This checks
// the path from registered options to a finished reply, including provider failures.
// The prices and messages here are fixtures. No Discord credentials are needed.
test('every registered slash path finishes its response with external services offline', async (t) => {
  const fs = require('fs'),
    vm = require('node:vm'),
    djs = require('discord.js'),
    discordCommands = load('./deploy-commands').commands;
  const { EventEmitter } = require('events');
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  let main,
    current;
  const logs = [];
  let publicSends = 0;
  let stockReply = null;
  const user = {
    id: '11',
    username: 'demo',
    displayAvatarURL: () => 'https://example.org/photo.png',
    send: async () => {
      throw Object.assign(Error('DM unavailable'), { code: 50007 });
    }
  };
  const channel = {
    id: '22',
    guildId: '33',
    name: 'test',
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send: async () => {
      publicSends++;
    }
  };
  const guild = { id: '33', name: 'Test', members: { me: {} }, client: { users: { fetch: async () => user } } };
  const events = [];

  class Client extends EventEmitter {
    constructor() {
      super();
      main = this;
      this.user = user;
      this.guilds = { cache: new djs.Collection() };
      this.users = { fetch: async () => user };
      this.channels = { fetch: async () => channel };
      this.uptime = 100000;
    }
    isReady() {
      return true;
    }
    login() {
      return new Promise(() => {});
    }
  }
  class Api {
    quote(symbol, cb) {
      if (stockReply) return cb(...stockReply);
      cb(null, { c: 120, o: 100 });
    }
    symbolSearch(q, cb) {
      cb(null, { result: [] });
    }
  }
  class Exchange {
    async loadMarkets() {
      return Object.fromEntries(['BTC/USD', 'BTC/USDT'].map(symbol => {
        const [base, quote] = symbol.split('/');
        return [symbol, { symbol, base, quote, spot: true, swap: true }];
      }));
    }
    async fetchTicker() {
      return { last: 5, open: 2, percentage: 1, info: { dailyChange: '.01', priceChangePercent: 1, o: 2 } };
    }
    async fetchFundingRate() {
      return { fundingRate: 0.02, interval: '8h' };
    }
  }
  let mem = {
    './common/keys.api': JSON.stringify({
      token: 'fake',
      tsukibot: 'fake',
      dbAddress: 'invalid',
      dataAdmins: ['11'],
      usage: { dashboard: { enabled: false }, images: false },
      coinalyze: 'fake'
    }),
    './common/coinsCG.json': '{bad'
  };
  const readfile = {
    mkdirSync() {},
    renameSync(p, q) { mem[q] = mem[p]; delete mem[p]; },
    appendFileSync: (p, x) => (mem[p] = (mem[p] || '') + x),
    readFileSync: (p) => {
      if (p === require('node:path').join(root,'src','schema.sql')) return fs.readFileSync(p,'utf8');
      if (!mem[p]) throw Error('no file');
      return mem[p];
    },
    existsSync: (p) => !!mem[p],
    promises: {
      mkdir: async () => {},
      readFile: async (p) => readfile.readFileSync(p),
      writeFile: async (p, s) => (mem[p] = s),
      rename: async (p, q) => readfile.renameSync(p, q),
      unlink: async (p) => { delete mem[p]; }
    }
  };
  const pool = await require('../test-support/database')();
  t.after(() => pool.end());
  const telemetry = {
    ...load('./src/telemetry'),
    init: load('./src/telemetry').init,
    recordCommand(i, r) {
      events.push({ c: i.commandName, ok: r.outcome || 'ok', ms: r.durationMs, error: r.error });
    },
    recordSystemEvent() {},
    flush: async () => 0
  };
  const express = () => ({ get() {}, use() {}, listen() {} });
  express.static = () => {};
  const fake = {
    './src/dispatcher': {
      ...load('./src/dispatcher'),
      dispatch: (i, d) => load('./src/dispatcher').dispatch(i, { ...d, log: (...m) => logs.push(m.join(' ')) })
    },
    './src/util/ethereum': { hasKeccak: false },
    pg: {
      Pool: class {
        constructor() {
          return pool;
        }
      }
    },
    'node:process': {
      argv: [],
      env: { TSUKIBOT_FAST_ALERT_REQUESTS: '1' },
      cwd: () => process.cwd(),
      on: () => {},
      platform: 'win32',
      exit: (c) => {
        throw Error('exit ' + c);
      }
    },
    fs: readfile,
    './getCoinsCG': {},
    express: express,
    'node-schedule': { scheduleJob: () => {} },
    'discord.js': { ...djs, Client, ShardClientUtil: class {} },
    ccxt: new Proxy({}, { get: () => Exchange }),
    'topgg-autoposter': {},
    finnhub: { DefaultApi: Api },
    'puppeteer-cluster': {
      Cluster: {
        launch: async () => {
          throw Error('disabled for review');
        }
      }
    },
    './src/telemetry': telemetry
  };
  const liveAlertCalls = [];
  const mockFetch = async (url) => {
    if (url.includes('/simple/price?')) liveAlertCalls.push(url);
    await tick(6);
    return { ok: false, status: 503, json: async () => ({}) };
  };
  const coin = (id, symbol, market_cap_rank, current_price) => ({
    id,
    name: id,
    symbol,
    current_price,
    market_cap_rank,
    image: 'https://example.org/logo.png',
    price_change_percentage_24h: 1,
    price_change_percentage_24h_in_currency: 1,
    market_cap: 5000,
    total_volume: 50000,
    ath: 500,
    atl: 10,
    ath_change_percentage: -2,
    atl_change_percentage: 50
  });
  const coins = [coin('bitcoin', 'btc', 1, 100000), coin('ethereum', 'eth', 2, 3100)];
  // Keep the startup code and cache variables in the same VM as the listener. Inject
  // a ready market snapshot there so no command has to wait for a real cache refresh.
  const seed =
    ';cgArrayDictParsed=coins;forexRates={USD:1};cacheUpdateRunning=false;cacheUpdatedAt=Date.now();refreshIndex();cluster=null;';
  const ctx = {
    console: {
      warn() {},
      log(...m) {
        logs.push(m.join(' '));
      },
      error(...m) {
        logs.push(m.join(' '));
      }
    },
    fetch: mockFetch,
    coins,
    require: (p) => fake[p] || load(p),
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimeout,
    setInterval,
    Buffer,
    URL,
    URLSearchParams,
    Date,
    performance,
    AbortSignal,
    __dirname: root
  };
  // Run the downloader against the same in-memory files as main.js.
  vm.runInNewContext(fs.readFileSync(root + '/getCoinsCG.js', 'utf8'), {
    exports: fake['./getCoinsCG'], module: {}, require: ctx.require, process: { pid: 1 },
    console: ctx.console, AbortSignal, __dirname: root
  });
  vm.runInNewContext(fs.readFileSync(root + '/main.js', 'utf8') + seed, ctx, { filename: 'main.js' });
  await tick(10);
  vm.runInNewContext(
    'usageInsights=createInsights({reports:telemetryReports,telemetry,send:async()=>{},getBudget:()=>0,config:{}})',
    ctx
  );
  assert.equal(vm.runInNewContext('cgCoinList.length',ctx),0);
  assert.ok(Object.keys(mem).some(p => p.includes('coinsCG.json.bad-')));
  await vm.runInNewContext('prepareStorage()',ctx);
  assert.equal(vm.runInNewContext('dbReady',ctx),true,logs.join(' '));
  const handle = main.listeners('interactionCreate')[0];
  for (const c of [...discordCommands, { name: 'mc', options: [] }]) {
    for (const sub of c.options?.[0]?.type === 1
      ? c.options.map((a) => a.name).sort((a, b) => Number(a === 'remove') - Number(b === 'remove'))
      : ['']) {
      current = c.name + ' ' + sub;
      const sent = [];
      const args = {
        query: c.name === 'eth' ? '0x' + '0'.repeat(40) : 'btc',
        coin: 'btc',
        coins: 'btc eth',
        coin1: 'btc',
        coin2: 'eth',
        symbol: 'TEST',
        from: 'btc',
        to: c.name === 'translate' ? 'English' : 'usd',
        exchange: 'poloniex',
        text: 'hello',
        command: 'cg',
        channel,
        every: 'daily',
        at: '12:45',
        timezone: 'America/Chicago',
        amount: 2.5,
        price: 90000,
        cost: 10000,
        minutes: 15,
        id: 1,
        name: 'demo',
        link: 'https://example.org/a.png'
      };
      if (c.name === 'usage') {
        Object.assign(args, { name: 'cg', keep_days: 30, command: null });
      }
      if (c.name === 'mc' && !c.options.length) args.coin = null;
      const get = (n) => args[n] ?? null;
      const options = {
        data: [],
        getSubcommand: () => sub,
        getString: get,
        getUser: get,
        getInteger: get,
        getNumber: get,
        getChannel: get,
        getBoolean: get
      };
      if (c.name === 'cg') args.coins = Array(100).fill('btc').join(' ');
      if (c.name === 'ask' || c.name === 'translate') args.text = args.question = 'sensitive-test-message';
      const i = {
        commandName: c.name,
        options,
        guild,
        guildId: guild.id,
        channelId: channel.id,
        memberPermissions: { has: () => true },
        user,
        client: main,
        createdTimestamp: Date.now(),
        isAutocomplete: () => false,
        isButton: () => false,
        isStringSelectMenu: () => false,
        isChatInputCommand: () => true,
        deferReply: async function (p) {
          assert.ok(!this.deferred && !this.replied);
          this.deferred = true;
          this.flags = p?.flags;
        },
        reply: async function (p) {
          assert.ok(!this.deferred && !this.replied);
          this.replied = true;
          sent.push(p);
        },
        editReply: async function (p) {
          assert.ok(this.deferred || this.replied);
          this.replied = true;
          sent.push(p);
        },
        followUp: async (p) => sent.push(p)
      };
      await handle(i);
      if (c.name === 'eth') assert.match(sent[0].content || sent[0], /Keccak-256/);
      if (c.name === 'cg') {
        assert.ok(sent.length > 1);
        assert.equal(
          sent
            .map((p) => p.content || p)
            .join('')
            .split('**BTC**').length - 1,
          100
        );
      }
      if (c.name === 'schedule' && sub === 'create')
        assert.equal(
          (await pool.query('SELECT zone FROM tsukibot.scheduled_posts')).rows[0]?.zone,
          'America/Chicago'
        );
      if (c.name === 'portfolio' && sub === 'export')
        assert.ok(sent[0].files[0].attachment.toString().includes('bitcoin'));
      if (c.name === 'usage' && sub === 'health') assert.match(sent[0].content || sent[0], /pending deliveries/);
      assert.ok(sent.length, current + ' did not respond');
      if (['portfolio', 'watchlist', 'schedule', 'privacy', 'alert'].includes(c.name))
        assert.equal(i.flags, 64, current);
      for (const p of sent) {
        const msg = (typeof p === 'string' ? p : p.content) || '';
        assert.ok(msg.length <= 2000, current);
        if (p && Array.isArray(p.embeds)) {
          for (const rawEmbed of p.embeds) {
            const e = rawEmbed.toJSON ? rawEmbed.toJSON() : rawEmbed;
            if (e.title) assert.ok(e.title.length <= 256, current + ' embed title > 256');
            if (e.description) assert.ok(e.description.length <= 4096, current + ' embed description > 4096');
            let totalLen = (e.title || '').length + (e.description || '').length +
              (e.footer?.text || '').length + (e.author?.name || '').length;
            for (const f of e.fields || []) {
              assert.ok(f.name.length <= 256, current + ' field name > 256');
              assert.ok(f.value.length <= 1024, current + ' field value > 1024');
              totalLen += f.name.length + f.value.length;
            }
            assert.ok(totalLen <= 6000, current + ' embed total > 6000');
          }
        }
        if (p && Array.isArray(p.components)) {
          const seenIds = new Set();
          for (const row of p.components) {
            const r = row.toJSON ? row.toJSON() : row;
            for (const comp of r.components || []) {
              if (comp.custom_id) {
                assert.ok(Buffer.byteLength(comp.custom_id) <= 100, current + ' custom_id > 100');
                assert.ok(!seenIds.has(comp.custom_id), current + ' duplicate custom_id: ' + comp.custom_id);
                seenIds.add(comp.custom_id);
              }
            }
          }
        }
        if (msg.includes('Unable to complete /')) {
          assert.ok(['cc', 'fg', 'trending', 'mc', 'hmap'].includes(c.name), current + ' ' + events.at(-1)?.error);
          assert.equal(events.at(-1).ok, 'error');
        }
      }
    }
  }
  assert.ok(events.length >= 75);
  await t.test('/price and /stocks separate bad requests from provider failures', async () => {
    const ask = async (commandName, args) => {
      const sent = [];
      await handle({
        commandName, user, guild, guildId: guild.id, channelId: channel.id, client: main, createdTimestamp: Date.now(),
        options: { data: [], getString: (n) => args[n] ?? null, getBoolean: () => null },
        isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isChatInputCommand: () => true,
        deferReply: async function () { this.deferred = true; },
        editReply: async function (p) { this.replied = true; sent.push(p); }
      });
      const { ok, error } = events.at(-1);
      return [ok, error?.code, sent.join()];
    };
    assert.equal((await ask('price', { exchange: 'kraken', coin: 'btc', vs: 'usd' }))[0], 'ok');
    let [outcome, code, text] = await ask('price', { exchange: 'coinbase', coin: 'wemix' });
    assert.deepEqual([outcome, code], ['rejected', 'NOT_LISTED']);
    assert.match(text, /Coinbase doesn't list \*\*WEMIX\*\*/);
    const broken = t.mock.method(Exchange.prototype, 'fetchTicker', async () => {
      throw Object.assign(new Error('x'), { name: 'NetworkError' });
    });
    [outcome, code] = await ask('price', { exchange: 'kraken', coin: 'btc', vs: 'usd' });
    assert.deepEqual([outcome, code], ['error', 'NetworkError']);
    broken.mock.restore();

    vm.runInNewContext("keys.finnhub='fake'", ctx);
    const stock = async (...reply) => { stockReply = reply; return (await ask('stocks', { symbol: 'wemix' })).slice(0, 2); };
    assert.deepEqual(await stock({ error: 'no access' }, null, { status: 403 }), ['rejected', 'NOT_LISTED']);
    assert.deepEqual(await stock(null, { c: 0 }, { status: 200 }), ['rejected', 'NOT_LISTED']);
    assert.deepEqual(await stock({ error: 'bad key' }, null, { status: 401 }), ['error', 'FINNHUB_401']);
    assert.deepEqual(await stock({ error: 'limit' }, null, { status: 429 }), ['error', 'FINNHUB_429']);
    stockReply = null;
    vm.runInNewContext('delete keys.finnhub', ctx);
  });
  assert.ok(!logs.join().includes('sensitive-test-message'));
  const run = (source) => vm.runInNewContext(source, ctx);
  await assert.rejects(run('sendUsageReport({})'), /No owner/);
  assert.equal(run("getCoinSuggestions('btc')[0].value"), 'id:bitcoin');
  await pool.query(
    "INSERT INTO tsukibot.pricealerts(user_id,coin_id,symbol,coin_name,target_price,direction) VALUES ('11','bitcoin','BTC','Bitcoin',1,'above')"
  );
  run('cacheUpdatedAt=1');
  await run('checkPriceAlerts()');
  assert.equal((await pool.query('SELECT * FROM tsukibot.pricealerts')).rows.length, 1);
  run('cacheUpdatedAt=Date.now()');
  await run('checkPriceAlerts()');
  assert.equal(
    (await pool.query("SELECT state FROM tsukibot.deliveries WHERE kind='alert'")).rows[0].state,
    'failed'
  );
  assert.equal(publicSends, 0);
  await t.test('fast alerts require opt-in and stop spending at the UTC limit, including on HTTP failures', async () => {
    assert.equal(liveAlertCalls.length, 0);
    await pool.query(`INSERT INTO tsukibot.pricealerts(user_id,coin_id,symbol,coin_name,target_price,direction,fast)
      VALUES ('11','bitcoin','BTC','Bitcoin',200000,'above',true),
             ('11','ethereum','ETH','Ethereum',5000,'above',false)`);
    await run('checkPriceAlerts()');
    await run('checkPriceAlerts()');
    assert.equal(liveAlertCalls.length, 1);
    assert.equal(new URL(liveAlertCalls[0]).searchParams.get('ids'),'bitcoin');
  });
  channel.guild = guild;
  channel.send = async () => {
    throw Error('send failed');
  };
  ctx.post = { channel_id: '22', guild_id: '33', command: 'cg', args: 'id:bitcoin' };
  await assert.rejects(run('runScheduledPost(post)'), /send failed/);
  assert.equal(run("getCoinSuggestions('bitcoin')[0].value"), 'id:bitcoin');
  await t.test('only the latest of rapid chart changes edits a shared message', async () => {
    const updates = [];
    ctx.mockChart = { message: {id:'shared'}, user, editReply: async p => updates.push(p) };
    ctx.renderer = { async execute(data) {
      await tick(5);
      await data.interaction.editReply(data.activeInterval);
    } };
    run('cluster=renderer');
    await Promise.all(['1h','4h','1d'].map(frame=>run("renderChart(mockChart,'btcusdt','"+frame+"')")));
    assert.deepEqual(updates,['1d']);
  });

  // Use the real telemetry writer and report queries for these checks. The regular
  // dispatcher tests above only need a list of the commands that finished.
  const writer = load('./src/telemetry');
  telemetry.recordSystemEvent = writer.recordSystemEvent;
  run('aiSettings.coinSuggestions = true; anthropicClient = {};');
  const ai = run('ai');
  const usage = ai.sumUsage([{ input_tokens: 500, output_tokens: 100 }]);
  const guess = t.mock.method(ai, 'guessCoins', async () => ({ guesses: [], usage }));

  await t.test('unpriced watchlists skip AI, stock hints and public miss events', async (t) => {
    const lookup = t.mock.method(run('stockHints'), 'lookup', async () => null);
    const show = run('handleWatchlist');
    for (const commandName of ['watchlist', 'tbpa']) {
      const id = 'missing-' + commandName;
      await pool.query('INSERT INTO tsukibot.watch_assets(user_id,coin_id,symbol) VALUES ($1,$2,$3)', [id, id, 'TEST']);
      let reply;
      await show({ commandName, user: { id }, deferred: true, editReply: async p => { reply = p; } }, 'show', []);
      assert.ok(reply.content.includes(id));
    }
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(guess.mock.callCount(), 0);
    await writer.flush();
    const misses = await pool.query('SELECT * FROM tsukibot.usage_events WHERE command=$1', ['coin-not-found']);
    assert.equal(misses.rows.length, 0);
  });

  await t.test('concurrent coin guesses report the shared provider cost once', async () => {
    const suggest = run('suggestCoinsFor');
    const ask = () => suggest('unknownasset', true, { user });
    await Promise.all([ask(), ask()]);
    await ask(); // a later cache hit is free too
    assert.equal(guess.mock.callCount(), 1);
    await writer.flush();
    const [row] = await load('./src/telemetry-reports').getAiUsage(1);
    assert.equal(row.feature, 'coin-guess');
    assert.equal(Number(row.calls), 1);
    assert.equal(Number(row.cost_usd), usage.costUsd);
  });

  const assets = run('assets');
  const suggestions = run('getCoinSuggestions');
  await t.test('a successful coin list refresh updates the running index and autocomplete', async (t) => {
    const listed = { id: 'new-asset', symbol: 'new', name: 'New Asset' };
    t.mock.method(ctx, 'fetch', async () => ({ ok: true, status: 200, json: async () => [listed] }));
    assert.equal(assets().byId.has(listed.id), false);
    await run('updateCoins()');
    assert.equal(assets().byId.get(listed.id).symbol, listed.symbol);
    assert.equal(suggestions('new')[0].value, 'id:new-asset');
  });

  await t.test('public picker selections count as symbols without exposing private selections', async () => {
    const picked = suggestions('btc')[0].value;
    const record = (commandName, options) => writer.recordCommand({
      commandName, user,
      options: { data: Object.entries(options).map(([name, value]) => ({ name, value, type: 3 })) }
    });
    for (const command of ['ath', 'mc', 'info', 'why']) record(command, { coin: picked });
    record('compare', { coin1: picked, coin2: 'id:ethereum' });
    record('cg', { coins: 'id:ethereum btc id:bitcoin' });
    record('mc', { coin: 'id:unknown-asset' });
    record('portfolio', { coin: picked });
    await writer.flush();

    const counts = await load('./src/telemetry-reports').getTopCoins(1, 10);
    assert.deepEqual(Object.fromEntries(counts.map(r => [r.coin, Number(r.requests)])), { BTC: 6, ETH: 2 });
    const { rows } = await pool.query(`SELECT command,params,coins FROM tsukibot.usage_events
      WHERE event_type='command' ORDER BY event_id`);
    assert.equal(rows.length, 8);
    assert.deepEqual(rows.find(r => r.command === 'compare').params, { coin1: 'btc', coin2: 'eth' });
    assert.ok(!JSON.stringify(rows).includes('id:'));
    for (const row of rows.slice(-2)) {
      assert.equal(row.params, null);
      assert.equal(row.coins, null);
    }
  });
});
