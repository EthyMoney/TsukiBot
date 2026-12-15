'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const market = require('../src/market');
const { convertAmount } = require('../src/ai-tools');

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
