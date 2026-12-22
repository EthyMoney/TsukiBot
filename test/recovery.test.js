'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const market = require('../src/market');
const { convertAmount } = require('../src/ai-tools');
const { confirmation, confirm, normalizedLink, csv } = require('../src/personal');
const { dispatch } = require('../src/dispatcher');

// Symbols, names and even ranks can collide. Use synthetic assets so a change in
// today's market rankings can't make the original failure disappear from the test.
test('stable choices survive ticker collisions, including a rank-like ticker', () => {
  const top = { id: 'alpha', name: 'Alpha', symbol: 'A', market_cap_rank: 1 };
  const tail = { id: 'beta', name: 'Beta', symbol: 'a' };
  const numeric = { id: 'one', name: 'One', symbol: '1' };
  const index = market.indexAssets([top], [tail, top, numeric]);
  assert.deepEqual(index.matches('a'), [top, tail]);
  assert.deepEqual(index.matches('id:beta'), [tail]);
  assert.deepEqual(index.matches('1'), [numeric]);
  assert.deepEqual(index.matches('id:missing'), []);
});

test('partial or stale snapshots are rejected before publication', () => {
  const now = Date.now();
  const rows = ['bitcoin', 'ethereum'].map((id) => ({
    id,
    name: id,
    symbol: id,
    current_price: 1,
    last_updated: new Date(now).toISOString()
  }));
  market.validateSnapshot(rows, 0, 4, 60000, now);
  assert.throws(() => market.validateSnapshot(rows, 100, 4, 60000, now));
  assert.throws(() => market.validateSnapshot([], 0, 4, 60000, now));
  assert.throws(() => market.validateSnapshot(rows, 0, 4, 60000, now + 70000));
  assert.equal(market.fresh({ current_price: 0 }, now, 60000), false);
  assert.equal(market.fresh({ current_price: 1, last_updated: 'invalid' }, now, 60000), false);
});

test('conversions preserve tiny prices, reject stale or zero prices and distinguish fiat', async () => {
  const deps = {
    forexRates: () => ({ EUR: 0.5 }),
    resolveCoin: async (id) => ({ name: id, symbol: 'eur', current_price: id === 'bad' ? 0 : 1.23e-12 })
  };
  const run = (from) => convertAmount({ amount: 2, from, to: 'usd' }, deps);
  assert.equal((await run('fiat:eur')).result, 4);
  assert.equal((await run('id:eur')).result, 2.46e-12);
  assert.ok((await run('bad')).error);
  deps.isFresh = () => false;
  assert.ok((await run('id:eur')).error);
  assert.equal(market.money(1.23e-12), '$1.23e-12');
});

test('exact exchange symbols and unified percentages are retained', async () => {
  let symbol;
  const api = {
    loadMarkets: async () => ({ 'ETH/BTC': { symbol: 'ETH/BTC', base: 'ETH', quote: 'BTC', spot: true } }),
    fetchTicker: async (s) => {
      symbol = s;
      return { symbol: s, last: 0.05, percentage: 1.25, info: { dailyChange: 40 } };
    }
  };
  const quote = await market.exchangeQuote(api, 'binance', 'eth', 'btc');
  assert.equal(symbol, 'ETH/BTC');
  assert.match(quote, /0.05 BTC \(1.25%\)/);
  api.fetchTicker = async () => ({ symbol: 'ETH/USD', last: 1 });
  assert.equal(await market.exchangeQuote(api, 'poloniex', 'eth', 'btc'), null);
});

test('unlisted pairs are the user\'s mistake, exchange failures are not', async () => {
  const listed = (symbol, extra) => ({ symbol, base: symbol.split('/')[0], quote: symbol.split('/')[1], spot: true, ...extra });
  const reloads = [];
  const markets = { a: listed('WEMIX/USD'), b: listed('BTC/USD'), c: listed('OLD/USD', { active: false }) };
  const api = {
    loadMarkets: async (reload) => { if (reload) reloads.push(1); return markets; },
    fetchTicker: async (s) => ({ symbol: s, last: 2 })
  };
  const ask = (coin, vs) => market.exchangeQuote(api, 'kraken', coin, vs);
  await assert.rejects(ask('wemix', 'idr'), { userInput: true, code: 'PAIR_NOT_LISTED',
    message: "Kraken doesn't have **WEMIX/IDR**. Available there: WEMIX/USD." });
  await assert.rejects(ask('nope'), { userInput: true, code: 'NOT_LISTED', message: /Kraken doesn't list \*\*NOPE/ });
  await assert.rejects(ask('old', 'btc'), { code: 'NOT_LISTED' });
  await assert.rejects(ask('b@d'), { userInput: true, code: 'BAD_TICKER' });
  assert.equal(reloads.length, 1, 'repeated misses refresh the listings at most hourly');
  assert.match(await ask('wemix', 'usd'), /WEMIX\/USD/);

  // A pair listed after the bot started is found by the refresh.
  const fresh = { ...api, loadMarkets: async (reload) => reload ? { a: listed('NEW/USD') } : {} };
  assert.match(await market.exchangeQuote(fresh, 'kraken', 'new', 'usd'), /NEW\/USD/);

  const down = { loadMarkets: async () => { throw Object.assign(new Error('down'), { name: 'NetworkError' }); } };
  await assert.rejects(market.exchangeQuote(down, 'kraken', 'btc', 'usd'), (err) => err.name === 'NetworkError' && !err.userInput);
});

test('confirmations enforce ownership and single use, including double clicks', async () => {
  let calls = 0;
  const question = confirmation('1', 'Clear', 'Sure?', async () => {
    calls++;
    return 'Cleared';
  });
  const run = (id) =>
    confirm({
      customId: question.components[0].components[0].custom_id,
      user: { id },
      deferUpdate: async () => {},
      editReply: async () => {},
      reply: async () => {}
    });
  await run('2');
  assert.equal(calls, 0);
  await Promise.all([run('1'), run('1')]);
  assert.equal(calls, 1);
  assert.equal(normalizedLink('example.org'), 'https://example.org/');
  assert.equal(normalizedLink('https://user:password@example.org'), null);
  assert.equal(normalizedLink('file:///example.org'), null);
  assert.ok(
    csv([['=SUM(1,2)', -5]])
      .toString()
      .includes("'=SUM")
  );
});

test('a deferred handler that falls through is recovered and recorded as failed', async () => {
  let result;
  const i = {
    commandName: 'mc',
    user: {},
    deferReply: async () => {
      i.deferred = true;
    },
    editReply: async (msg) => {
      i.replied = true;
      i.content = msg;
    }
  };
  await dispatch(i, {
    dbReady: true,
    log() {},
    telemetry: {
      recordCommand: (_, data) => {
        result = data;
      }
    },
    handle: async () => {}
  });
  assert.equal(result.outcome, 'error');
  assert.match(i.content, /help topic:mc/);
});
