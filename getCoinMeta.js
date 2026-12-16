'use strict';

//
//  This file is responsible for caching all of the coin metadata from the CoinGecko API
//  This is done by calling the CoinGecko API for each coin and then adding it to a json object that is then written to a file
//  Coins are cached one at a time with a delay between them so as to not exceed the API rate limit for the CoinGecko metadata endpoint
//

const crypto = require('node:crypto');
const fs = require('fs');
const path = require('path');
const pc = require('picocolors');
const { JSDOM } = require('jsdom');
const process = require('node:process');

/* --------------------------------------------

    CoinGecko access.

    This used to go through the coingecko-api npm package, which is from 2019 and sends no
    User-Agent — CoinGecko now answers those requests with HTTP 403, so every call here was
    failing. These helpers use fetch directly, send a descriptive User-Agent, and apply a
    demo/pro key when one is configured (which raises the rate limit from per-IP to per-key).

    They deliberately return { data: ... } to match the shape the old package produced, so the
    consuming code below is unchanged.

  -------------------------------------------- */

const CG_USER_AGENT = 'TsukiBot/1.0 (+https://github.com/EthyMoney/TsukiBot)';
const COMMON_DIR = path.join(__dirname, 'common');
const CHECKPOINT_PATH = path.join(COMMON_DIR, 'metadata.partial.json');
const OUTPUT_PATH = path.join(COMMON_DIR, 'metadata.json');

const telemetry = require('./src/telemetry');
let pool;
let attempts = 0;
let cachedApiConfig = null;

function readKeys() {
  const file = process.env.TSUKIBOT_KEYS_FILE || path.join(COMMON_DIR, 'keys.api');
  // No keys file: fall through to keyless access.
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

function getCGRestConfig(keys) {
  if (!keys && cachedApiConfig) return cachedApiConfig;
  const resolved = keys || readKeys();
  const proApiKey = process.env.COINGECKO_PRO_API_KEY || resolved.coingeckoPro;
  if (proApiKey) {
    return { baseUrl: 'https://pro-api.coingecko.com/api/v3', headers: { 'x-cg-pro-api-key': proApiKey } };
  }
  const demoApiKey = process.env.COINGECKO_API_KEY || resolved.coingecko || resolved.coingeckoDemo;
  if (demoApiKey) {
    return { baseUrl: 'https://api.coingecko.com/api/v3', headers: { 'x-cg-demo-api-key': demoApiKey } };
  }
  return { baseUrl: 'https://api.coingecko.com/api/v3', headers: {} };
}

async function cgRequest(reqPath) {
  const apiConfig = getCGRestConfig();
  const before = Date.now();
  let status = 0;
  try {
    const res = await fetch(apiConfig.baseUrl + reqPath, {
      signal: AbortSignal.timeout(15000),
      headers: { accept: 'application/json', 'user-agent': CG_USER_AGENT, ...apiConfig.headers }
    });
    status = res.status;
    if (!res.ok) {
      const err = new Error(`Metadata request failed (HTTP ${status})`);
      err.status = status;
      const retryAfter = Number(res.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterMs = retryAfter * 1000;
      throw err;
    }
    return { data: await res.json() };
  } finally {
    const endpoint = reqPath === '/coins/list' ? 'metadata-list' : 'metadata-coin';
    const outcome = status === 429 ? 'ratelimited' : status >= 200 && status < 300 ? 'ok' : 'error';
    const params = { endpoint, status, keyed: !!Object.keys(apiConfig.headers).length };
    telemetry.recordSystemEvent('coingecko-call', { subcommand: endpoint, params, durationMs: Date.now() - before, outcome });
    if (!pool) console.log('Metadata requests this run', ++attempts, status);
  }
}

const CoinGeckoClient = {
  coins: {
    list: () => cgRequest('/coins/list'),
    fetch: (id) => cgRequest(`/coins/${encodeURIComponent(id)}` +
      '?localization=false&tickers=false&market_data=false&developer_data=false')
  }
};

let meta = { data: [] };
let skipped = [];
let count = 0;
let cgCoinsList = '';
const queryTimeout = 15000; // milliseconds for sleeping between api calls to avoid rate limiting

// Makes the call to the CoinGecko API with retry/backoff, skipping retries on permanent 400/404 responses.
async function getCGdata(coin, index) {
  let attempt = 1;
  let resJSON;
  while (!resJSON && attempt <= 10) {
    try {
      resJSON = await CoinGeckoClient.coins.fetch(coin);
    } catch (err) {
      if (err && (err.status === 400 || err.status === 404)) {
        console.log(pc.yellowBright(`Permanent HTTP ${err.status} for ${pc.cyanBright(coin)} : (${index}) — skipping`));
        return null;
      }
      console.log(pc.yellowBright(`Attempt ${pc.magentaBright(attempt)} failed for ${pc.cyanBright(coin)} : (${index})` +
        (attempt === 10 ? pc.redBright(' ---> All attempts failed!') : ' --> Re-attempting')));
      if (attempt === 10) break;
      const backoff = err && err.retryAfterMs
        ? Math.max(queryTimeout, err.retryAfterMs)
        : Math.min(120000, queryTimeout * Math.pow(1.5, attempt - 1));
      attempt++;
      await sleep(backoff);
    }
  }
  if (resJSON && attempt > 1) {
    console.log(pc.greenBright(`Attempt ${attempt} succeeded for ${pc.cyanBright(coin)}`));
  }
  return resJSON;
}

// Collects the metadata for a coin and cleans up its description before adding it to meta.
async function collectMetadata(coin, index) {
  const resJSON = await getCGdata(coin, index);
  if (!resJSON || resJSON.error || !resJSON.data?.symbol || !resJSON.data?.name) {
    skipped.push(coin);
    console.log(pc.yellowBright(`SKIPPED COIN: ${pc.cyan(coin)} due to missing or bad data. Proceeding...`));
    return false;
  }

  // Set the description re-formatted, otherwise leave it blank if there isn't one found.
  const desc = resJSON.data.description?.en ? formatDescription(resJSON.data.description.en) : '';
  if (!desc) console.log(pc.magenta(`No description found for: ${pc.cyan(coin)} - Saving a blank description and proceeding...`));

  meta.data.push({
    id: ++count,
    coin: resJSON.data.symbol.toUpperCase(),
    name: resJSON.data.name,
    slug: resJSON.data.id,
    logo: resJSON.data.image?.large || null,
    description: desc,
    links: resJSON.data.links
  });
  return true;
}

// Grabs the text sitting between the first occurrence of left and the next right marker after it.
function between(str, left, right) {
  const startPos = str.indexOf(left);
  if (startPos === -1) return '';
  const endPos = str.indexOf(right, startPos + left.length);
  if (endPos === -1) return '';
  return str.slice(startPos + left.length, endPos);
}

// Squashes every run of whitespace (non-breaking spaces included) down to a single space and trims the ends.
function collapseWhitespace(str) {
  return String(str || '').replace(/[\s\xa0]+/g, ' ').replace(/^\s+|\s+$/g, '');
}

// Converts HTML links to Markdown and strips markup cleanly without leaking JSDOM windows.
function formatDescription(description) {
  if (typeof description !== 'string' || !description.trim()) return '';
  let descDOM;
  try {
    descDOM = new JSDOM(description);
    const doc = descDOM.window.document;
    for (const anchor of Array.from(doc.getElementsByTagName('a'))) {
      const href = anchor.getAttribute('href') || anchor.href || '';
      const label = collapseWhitespace(anchor.textContent || '') || href;
      const replacement = /^https?:\/\//i.test(href) ? `[${label}](${href})` : label;
      anchor.replaceWith(doc.createTextNode(replacement));
    }
    return collapseWhitespace(doc.body.textContent || '');
  } catch (e) {
    console.error(pc.yellow('Description formatting failed, returning a blank string. Error details:\n' + e));
    return '';
  } finally {
    if (descDOM && descDOM.window) descDOM.window.close();
  }
}

// Write next to the destination so rename can replace it in one step. The bot can
// keep reading the previous metadata while this much slower crawl is still running.
function writeAtomic(file, value) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value));
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
    throw err;
  }
}

function writeToFile() {
  writeAtomic(OUTPUT_PATH, meta);
  if (skipped.length > 0) {
    console.log(pc.yellow(`Warning: The following coins were skipped due to missing data on API at their call time: ${pc.cyan(skipped.toString())}`));
  }
  console.log(pc.greenBright('Caching operation completed successfully and file was written!'));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function startup() {
  try {
    cgCoinsList = await CoinGeckoClient.coins.list();
  } catch (err) {
    console.log(pc.red('Could not grab coins list: ' + err.message + '. Exiting..'));
    throw err;
  }
  if (!cgCoinsList || !Array.isArray(cgCoinsList.data) || cgCoinsList.data.length === 0) {
    console.log(pc.red('Could not grab coins list, likely currently rate limited or API is down. Exiting..'));
    throw new Error('No coin list');
  }
  if (fs.existsSync(CHECKPOINT_PATH)) {
    try {
      const saved = JSON.parse(fs.readFileSync(CHECKPOINT_PATH, 'utf8'));
      if (!Array.isArray(saved?.data)) throw new Error('Invalid metadata checkpoint');
      meta = { data: saved.data };
      skipped = Array.isArray(saved.skipped) ? saved.skipped : [];
      count = meta.data.length;
    } catch (err) {
      console.warn(pc.yellow(`Corrupt metadata checkpoint (${err.message}); quarantining and starting fresh.`));
      try { fs.renameSync(CHECKPOINT_PATH, `${CHECKPOINT_PATH}.bad-${Date.now()}`); } catch { /* ignore */ }
    }
  }
  // The list can change order between runs. Resume by CoinGecko ID, since skipping
  // the first N entries would miss new listings and re-fetch coins we'd already paid for.
  const completed = new Set([...meta.data.map(c => c.slug), ...skipped]);
  let lastCheckpointProcessed = meta.data.length + skipped.length;
  for (let i = 0; i < cgCoinsList.data.length; i++) {
    const coinData = cgCoinsList.data[i];
    if (completed.has(coinData.id)) continue;
    const progress = pc.green(` (${i + 1} of ${cgCoinsList.data.length})`);
    if (!coinData.id) {
      console.log(pc.yellow('NO ID FOUND [SKIPPED]') + progress);
    } else {
      console.log(pc.cyan(coinData.id) + progress);
      await collectMetadata(coinData.id, i + 1);
      completed.add(coinData.id);
      const processed = meta.data.length + skipped.length;
      if (processed - lastCheckpointProcessed >= 25) {
        writeAtomic(CHECKPOINT_PATH, { data: meta.data, skipped });
        lastCheckpointProcessed = processed;
      }
    }
    await sleep(queryTimeout); // Rate limiting requests to not exceed API limits
  }
  if (!meta.data.length) throw new Error('No valid metadata');
  writeToFile();
  if (fs.existsSync(CHECKPOINT_PATH)) fs.unlinkSync(CHECKPOINT_PATH);
}

async function run() {
  meta = { data: [] };
  skipped = [];
  count = 0;
  attempts = 0;
  pool = null;
  fs.mkdirSync(COMMON_DIR, { recursive: true });
  const keys = readKeys();
  cachedApiConfig = getCGRestConfig(keys);
  const host = process.env.TSUKIBOT_DB_ADDRESS || keys.dbAddress;
  const password = process.env.TSUKIBOT_DB_PASSWORD || keys.tsukibot;
  const database = process.env.TSUKIBOT_DB_NAME || keys.dbName || 'tsukibot';
  if (host && password) {
    pool = new (require('pg').Pool)({
      host,
      password,
      database,
      user: process.env.TSUKIBOT_DB_USER || keys.dbUser || 'bigboi',
      connectionTimeoutMillis: 5000
    });
    pool.on('error', (err) => console.error(pc.red('Postgres pool error: ' + err.message)));
    telemetry.init({ dbPool: pool });
  } else {
    console.warn('Metadata requests are only counted locally because database settings are missing.');
  }
  try {
    await startup();
  } finally {
    cachedApiConfig = null;
    await telemetry.shutdown();
    await pool?.end();
    pool = null;
  }
}

if (require.main === module) {
  run().catch(err => {
    console.error('Metadata refresh failed', err.code || err.name);
    process.exitCode = 1;
  });
}

module.exports = { run, between, collapseWhitespace, formatDescription };
