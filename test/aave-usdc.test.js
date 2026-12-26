'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { aaveUsdc } = require('../src/aave-usdc');
const { buildMarketTools } = require('../src/ai-tools');

const data = {
  chainId: 8453, asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  pool: '0xa238dd80c259a72e81d7e4664a9801593f98d1c5', decimals: 6,
  blockTimestampMs: Date.now(), liquidity: '1', totalSupply: '123456789012345678',
  apy: 3.125, active: true, paused: false, frozen: true
};
const response = fields => Response.json({
  resource: 'aave.reserve', state: 'available', freshness: 'observed', data: { ...data, ...fields }
});

test('/ask only sends the network and preserves exact USDC and APY units', async () => {
  let target;
  const tools = buildMarketTools({ aaveUsdc: network => aaveUsdc(network, async url => {
    target = url;
    return response({ other: 'untrusted' });
  }) });
  const result = JSON.parse(await tools.find(t => t.name === 'get_aave_usdc').run({ network: 'base' }));
  assert.equal(target, 'https://www.bitpont.com/api/v1/read/aave.reserve?network=base');
  assert.equal(result.available_usdc, '0.000001');
  assert.equal(result.total_supplied_usdc, '123456789012.345678');
  assert.equal(result.supply_apy_pct, 3.125);
  assert.equal(result.frozen, true);
  assert.equal(result.other, undefined);
});

test('rejects unknown networks before fetch and fails closed on bad reserve data', async () => {
  let calls = 0;
  assert.ok((await aaveUsdc('base&x=1', () => calls++)).error);
  assert.equal(calls, 0);
  for (const fields of [{ chainId: 1 }, { asset: 'other' }, { pool: 'other' }, { blockTimestampMs: 1 },
    { liquidity: 'unknown' }, { apy: null }, { paused: 'false' }, { decimals: 18 }]) {
    assert.ok((await aaveUsdc('base', async () => response(fields))).error);
  }
  assert.ok((await aaveUsdc('base', async () => new Response(null, { status: 503 }))).error);
});
