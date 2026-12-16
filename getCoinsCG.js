'use strict';

const crypto = require('node:crypto');
const fs = require('fs');
const path = require('path');
const pc = require('picocolors');

//
// The purpose of this function is to gather all available tickers on CoinGecko and write them in JSON format to file.
// This is so the bot can check and verify coin existence, and also refer to the coins by their market ticker instead of the full name.
// This file should be run once before starting the bot for the first time. It will be auto-run by the bot after.
//

const DEFAULT_OUTPUT = path.join(__dirname, 'common', 'coinsCG.json');
const FETCH_TIMEOUT_MS = 15000;

// Make API call and do JSON build operation.
//
// apiConfig is { baseUrl, headers } as produced by getCGRestConfig() in main.js. Passing it in keeps
// this module free of any key handling of its own while still getting the demo/pro rate limit —
// without it, this call was the one part of the refresh path still going out unauthenticated.
const update = async (apiConfig, fetchImpl = fetch, outputPath = DEFAULT_OUTPUT) => {
  const baseUrl = (apiConfig && apiConfig.baseUrl) || 'https://api.coingecko.com/api/v3';
  // CoinGecko returns 403 without a descriptive User-Agent.
  const headers = {
    accept: 'application/json',
    'user-agent': 'TsukiBot/1.0 (+https://github.com/EthyMoney/TsukiBot)',
    ...((apiConfig && apiConfig.headers) || {})
  };

  let valid;
  try {
    const init = { headers };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    }
    const response = await fetchImpl(baseUrl + '/coins/list?include_platform=false', init);

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    if (!Array.isArray(data)) {
      throw new Error('Invalid asset list');
    }

    // Filter out individual malformed entries rather than discarding all ~18k coins if one listing lacks a name.
    valid = data.filter(
      c => c && typeof c.id === 'string' && c.id.trim() &&
        typeof c.symbol === 'string' && c.symbol.trim() &&
        typeof c.name === 'string' && c.name.trim()
    );
    if (!valid.length) {
      throw new Error('Invalid asset list');
    }
  } catch (err) {
    console.log(pc.red(`Unable to grab list of all CG coins: ${err.message}`));
    // Bail out rather than falling through to the writes below.
    return false;
  }

  // Keep the last good list available to autocomplete until the whole replacement is ready.
  const temp = `${outputPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.promises.writeFile(temp, JSON.stringify(valid));
    await fs.promises.rename(temp, outputPath);
    return true;
  } catch (err) {
    console.log(pc.red(`Unable to save list of all CG coins: ${err.message}`));
    await fs.promises.unlink(temp).catch(() => {});
    return false;
  }
};

// Note: deliberately no update() call at import time. Requiring this module used to kick off a
// fetch as a side effect, which duplicated the startup call and burned rate-limit budget.
if (require.main === module) {
  update().then(ok => {
    if (!ok) process.exitCode = 1;
  });
}

exports.update = update;
