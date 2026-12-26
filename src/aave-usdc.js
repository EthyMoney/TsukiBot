'use strict';

// Only public reserve data. The question and Discord identity never leave the bot for this lookup.
const markets = {
  ethereum: [1, '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', '0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2'],
  base: [8453, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', '0xa238dd80c259a72e81d7e4664a9801593f98d1c5']
};

function usdc(value) {
  if (typeof value !== 'string' || !/^\d{1,78}$/.test(value)) throw new Error('Invalid USDC amount');
  const digits = value.padStart(7, '0');
  return digits.slice(0, -6) + '.' + digits.slice(-6);
}

async function aaveUsdc(network, request = globalThis.fetch) {
  if (typeof network !== 'string' || !Object.hasOwn(markets, network)) {
    return { error: 'Choose ethereum or base' };
  }
  const [chain, asset, pool] = markets[network];
  const unavailable = { error: 'No recent Aave USDC data for ' + network };
  try {
    const response = await request('https://www.bitpont.com/api/v1/read/aave.reserve?network=' + network, {
      signal: AbortSignal.timeout(6000), redirect: 'error'
    });
    if (!response.ok) return unavailable;
    const { resource, state, freshness, data } = await response.json();
    if (resource !== 'aave.reserve' || state !== 'available' || freshness !== 'observed' ||
      data.chainId !== chain || data.asset.toLowerCase() !== asset || data.pool.toLowerCase() !== pool ||
      data.decimals !== 6 || !Number.isFinite(data.apy) || data.apy < 0 ||
      !Number.isSafeInteger(data.blockTimestampMs) ||
      ![data.active, data.paused, data.frozen].every(flag => typeof flag === 'boolean')) return unavailable;
    const age = Date.now() - data.blockTimestampMs;
    if (age < -30000 || age > 300000) return unavailable;
    return {
      source: 'Bitpont', network, observed_at: new Date(data.blockTimestampMs).toISOString(),
      supply_apy_pct: data.apy, available_usdc: usdc(data.liquidity), total_supplied_usdc: usdc(data.totalSupply),
      active: data.active, frozen: data.frozen, paused: data.paused
    };
  }
  catch {
    return unavailable;
  }
}

module.exports = { aaveUsdc };
