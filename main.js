/* ------------------------------------------------------------------------
 *
 *                 _____          _    _ ____        _
 *                |_   ____ _   _| | _(_| __ )  ___ | |_
 *                  | |/ __| | | | |/ | |  _ \ / _ \| __|
 *                  | |\__ | |_| |   <| | |_) | (_) | |_
 *                  |_||___/\__,_|_|\_|_|____/ \___/ \__|
 *
 *
 *
 * Author:      Logan S. ~ EthyMoney#5000(Discord) ~ EthyMoney(GitHub)
 * Base:        Forked from "TsukiBot", written by Oscar F. ~ Cehhiro(Discord)
 * Program:     TsukiBot
 * GitHub:      https://github.com/EthyMoney/TsukiBot
 *
 * Discord bot that offers a wide range of services related to cryptocurrencies
 *
 * No parameters on start except -d for developer mode (disables periodic caching)
 *
 * If you like this service, consider donating to show support :)
 * ETH address: 0x169381506870283cbABC52034E4ECc123f3FAD02
 *
 *
 *                        Hello from Minnesota USA!
 *                              ⋆⁺₊⋆ ☾ ⋆⁺₊⋆
 *
 * ------------------------------------------------------------------------ */



// -------------------------------------------
//       IMPORTANT STEPS FOR FIRST RUN
// -------------------------------------------

// 1. Make sure you have node.js and npm installed and ready to use. Node version 26.13.0 or newer is required.
// 2. Open a terminal in the project directory and run the command "npm ci" to install all required dependencies.
// 3. Create a keys.api file in the common folder to include all of your own keys, tokens, and passwords that are needed for normal operation of all services.
//    You can find the template keys.api file to reference in the "How to set up keys file" text file within the docs folder. Just fill in the blanks!
//    For environment variables see applyEnvironmentOverrides below. Docker mounts keys.api as a read-only secret.
// 4. Chromium is located automatically: the bundled one everywhere, /usr/bin/chromium on Linux. Set CHROME_PATH if yours is somewhere else.
//    No source editing needed. The Chromium sandbox stays on; only set CHROME_NO_SANDBOX=true if your host genuinely cannot run it.
// 5. Set up your PostgreSQL database according to the instructions in docs/testing.md. With a restricted login,
//    apply the schema as the database owner first. Docker takes care of this on a fresh volume.
// 6. Register the slash commands once with "npm run deploy" (this talks to Discord, so only run it when your commands change).
// 7. You are now ready to start the bot! Go ahead and run this file to start up. EX: "node main.js"
//    If you have any questions or issues, feel free to contact me in the support discord server and I'll try to help you out. Link: https://discordapp.com/invite/VWNUbR5
//
// Prefer containers? "docker compose up -d" does steps 1, 2, 4, and 5 for you. See the README.
//
// Tip: a free CoinGecko demo key (keys.api "coingecko", or COINGECKO_API_KEY) moves the rate limit from
// per-IP to per-key, which cuts the full market cache refresh from ~30 minutes down to a few.

// Alright the hard part is over. Carry on :)


// -------------------------------------------
// -------------------------------------------
//
//           SETUP AND DECLARATIONS
//
// -------------------------------------------
// -------------------------------------------

// Node stuff
const process = require('node:process');
const crypto = require('node:crypto');

// Dev mode to disable unnecessary operations for testing
const devMode = process.argv.includes('-d');

// File read for JSON and PostgreSQL
const fs = require('fs');
const pg = require('pg');

// Scheduler
const schedule = require('node-schedule');

// Include fancy console outputs
const pc = require('picocolors');

// Read in and initialize all files
let keys, tagsJSON;
// Keep the snapshot timestamp separate from the time we loaded it off disk. Commands can
// show how old a quote is even when the last refresh failed and we kept the previous cache.
let cacheUpdatedAt = 0, cmcUpdatedAt = 0, lastJobScan = 0, lastOwnerDM = 0, assetIndex;
let dbReady = false;
const maxQuoteAge = Math.max(60000,Number(process.env.MAX_QUOTE_AGE_MS) || 60 * 60000);
const market = require('./src/market');
const personal = require('./src/personal');
const jobs = require('./src/jobs');
const fetch = (url, init = {}) => globalThis.fetch(url, { signal: AbortSignal.timeout(15000), ...init });
// The full CoinGecko coin list ({id, symbol, name} for every listed coin). Refreshed twice a day
// for one credit, and it carries no market data, which is what lets autocomplete and coin id
// resolution cover all ~18,000 coins while the market cache holds only the top few hundred.
let cgCoinList = [];
initializeFiles();

// Top.gg bot statistics reporter
const { AutoPoster } = require('topgg-autoposter');
let poster;               // Will be initialized upon startup

// Include API things
const { Client, GatewayIntentBits, ShardClientUtil, ActivityType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits, MessageFlags, AttachmentBuilder } = require('discord.js');
const ccxt = require('ccxt');
const { CoinGeckoOnchainError, getApiConfig, isLikelyContractAddress, lookupOnchainToken } = require('./coingecko-onchain');
const finnhub = require('finnhub');

// Express server for charts
const path = require('path');
const express = require('express');
const app = express();
const dir = path.join(process.cwd(), 'public');
let chartServerInstance = null;
chartServer();

// Express server for coin prices API
const apiApp = express();
const apiAppPort = 3330;
let apiServerInstance = null;


// Puppeteer for interacting with the headless server and manipulating charts
const { Cluster } = require('puppeteer-cluster');
let cluster;
chartsProcessingCluster();

// CMC/CG Cache
let cmcArrayDict = {};
let cgArrayDictParsed = [];
let fails = 0;
let auto = true;
let selectedKey = 0;
let cacheUpdateRunning = false;
let startupProgress = 0;
let forexRates = { USD: 1 };

// Usage telemetry. Split across three modules because the write path (hot, fire-and-forget) and the
// read path (cold, admin-only, allowed to be slow) have opposite requirements, and the rendering is
// pure enough to unit test on its own.
const telemetry = require('./src/telemetry');
const telemetryReports = require('./src/telemetry-reports');
const render = require('./src/telemetry-render');

// The /usage report embeds. Extracted so they can be unit tested: requiring main.js would
// start the bot, which is why a formatter bug in three of these reports reached production.
const {
  buildUsageReport, REPORTS: USAGE_REPORTS, setMonthlyCreditBudget, getMonthlyCreditBudget
} = require('./src/telemetry-embeds');

// The rest of the /usage surface: chart images (sharp-rendered SVG cards), the buttons and menus
// under each report, the localhost dashboard, and the digest/watchdog that report to the owner
// unprompted. Each is its own module so it can be tested without starting the bot.
const telemetryCharts = require('./src/telemetry-charts');
const telemetryComponents = require('./src/telemetry-components');
const { createDashboard } = require('./src/telemetry-dashboard');
const { createInsights } = require('./src/telemetry-insights');

// The command registry, for /usage command autocomplete. Safe to require: deploy-commands only
// talks to Discord when run directly, so importing it here just builds the builders.
const registeredCommandNames = require('./deploy-commands.js').commands.map(c => c.name).sort();

// Connect to database.
// A pool rather than a fresh client per command: every /tbpa* invocation used to pay TCP and auth
// setup, connect() errors went unhandled, and any early return leaked the connection. pool.query
// acquires and releases around each query, so there is no connection bookkeeping to get wrong.
const dbPool = new pg.Pool({
  user: process.env.TSUKIBOT_DB_USER || keys.dbUser || 'bigboi', password: keys.tsukibot, host: keys.dbAddress,
  database: devMode ? 'tsukibot_dev' : 'tsukibot', port: 5432,
  max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000, statement_timeout: 20000
});
dbPool.on('error', (err) => {
  // Idle clients can be dropped by the server or network; the pool replaces them automatically.
  console.log(pc.red('Postgres pool error: ' + pc.cyan(err.message)));
});

// Both halves of telemetry share the bot's pool rather than opening their own: the write side is
// low volume (one batched INSERT every few seconds) and the read side runs only when an admin asks.
telemetry.init({
  dbPool,
  // The index can change after a refresh. Resolve picker IDs against the current list.
  symbolForId: id => assets().byId.get(id)?.symbol,
  info: (msg) => console.log(pc.green(msg)),
  error: (msg) => console.log(pc.red(msg))
});
telemetryReports.init({ dbPool });

// Who may read usage reports. The application owner is resolved from Discord at startup; anyone
// else has to be listed explicitly in keys.api as "botAdmins": ["id", ...]. Falling back to the
// owner means a fresh install has working access control without any configuration.
const configuredAdmins = new Set(Array.isArray(keys.botAdmins) ? keys.botAdmins.map(String) : []);
const dataAdmins = new Set(Array.isArray(keys.dataAdmins) ? keys.dataAdmins.map(String) : []);
let applicationOwnerIds = new Set();

/**
 * True when the user may see usage telemetry. Reports expose every user's id and
 * activity across every server, so this is deliberately owner-only by default
 * rather than gated on a per-guild permission like Manage Server.
 * @param {string} userId
 * @returns {boolean}
 */
function isBotAdmin(userId) {
  return configuredAdmins.has(String(userId)) || isDataAdmin(userId);
}
function isDataAdmin(id) {
  return applicationOwnerIds.has(String(id)) || dataAdmins.has(String(id));
}

/* --------------------------------------------

    Usage telemetry configuration.

    Everything is optional and lives under "usage" in keys.api, with environment overrides for
    the Docker case. Defaults are chosen so a bot with no configuration at all gets chart images,
    a dashboard on loopback, and a Monday digest to the application owner.

      "usage": {
        "defaults": { "timezone": "America/Chicago", "days": 30, "limit": 15 },
        "images": true,
        "creditBudget": 10000,
        "recipients": ["123456789012345678"],
        "dashboard": { "enabled": true, "host": "127.0.0.1", "port": 8090, "publicUrl": "", "tokenTtlHours": 12 },
        "digest": { "enabled": true, "dayOfWeek": 1, "hour": 9, "timezone": "UTC" },
        "watchdog": { "enabled": true, "intervalMinutes": 30 }
      }

  -------------------------------------------- */

/**
 * Resolves the usage telemetry settings from keys.api and the environment.
 * @param {object} source the parsed keys file
 * @returns {object}
 */
function resolveUsageConfig(source) {
  const raw = source && typeof source.usage === 'object' && source.usage ? source.usage : {};
  const section = (name) => (raw[name] && typeof raw[name] === 'object' ? raw[name] : {});
  const env = process.env;
  const bool = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    return !['false', '0', 'no', 'off'].includes(String(value).toLowerCase());
  };
  const int = (value, fallback, min, max) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  };

  const defaults = section('defaults');
  const dashboard = section('dashboard');
  const digest = section('digest');
  const watchdog = section('watchdog');
  const errorSummary = section('errorSummary');

  return {
    defaults: {
      timezone: telemetryReports.normalizeTimezone(env.TSUKIBOT_USAGE_TIMEZONE || defaults.timezone || 'UTC'),
      days: int(defaults.days, 30, 1, 3650),
      limit: int(defaults.limit, 15, 1, 50)
    },
    images: bool(env.TSUKIBOT_USAGE_IMAGES, raw.images !== false),
    creditBudget: int(env.CG_MONTHLY_CREDITS || raw.creditBudget, 0, 0, 1e9),
    recipients: Array.isArray(raw.recipients) ? raw.recipients.map(String) : [],
    dashboard: {
      enabled: bool(env.TSUKIBOT_DASHBOARD_ENABLED, dashboard.enabled !== false),
      host: String(env.TSUKIBOT_DASHBOARD_HOST || dashboard.host || '127.0.0.1'),
      port: int(env.TSUKIBOT_DASHBOARD_PORT || dashboard.port, 8090, 1, 65535),
      publicUrl: String(env.TSUKIBOT_DASHBOARD_URL || dashboard.publicUrl || '').replace(/\/+$/, ''),
      tokenTtlHours: int(dashboard.tokenTtlHours, 12, 1, 24 * 30),
      // Explicit opt-in to serve plain HTTP on a private LAN address. Off by default.
      allowLan: bool(env.TSUKIBOT_DASHBOARD_ALLOW_LAN, dashboard.allowLan === true)
    },
    digest: {
      enabled: bool(env.TSUKIBOT_DIGEST_ENABLED, digest.enabled !== false),
      dayOfWeek: int(digest.dayOfWeek, 1, 0, 6),
      hour: int(digest.hour, 9, 0, 23),
      timezone: telemetryReports.normalizeTimezone(digest.timezone || defaults.timezone || 'UTC'),
      days: 7
    },
    watchdog: {
      enabled: bool(env.TSUKIBOT_WATCHDOG_ENABLED, watchdog.enabled !== false),
      intervalMinutes: int(watchdog.intervalMinutes, 30, 5, 60)
    },
    errorSummary: {
      enabled: bool(env.TSUKIBOT_ERROR_SUMMARY_ENABLED, errorSummary.enabled !== false),
      hour: int(errorSummary.hour, 8, 0, 23),
      timezone: telemetryReports.normalizeTimezone(errorSummary.timezone || digest.timezone || defaults.timezone || 'UTC'),
      hours: 24
    }
  };
}

const usageConfig = resolveUsageConfig(keys);
setMonthlyCreditBudget(usageConfig.creditBudget);

// Per-feature failure alerts. Dev mode logs instead of DMing anyone. The periodic renderer
// self-test also catches failures when no one is asking the bot for charts.
const { createFeatureHealth } = require('./src/feature-health');
const stockHint = require('./src/stock-hint');
const featureHealth = createFeatureHealth({
  send: (payload) => {
    if (devMode) {
      console.log(pc.yellow('Feature health (dev mode, not sent): ' + payload.embeds.map(e => e.toJSON().title).join(', ')));
      return Promise.resolve();
    }
    return sendUsageReport(payload);
  },
  getSecrets: () => secretValues(),
  log: (msg) => console.log(pc.green(msg)),
  logError: (msg) => console.error(pc.red(msg))
});
const CHART_FEATURE = '/c chart';
const PORTFOLIO_CARD_FEATURE = 'portfolio card';

// The dashboard app is created up front (cheap: an Express app and a token map) and only listens
// once the client is ready, so a port clash cannot take the bot down before it has logged in.
const dashboardSecure = usageConfig.dashboard.publicUrl.startsWith('https://');
const dashboardTrustedProxy = process.env.TSUKIBOT_DASHBOARD_PROXY === 'true' && dashboardSecure;
const usageDashboard = createDashboard({
  secure: dashboardSecure,
  trustProxy: process.env.TSUKIBOT_DASHBOARD_TRUST_PROXY || (dashboardTrustedProxy ? true : (dashboardSecure ? 'loopback' : false)),
  readiness: () => dbReady && client.isReady() && Date.now() - cacheUpdatedAt <= maxQuoteAge,
  reports: telemetryReports,
  telemetry,
  getBudget: getMonthlyCreditBudget,
  registeredCommands: registeredCommandNames,
  log: (msg) => console.log(pc.green(msg)),
  logError: (msg) => console.log(pc.red(msg))
});
let usageInsights = null; // created on clientReady, once there is a client to DM through

/** The URL the owner opens the dashboard at, as reached from their browser. */
function usageDashboardUrl() {
  const { publicUrl, host, port } = usageConfig.dashboard;
  return publicUrl || `http://${host === '::1' ? '[::1]' : host}:${port}`;
}

/** Whether /usage replies should carry chart images right now. */
function usageImagesEnabled() {
  return usageConfig.images && telemetryCharts.isAvailable();
}

// Declare general global variables
let chartTagID = 0;
// Sleep interval between cg cache update queries. A demo/pro key raises the limit to ~30 req/min,
// which lets a full pass finish in minutes instead of the ~30 the keyless per-IP budget forces.
let globalCGSleepTimeout = cgHasApiKey() ? 2500 : 25000;
const CG_SLEEP_CAP = 120000;      // never back off further than this between pages
const CG_PAGE_ATTEMPTS = 5;       // retries for a single page before the pass gives up

/* --------------------------------------------------------------------------
 *
 *  CoinGecko credit budget.
 *
 *  A demo key allows 10,000 credits per MONTH, which is about 330 a day. The market cache used to
 *  page through every listed coin (65 pages) every 30 minutes: 3,168 calls a day, roughly ten
 *  times the entire monthly allowance. These caps bring it back inside the budget.
 *
 *  Coverage is not lost, only pre-loading. Anything past the cap is fetched on demand by
 *  resolveCoinLive for one credit, and autocomplete still searches the full coin list because that
 *  comes from coinsCG.json, which needs no market data.
 *
 * -------------------------------------------------------------------------- */

// Pages of 250 coins to pre-cache. 4 pages = the top 1,000 by market cap, which covers essentially
// everything anyone asks for. Override with CG_MAX_PAGES to trade credits for coverage.
const CG_MAX_PAGES = Math.max(1, parseInt(process.env.CG_MAX_PAGES, 10) || 4);

// On-demand lookups for coins outside the cache. Held briefly so a burst of commands about the
// same obscure coin costs one credit rather than one per command.
const LIVE_COIN_CACHE_MS = 5 * 60 * 1000;
const liveCoinCache = new Map();

// /global and /search/trending change slowly and were previously fetched per command, so a busy
// server could spend hundreds of credits a day on them alone.
const CG_GLOBAL_CACHE_MS = 10 * 60 * 1000;
const CG_TRENDING_CACHE_MS = 15 * 60 * 1000;
let cgGlobalCache = { at: 0, data: null };
let cgTrendingCache = { at: 0, data: null };

// How often alerts may fetch prices for coins the market cache does not carry.
//
// Alerts on cached coins cost nothing: they ride the cache refresh, so alert latency equals cache
// freshness. This interval only applies to coins outside the pre-cached pages, which have no price
// in the cache at all, and it exists solely to stop one obscure-coin alert from fetching on every
// minute of the scan. Matched to the cache cadence, since being fresher than the cache would be
// spending credits for no gain.
const ALERT_UNCACHED_INTERVAL_MS = Math.max(60000, parseInt(process.env.ALERT_UNCACHED_INTERVAL_MS, 10) || 30 * 60 * 1000);
let lastAlertLiveFetch = 0;
const fastAlertLimit = devMode ? 0 : Number(process.env.TSUKIBOT_FAST_ALERT_REQUESTS || 0);
const fastAlertsEnabled = Number.isSafeInteger(fastAlertLimit) && fastAlertLimit > 0 && fastAlertLimit <= 2147483647;
let cgUpdateInProgress = false;   // in-flight guard, separate from the cacheUpdateRunning startup gate
let cgRetryScheduled = false;

// Initialize api things
const clientKraken = new ccxt.kraken();
const bitmex = new ccxt.bitmex();
const clientPoloniex = new ccxt.poloniex();
// Binance's main API host (api.binance.com) geo-restricts some server locations with HTTP 451. The public
// market-data host (data-api.binance.vision) serves the same read-only spot endpoints (exchangeInfo, tickers)
// without that block, so we point Binance's public endpoints there. We also limit loadMarkets() to spot only,
// because the default also fetches futures (fapi/dapi hosts) which are still geo-blocked and would fail the call.
const clientBinance = new ccxt.binance({ options: { fetchMarkets: { types: ['spot'] } }, urls: { api: { public: 'https://data-api.binance.vision/api/v3' } } });
const clientBitfinex = new ccxt.bitfinex();
const clientCoinbase = new ccxt.coinbase();
// Derivatives clients, used for perpetual funding rates. Kept separate from clientBinance above
// because that one is deliberately pinned to spot-only public market data.
const clientBinanceFutures = new ccxt.binance({ options: { defaultType: 'swap' } });
const clientBybit = new ccxt.bybit();
const clientOkx = new ccxt.okx();
const finnhubClient = new finnhub.DefaultApi(keys.finnhub);
// Points coin lookups that found nothing at /stocks when the query names a listed company.
const stockHints = stockHint.createStockHints({ client: keys.finnhub ? finnhubClient : null });
const ethereumRpcUrl = `https://mainnet.infura.io/v3/${keys.infura}`;

// Reload Coins
const reloaderCG = require('./getCoinsCG');

// Shared formatting and string helpers. First extracted module of the main.js split: these are
// pure functions with no dependency on the caches, Discord, or any API client.
const {
  abbreviateNumber, chunkString, formatUsd, formatUsdAmount, numberWithCommas, safeImageUrl, sanitizeDiscordText, sleep, trimDecimalPlaces
} = require('./src/util/format');

// ENS lookups, hex quantities and address checks, in place of web3.js (archived upstream).
const { getEnsOwner, resolveEns, hexToNumber, isAddress, hasKeccak } = require('./src/util/ethereum');
if (!hasKeccak) {
  console.warn('ETH address and ENS lookups disabled. This Node build lacks keccak-256. Install the official Node 26 LTS build.');
}

// Claude-backed features: prompts and requests, the /ask market tools, and chart explanation helpers.
const ai = require('./src/ai');
const { aaveUsdc } = require('./src/aave-usdc');
const { buildMarketTools, coinFacts, coinFactsText, convertAmount } = require('./src/ai-tools');
const chartAi = require('./src/ai-chart');
const coinSuggest = require('./src/coin-suggest');
const { redactSecrets, summarizeLogTail } = require('./src/error-log');

// Send Coin360 coins heatmap
// Both /hmap and scheduled posts use this file. A failed capture can leave yesterday's
// image on disk, so check its age before offering it as a current snapshot.
function heatmapFile() {
  const file = 'chartscreens/generated-charts/hmap.png';
  if (!fs.existsSync(file) || Date.now() - fs.statSync(file).mtimeMs > maxQuoteAge) throw new Error('No fresh heatmap');
  return { files: [{ attachment: file, name: 'hmap.png' }] };
}

// Scheduled Actions for normal operation
if (!devMode) {
  // Each job is wrapped so a rejection is logged against its job name rather than surfacing as a
  // bare unhandled rejection. The explicit arrow wrappers also stop node-schedule from passing its
  // fireDate in as the function's first argument.
  const scheduledTask = (name, task) => () => {
    if (!client.isReady() || (!dbReady && ['checkPriceAlerts','runDueScheduledPosts'].includes(name))) return;
    task().then(() => { if (name === 'runDueScheduledPosts') lastJobScan = Date.now(); }).catch(err => {
      console.log(pc.red(`Scheduled task ${name} failed: ` + pc.cyan(err && err.message ? err.message : err)));
    });
  };

  schedule.scheduleJob('*/10 * * * *', scheduledTask('getCMCData', getCMCData));           // fetch every 10 min
  schedule.scheduleJob('*/30 * * * *', scheduledTask('getCGData', () => getCGData('background'))); // fetch every 30 min
  schedule.scheduleJob('0 0,12 * * *', scheduledTask('updateCoins', updateCoins));         // update at 12 am and pm every day
  schedule.scheduleJob('*/30 * * * *', scheduledTask('getCoin360Heatmap', getCoin360Heatmap)); // fetch every 30 min
  schedule.scheduleJob('0 */6 * * *', scheduledTask('updateExchangeRates', updateExchangeRates)); // update every 6 hours
  schedule.scheduleJob('* * * * *', scheduledTask('checkPriceAlerts', checkPriceAlerts));  // price alerts every minute
  schedule.scheduleJob('* * * * *', scheduledTask('runDueScheduledPosts', runDueScheduledPosts)); // due recurring posts
  schedule.scheduleJob('1 */1 * * *', function () {  // update cmc key on the first minute after every hour
    updateCmcKey(); // explicit call without arguments to prevent the scheduler fireDate from being sent as a key override.
  });
}


// -------------------------------------------
// -------------------------------------------
//
//             UTILITY FUNCTIONS
//
// -------------------------------------------
// -------------------------------------------


/* --------------------------------------------

    These methods are calls on the api of the
    respective exchanges and other services
    for price checks and so much more.
    These methods are the core functionality
    of the bot. Command calls will usually end
    in one of these.

  -------------------------------------------- */


//------------------------------------------
//------------------------------------------

async function sendRows(channel, header, rows) {
  if (!rows.length) throw new Error('No rows to send');
  // Await each page in order. The scheduled-post runner needs to see a failed send
  // so it can retry the delivery instead of counting a partial post as a success.
  for (const page of market.quotePages(header, rows)) await channel.send(page);
}

// Function for CoinMarketCap prices
async function getPriceCMC(coins, channel) {
  if (!cmcArrayDict.BTC) return channel.fail('CoinMarketCap data is unavailable. Try /cg instead.');
  // CMC nests its 24h change under quote.USD. Reading it off the top level produced NaN.
  return sendRows(channel, '**CoinMarketCap · USD · 24h** ' + (Date.now() - cmcUpdatedAt > maxQuoteAge ? '⚠ stale · ' : '') + relativeTime(cmcUpdatedAt), coins.map(symbol => {
    const q = cmcArrayDict[symbol.toUpperCase()]?.quote?.USD;
    return market.row(symbol.toUpperCase(), q?.price, q?.percent_change_24h);
  }));
}

function relativeTime(time) {
  return time ? `<t:${Math.floor(time / 1000)}:R>` : 'time unknown';
}

function quoteAge(coin) {
  const time = market.observed(coin, cacheUpdatedAt);
  return (devMode ? 'test data · ' : '') + (market.fresh(coin, cacheUpdatedAt, maxQuoteAge) ? '' : '⚠ stale or unavailable · ') + relativeTime(time);
}

// Try the whole name first so "Bitcoin Cash" stays together. Commas separate full
// names in a list, and the old space-separated ticker syntax still works.
function priceInputs(text) {
  const value = String(text || '').trim();
  if (!value) return [];
  if (assets().matches(value).length) return [value];
  return value.includes(',') ? value.split(',').map(x => x.trim()).filter(Boolean) : value.split(/\s+/);
}

// The market pages and the full coin list refresh independently. Rebuild this index
// on the first lookup after either one changes so we never keep the old price objects.
function assets() {
  if (!assetIndex) assetIndex = market.indexAssets(cgArrayDictParsed, cgCoinList);
  return assetIndex;
}

function refreshIndex() {
  assetIndex = null;
}

function ambiguity(matches) {
  return 'Several assets share that name. Pick a suggestion or use ' +
    matches.slice(0, 5).map(c => `**${sanitizeDiscordText(c.name, 60)}** (id:${c.id})`).join(', ') + '.';
}

function assetLabel(coin) {
  return sanitizeDiscordText(coin.symbol.toUpperCase(), 20) + ' · ' + sanitizeDiscordText(coin.name, 80) + ' (id:' + coin.id + ')';
}

//------------------------------------------
//------------------------------------------

// CoinGecko contract lookups can return prices too small for the usual USD formatting.

function formatOnchainUsdPrice(price) {
  if (!Number.isFinite(price)) return 'n/a';
  if (price === 0) return '0';
  if (Math.abs(price) >= 1) return trimDecimalPlaces(price.toFixed(6));
  return Number(price.toPrecision(8)).toString();
}

function sanitizeCoinGeckoText(value) {
  return String(value).replace(/[`\r\n]/g, '').trim();
}

async function getPriceCGByContract(contractAddress, interaction) {
  try {
    const token = await lookupOnchainToken(contractAddress, { apiConfig: getApiConfig(keys),
      network: interaction.options.getString('network')?.toLowerCase().trim(), fetchImpl: trackedProvider('onchain') });
    const symbol = sanitizeCoinGeckoText(token.symbol).toUpperCase().substring(0, 16);
    const name = sanitizeCoinGeckoText(token.name).substring(0, 60);
    const change = Number.isFinite(token.priceChange24h) ? `${Math.round(token.priceChange24h * 100) / 100}%` : 'n/a';
    const shortAddress = token.address.length > 18
      ? `${token.address.substring(0, 8)}…${token.address.substring(token.address.length - 6)}`
      : token.address;
    const message = '__CoinGecko Onchain__ Price for:\n' +
      `**${symbol} — ${name}**\n` +
      `\`• USD ⇒\` \`${formatOnchainUsdPrice(token.priceUsd)} USD\` (\`${change}\`)\n` +
      `Network: \`${sanitizeCoinGeckoText(token.network)}\` • Contract: \`${sanitizeCoinGeckoText(shortAddress)}\``;
    await interaction.editReply(message);
  }
  catch (err) {
    interaction.failure = err;
    const message = err instanceof CoinGeckoOnchainError
      ? err.message
      : 'Unable to look up that contract address right now. Please try again shortly.';
    await interaction.editReply(`**CoinGecko onchain lookup failed:** ${message}`);
  }
}

// Function for CoinGecko prices
// (in similar format the list-style cmc command above)

async function getPriceCG(coins, channel, action = '-', interaction) {
  const output = interaction ? makeResponder(interaction) : channel;
  // don't let command run if cache is still updating for the first time
  if (cacheUpdateRunning) return output.fail('Market data is still loading. Try again shortly.');
  if (!coins.length || coins.length > 200) return output.fail('Provide between 1 and 200 assets.');
  const entries = coins.map(input => {
    const options = assets().matches(action === 'm' ? 'id:' + input : input);
    return { input, options };
  });
  // The market cache normally holds the top 1,000 coins. Real coins past that (RTM, KMD...) used to
  // come back "not found" with themselves as the suggestion. Price them live instead, in a batched
  // request. The dispatcher already deferred the interaction before we got here.
  const ids = entries.map(e => e.options[0]?.id).filter(Boolean);
  const quotes = await resolveCoinsByIds(ids);
  if (!quotes.size && (!interaction || entries.length <= 3)) {
    if (!interaction) return output.fail('No market data for these assets.');
    return replyCoinsNotFound(interaction, channel, coins, interaction.commandName);
  }
  // Keep the input order, including the coins we couldn't price. A shared symbol gets
  // its full name and ID here so the user can ask for another match explicitly.
  const rows = entries.map(({ input, options }) => {
    const coin = quotes.get(options[0]?.id);
    if (!coin) return cleanQuery(input) + ' · unavailable';
    const label = options.length > 1 || action === 'm' ? assetLabel(coin) : coin.symbol.toUpperCase();
    return market.row(label, coin.current_price, coin.price_change_percentage_24h_in_currency ?? coin.price_change_percentage_24h)
      + ' · ' + quoteAge(coin) + (options.length > 1 ? ' (multiple matches, specify id to change)' : '');
  });
  return sendRows(output, '**CoinGecko · USD · 24h**', rows);
}

//------------------------------------------
//------------------------------------------

// Function for Crypto Compare prices

async function getPriceCC(coins, channel) {
  const symbols = coins.map(c => c.toUpperCase());
  const prices = await ccPriceFull(symbols, ['USD']);
  return sendRows(channel, '**CryptoCompare · USD · 24h**', symbols.map(symbol => {
    const usd = prices[symbol]?.USD;
    return market.row(symbol, usd?.PRICE, usd?.CHANGEPCT24HOUR);
  }));
}

//------------------------------------------
//------------------------------------------

// Function for grabbing prices of stocks using Finnhub

async function getStocks(symbol, channel) {
  if (!keys.finnhub) return channel.fail('Stock quotes are not configured.');
  if (!/^[A-Z0-9.-]{1,16}$/i.test(symbol)) return channel.reject('Enter a valid stock ticker.', 'BAD_TICKER');
  symbol = symbol.toUpperCase();
  const unsupported = () => channel.reject(`No stock quote for **${symbol}**. /stocks covers US-listed tickers. For a coin, use /cg.`, 'NOT_LISTED');
  const data = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Object.assign(new Error('Stock quote timed out'), { code: 'FINNHUB_TIMEOUT' })), 10000);
    finnhubClient.quote(symbol, (err, result, response) => {
      clearTimeout(timeout);
      // Finnhub answers 403 for coins and foreign listings our plan doesn't include (a bad key is 401).
      if (err && response?.status === 403) resolve(null);
      // Its error is a bare response body, so give it a name the logs and telemetry can use.
      else if (err) reject(Object.assign(new Error('Finnhub request failed'), { code: 'FINNHUB_' + (response?.status || 'ERROR') }));
      else resolve(result);
    });
  });
  if (!market.validPrice(data?.c)) return unsupported();
  const pct = Number.isFinite(data.dp) ? data.dp : data.o > 0 ? (data.c / data.o - 1) * 100 : null;
  return channel.send(market.row(symbol, data.c, pct));
}

//------------------------------------------
//------------------------------------------

// Function to grab a coin's purpose and description from CoinGecko, fetched on demand and kept for a day

const coinDescriptions = require('./src/coin-description').createCoinDescriptions({ cgFetch: (path) => cgFetch(path) });

async function getCoinDescription(input, channel) {
  const coin = await resolveCoin(input);
  if (!coin) return channel.send(await coinNotFoundMessage(input, { interaction: channel.interaction, command: 'info' }));
  const text = await coinDescriptions.get(coin.id) || 'Description unavailable. See https://www.coingecko.com/en/coins/' + encodeURIComponent(coin.id);
  const thumb = safeImageUrl(coin.image);
  // check against discord's embed description size limit and cleanly split if necessary
  for (const page of chunkString(text, 3900)) {
    const embed = new EmbedBuilder().setTitle(assetLabel(coin).slice(0, 256))
      .setDescription(page).setColor('#1b51be').setFooter({ text: 'CoinGecko' });
    if (thumb) embed.setThumbnail(thumb);
    await channel.send({ embeds: [embed] });
  }
}

//------------------------------------------
//------------------------------------------

// Function that retrieves current fear/greed index value

async function getFearGreedIndex(channel) {
  const result = await fetchFearGreed();
  if (!Number.isFinite(result?.value)) throw new Error('Fear and Greed unavailable');
  return channel.send({ embeds: [new EmbedBuilder().setTitle('Fear & Greed Index')
    .setDescription(`**${result.value}/100** · ${result.classification}`).setColor('#9d8dff').setFooter({ text: 'Alternative.me' })] });
}

//------------------------------------------
//------------------------------------------

// Perpetual swap funding rates, read across several exchanges.
//
// This used to open a BitMEX realtime websocket per invocation, count to the 4th message, and never
// close the socket. That leaked a live connection on every call, and because no 'error' listener was
// attached, an unhandled 'error' event would take down the whole process. ccxt's unified
// fetchFundingRate is one REST call per exchange with nothing to clean up, and it lets us cover the
// venues that actually carry the open interest instead of BitMEX alone.

const FUNDING_EXCHANGES = [
  { name: 'Binance', client: () => clientBinanceFutures, symbols: base => [`${base}/USDT:USDT`] },
  { name: 'Bybit', client: () => clientBybit, symbols: base => [`${base}/USDT:USDT`] },
  { name: 'OKX', client: () => clientOkx, symbols: base => [`${base}/USDT:USDT`] },
  // BitMEX lists both a linear USDT perp and the classic inverse contract, so try both shapes.
  { name: 'BitMEX', client: () => bitmex, symbols: base => [`${base}/USDT:USDT`, `${base}/USD:${base}`] }
];

async function fetchFundingRateFrom(exchange, base) {
  for (const symbol of exchange.symbols(base)) {
    try {
      const rate = await exchange.client().fetchFundingRate(symbol);
      if (Number.isFinite(rate?.fundingRate)) {
        return { exchange: exchange.name, symbol: symbol, ...rate };
      }
    }
    catch {
      // This exchange doesn't list that symbol shape (or is unreachable). Try the next shape, and
      // if none work this venue is simply left out of the embed rather than failing the command.
    }
  }
  return null;
}

async function getFundingRates(coin, channel, interaction) {

  const base = (coin || 'BTC').trim().toUpperCase();
  if (!/^[A-Z0-9]{1,24}$/.test(base)) return (interaction ? makeResponder(interaction) : channel).fail('Enter a valid base ticker.');
  const responder = interaction ? null : channel;

  const results = (await Promise.all(
    FUNDING_EXCHANGES.map(exchange => fetchFundingRateFrom(exchange, base))
  )).filter(Boolean);

  if (results.length === 0) {
    const notFound = `No perpetual funding data found for **${base}** on any of the supported exchanges (Binance, Bybit, OKX, BitMEX).`;
    if (interaction) await makeResponder(interaction).fail(notFound);
    else if (responder) await responder.send(notFound);
    return;
  }

  const fields = results.map(result => {
    const ratePercent = (result.fundingRate * 100);
    const arrow = ratePercent >= 0 ? '🟢' : '🔴';

    // Funding intervals are not universally 8 hours: plenty of alt perps settle every 4h or 1h, so
    // assuming 3 payments a day overstates or understates the annualized figure badly. ccxt reports
    // the interval as a string like "8h" when the venue provides it.
    // Only annualize when the exchange supplies the funding period.
    const hours = Number(/^(\d+)h$/.exec(result.interval || '')?.[1]);
    const period = hours > 0 ? ` every ${hours}h\n(${(ratePercent * 24 / hours * 365).toFixed(1)}%/yr)` : ' · interval unknown';

    const nextFunding = [result.fundingTimestamp, result.nextFundingTimestamp].find(ts => ts > Date.now());
    const nextLine = nextFunding
      ? `\nNext: <t:${Math.floor(nextFunding / 1000)}:R>`
      : '';
    return {
      name: `${arrow} ${result.exchange}`,
      value: '`' + ratePercent.toFixed(4) + '%`' + period + nextLine,
      inline: true
    };
  });

  const hourly = results.map(r => {
    const h = Number(/^(\d+)h$/.exec(r.interval || '')?.[1]);
    return h > 0 ? r.fundingRate / h : NaN;
  }).filter(Number.isFinite);
  const averageRate = hourly.length ? hourly.reduce((sum, n) => sum + n, 0) / hourly.length : NaN;

  const embed = new EmbedBuilder()
    .setAuthor({ name: `${base} Perpetual Swap Funding Rates` })
    .setDescription(!hourly.length ? 'No comparable funding intervals available.' : !averageRate ? 'No net direction across known intervals.' : averageRate > 0
      ? 'Hourly average is positive. Longs pay shorts.' : 'Hourly average is negative. Shorts pay longs.')
    .addFields(fields)
    .setColor(!hourly.length ? '#9d8dff' : averageRate >= 0 ? '#2ee08a' : '#ff5a76')
    .setFooter({ text: 'Funding rates via ccxt' })
    .setTimestamp();

  if (interaction) {
    await interaction.editReply({ embeds: [embed] });
  }
  else if (responder) {
    await responder.send({ embeds: [embed] });
  }
}


//------------------------------------------
//------------------------------------------

// Grabs the current data for Binance long and short positions from Coinalyze

async function getBinanceLongsShorts(channel, author, interaction) {

  // Check if Coinalyze API key exists
  if (!keys.coinalyze) {
    return (interaction ? makeResponder(interaction) : channel).fail('Long/short data is not configured.');
  }

  try {
    // Get current timestamp and 1 hour ago for the latest data point
    const now = Math.floor(Date.now() / 1000);
    const from = now - 3600; // 1 hour ago

    // Fetch long/short ratio data from Coinalyze API for Binance BTC perpetual
    const res = await fetch(
      `https://api.coinalyze.net/v1/long-short-ratio-history?api_key=${keys.coinalyze}&symbols=BTCUSDT_PERP.A&interval=1hour&from=${from}&to=${now}`
    );

    if (!res.ok) {
      throw new Error(`Coinalyze API returned status ${res.status}`);
    }

    const data = await res.json();

    // Check if data is valid and has history
    if (!data || data.length === 0 || !data[0].history || data[0].history.length === 0) {
      throw new Error('Invalid or empty response from Coinalyze API');
    }

    // Get the latest data point (most recent)
    const latestData = data[0].history[data[0].history.length - 1];

    // Extract percentages (l = long %, s = short %)
    const longsPercent = latestData.l.toFixed(2);
    const shortsPercent = latestData.s.toFixed(2);
    const ratio = latestData.r.toFixed(4);

    // Create and send the embed
    const embed = new EmbedBuilder()
      .setAuthor({ name: 'Binance BTC/USDT Long/Short Ratio', iconURL: 'https://en.bitcoin.it/w/images/en/2/29/BC_Logo_.png' })
      .addFields(
        { name: 'Longs:', value: `${longsPercent}%`, inline: true },
        { name: 'Shorts:', value: `${shortsPercent}%`, inline: true },
        { name: 'Ratio:', value: ratio, inline: true }
      )
      .setThumbnail('https://cryptologos.cc/logos/binance-coin-bnb-logo.png?v=014')
      .setColor('#1b51be')
      .setFooter({ text: 'Coinalyze Real-Time', iconURL: 'https://coinalyze.net/og-image.png' });
    return interaction.editReply({ embeds: [embed] });
  } catch (err) {
    interaction.failure = err;
    return interaction.editReply('Long/short data is temporarily unavailable.');
  }
}

//------------------------------------------
//------------------------------------------

// Function that converts value of one coin into value in terms of another coin using CG prices
// /convert and /ask share the same conversion math so they agree on fiat rates and stale prices.

async function priceConversionTool(from, to, amount, interaction) {
  const result = await convertAmount({ from, to, amount }, aiMarketDeps());
  if (result.error) return interaction.editReply(result.error);
  const label = side => side.name ? side.name + ' (' + side.code + ')' : side.code;
  return interaction.editReply(`${amount} ${label(result.from)} → **${result.result} ${label(result.to)}**`);
}

//------------------------------------------
//------------------------------------------

// From the etherscan api, get the balance
// for a given ethereum address. The balance is returned
// in weis.

async function getEtherBalance(author, address, channel, action = 'b') {
  if (action !== 'tx' && !hasKeccak) {
    return channel.fail('ETH address and ENS lookups are unavailable. The bot needs a Node.js build with Keccak-256.');
  }
  if (action === 'ens') {
    if (!keys.infura) return channel.fail('ENS resolution is not configured.');
    let wallet;
    // Awaited with a catch: an unreachable Infura endpoint or a malformed name used to reject with
    // nothing attached, which left the caller's deferred reply hanging forever.
    try { wallet = await resolveEns(ethereumRpcUrl, address); }
    catch { return channel.fail('Unable to resolve the ENS name right now.'); }
    if (!wallet) {
      // A name can have a registry owner and no ETH record. Only use the owner to
      // tell those cases apart. It may be a registrar, not the user's wallet.
      let owner;
      try { owner = await getEnsOwner(ethereumRpcUrl, address); }
      catch { return channel.fail('Unable to resolve the ENS name right now.'); }
      return channel.send(typeof owner === 'string' && /^0x0{40}$/.test(owner) ? 'No registration found.' : 'No ETH address record is set.');
    }
    address = wallet;
  }
  if (!keys.etherscan) return channel.fail('Etherscan is not configured.');
  const query = async params => {
    const response = await fetch('https://api.etherscan.io/v2/api?' + new URLSearchParams({
      chainid: '1', ...params, apikey: keys.etherscan
    }));
    if (!response.ok) throw new Error('Etherscan unavailable');
    const body = await response.json();
    if (body.error || body.status === '0' || body.result === undefined) throw new Error('Invalid Etherscan response');
    return body.result;
  };
  if (action === 'tx') {
    const tx = await query({ module: 'proxy', action: 'eth_getTransactionByHash', txhash: address });
    if (tx === null) return channel.send('Transaction not found.');
    if (tx.blockNumber === null) return channel.send('Transaction pending.');
    const block = hexToNumber(tx.blockNumber);
    const head = hexToNumber(await query({ module: 'proxy', action: 'eth_blockNumber' }));
    if (!Number.isSafeInteger(block) || !Number.isSafeInteger(head) || head < block) throw new Error('Invalid block');
    return channel.send(`Transaction included in block ${block}. Confirmations: ${1 + head - block}.`);
  }
  if (!isAddress(address)) return channel.fail('Invalid ETH address checksum.');
  const wei = await query({ module: 'account', action: 'balance', address, tag: 'latest' });
  if (!/^\d+$/.test(wei)) throw new Error('Invalid ETH balance');
  // Keep wei as decimal digits. Converting the whole balance to a Number first can
  // lose the small change before we even move the decimal point.
  const digits = String(wei).padStart(19, '0');
  return channel.send(`${address} · ${digits.slice(0, -18)}.${digits.slice(-18).replace(/0+$/, '') || '0'} ETH`);
}

//------------------------------------------
//------------------------------------------

// Collect Ethereum gas tracking stats
// from Etherscan.

async function getEtherGas(channel, author, interaction) {
  if (!keys.etherscan) return makeResponder(interaction).fail('Gas tracking is not configured.');
  const gas = await aiMarketDeps().ethGas();
  if (gas.error || ![gas.safe_gwei, gas.standard_gwei, gas.fast_gwei].every(Number.isFinite)) throw new Error('Gas lookup failed');
  return interaction.editReply(`**Ethereum gas · gwei**\nSlow ${gas.safe_gwei} · Average ${gas.standard_gwei} · Fast ${gas.fast_gwei} · Etherscan`);
}

//------------------------------------------
//------------------------------------------

// Send top 5 biggest gainer and loser
// coins of the past 24hrs

function getBiggestMovers(channel) {

  //don't let command run if cache is still updating for the first time
  if (cacheUpdateRunning) {
    return channel.fail('Market data is still loading.');
  }

  // filter out coins that don't have BOTH a valid mc rank AND 24h % change.
  // The field is price_change_percentage_24h; testing the (non-existent) price_change_percentage
  // meant the check always passed, letting null-change coins reach the comparator below as NaN.
  const cgdatatemp = cgArrayDictParsed.filter(function (value) {
    return value.market_cap_rank != null && value.price_change_percentage_24h != null && value.total_volume >= 10000;
  });
  // now sort the result by 24 % change in descending order
  cgdatatemp.sort(function (a, b) {
    return b.price_change_percentage_24h - a.price_change_percentage_24h;
  });
  // forward to the prices command
  const top5 = cgdatatemp.slice(0, 5);
  const bottom5 = cgdatatemp.slice(cgdatatemp.length - 5, cgdatatemp.length);
  const preparedArr = [...new Set(top5.concat(bottom5))];
  let idArr = [];
  preparedArr.forEach((value) => {
    idArr.push(value.id);
  });
  const sent = getPriceCG(idArr, channel, 'm');

  return sent;
}


//------------------------------------------
//------------------------------------------

// Function for getting total market cap data and BTC/ETH dominance from CG
async function getMarketCap(input, interaction) {
  if (!input) {
    const { data } = await cgGlobal();
    const totalUsd = data?.total_market_cap?.usd;
    const btcDom = data?.market_cap_percentage?.btc;
    const ethDom = data?.market_cap_percentage?.eth;
    if (!Number.isFinite(totalUsd)) throw new Error('Global market cap unavailable');
    const btcText = Number.isFinite(btcDom) ? btcDom.toFixed(2) + '%' : 'n/a';
    const ethText = Number.isFinite(ethDom) ? ethDom.toFixed(2) + '%' : 'n/a';
    return interaction.editReply(`Global market cap **${market.money(totalUsd)}** · BTC ${btcText} · ETH ${ethText}`);
  }
  // Get market cap data for a specific coin from CG.
  const coin = await resolveCoin(input);
  if (!coin) return interaction.editReply(await coinNotFoundMessage(input, { interaction, command: 'mc' }));
  const fmtSupply = v => Number.isFinite(v) ? numberWithCommas(Math.round(v)) : null;
  const btcPrice = convertToBTCPrice(coin.current_price);
  const ethPrice = convertToETHPrice(coin.current_price);
  const fields = [
    ['Market cap', market.money(coin.market_cap)], ['Volume', market.money(coin.total_volume)],
    ['Rank', coin.market_cap_rank], ['Price', market.money(coin.current_price)],
    ['BTC', btcPrice != null ? String(Number(btcPrice.toPrecision(6))) : null],
    ['ETH', ethPrice != null ? String(Number(ethPrice.toPrecision(6))) : null],
    ['Circulating supply', fmtSupply(coin.circulating_supply)],
    ['Total supply', fmtSupply(coin.total_supply)],
    ['Max supply', fmtSupply(coin.max_supply)],
    ...['1h','24h','7d','30d','1y'].map(period => {
      const change = coin['price_change_percentage_' + period + '_in_currency'];
      return [period, Number.isFinite(change) ? change.toFixed(2) + '%' : null];
    })
  ];
  const embed = new EmbedBuilder().setTitle(assetLabel(coin).slice(0, 256)).setColor('#1b51be')
    .setDescription(quoteAge(coin)).addFields(fields.map(([name, value]) => ({
      name, value: value == null || Number.isNaN(value) ? 'n/a' : String(value), inline: true
    })));
  const thumb = safeImageUrl(coin.image);
  if (thumb) embed.setThumbnail(thumb);
  return interaction.editReply({ embeds: [embed] });
}



// The ten highest ranked coins, as exact IDs. The cache is rank-sorted but can carry
// unranked entries ahead of rank 1, so this walks forward from wherever rank 1 actually sits.
function getTop10Symbols() {
  let cursor = 0;
  cgArrayDictParsed.forEach((coin, index) => {
    if (coin.market_cap_rank && coin.market_cap_rank == 1) {
      cursor = index;
    }
  });
  const top10 = [];
  for (let i = 0; i < 10; i++) {
    if (cgArrayDictParsed[cursor + i]) top10.push('id:' + cgArrayDictParsed[cursor + i].id);
  }
  return top10;
}

// Look a coin up by its CoinGecko id. Stored rows keep the id precisely because ticker symbols
// collide (several coins share "BTC"), so pricing a saved holding or alert by symbol can silently
// value it against a different coin than the user picked.
function findCachedCoinById(coinId) {
  if (!coinId) return null;
  for (const coin of cgArrayDictParsed) {
    if (coin && coin.id === coinId) return coin;
  }
  return null;
}

/**
 * The cache first, then one live lookup. Every command that needs market data for a user-named
 * coin should use this rather than a direct ticker lookup, so the page cap stays invisible to users.
 * @param {string} query ticker, name, market cap rank or id:slug
 * @returns {Promise<object|null>}
 */
async function resolveCoin(query) {
  const coin = assets().matches(query)[0];
  if (!coin) return null;
  if (coin.current_price != null) return coin;
  const found = await resolveCoinsByIds([coin.id]);
  return found.get(coin.id) || null;
}


/**
 * Resolves many coin ids at once, for list views.
 *
 * Anything in the market cache is free. Everything else goes into a single /coins/markets request
 * per 250 ids, so a portfolio full of obscure coins costs one credit rather than one per holding.
 * Results share the live lookup cache, so paging through a list repeatedly does not re-charge.
 *
 * @param {Array<string>} coinIds
 * @returns {Promise<Map<string, object>>} id -> coin, missing ids simply absent
 */
async function resolveCoinsByIds(coinIds) {
  const found = new Map();
  const missing = [];

  for (const id of new Set(coinIds)) {
    if (!id) continue;
    const cached = findCachedCoinById(id);
    if (cached) {
      found.set(id, cached);
      continue;
    }
    const live = liveCoinCache.get(id);
    if (live && Date.now() - live.at < LIVE_COIN_CACHE_MS) {
      found.set(id, live.coin);
      continue;
    }
    missing.push(id);
  }

  if (missing.length === 0) return found;

  const CHUNK_SIZE = 250;
  for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
    const chunk = missing.slice(i, i + CHUNK_SIZE);
    try {
      const res = await sharedMarkets(chunk);
      if (!res.ok) {
        console.log(pc.yellow(`Batched CoinGecko lookup returned HTTP ${res.status}; those coins will show as unavailable.`));
        continue;
      }
      for (const coin of res.data) {
        coin.fetchedAt = Date.now();
        found.set(coin.id, coin);
        cacheSet(liveCoinCache, coin.id, { at: Date.now(), coin }, 500);
      }
    }
    catch (err) {
      console.log(pc.yellow('Batched CoinGecko lookup failed: ' + err.message));
    }
  }

  return found;
}

// Portfolios and /cg often ask for the same coins at once. Sorting just the request key
// lets them share a fetch without changing either caller's display order.
const inflightMarkets = new Map();
function sharedMarkets(ids) {
  const key = [...ids].sort().join(',');
  if (!inflightMarkets.has(key)) {
    inflightMarkets.set(key, cgFetch('/coins/markets?vs_currency=usd&ids=' + encodeURIComponent(key) +
      '&price_change_percentage=1h,24h,7d,14d,30d,1y')
      .then(async res => ({ ok: res.ok, status: res.status, data: res.ok ? await res.json() : [] }))
      .finally(() => inflightMarkets.delete(key)));
  }
  return inflightMarkets.get(key);
}


async function getAllTimeHigh(coinInput, channel, interaction) {
  const reply = async (payload) => {
    if (interaction) return interaction.editReply(payload);
    if (channel) return channel.send(payload);
  };

  if (cacheUpdateRunning) {
    await reply(`I'm still completing my initial startup procedures. Currently ${startupProgress}% done, try again in a moment please.`);
    return;
  }

  const coin = await resolveCoin(coinInput);
  if (!coin) {
    await reply(await coinNotFoundMessage(coinInput, { interaction, command: 'ath' }));
    return;
  }

  const downFromAth = coin.ath_change_percentage;
  const upFromAtl = coin.atl_change_percentage;
  const athDate = coin.ath_date ? `<t:${Math.floor(new Date(coin.ath_date).getTime() / 1000)}:R>` : 'unknown';
  const atlDate = coin.atl_date ? `<t:${Math.floor(new Date(coin.atl_date).getTime() / 1000)}:R>` : 'unknown';

  // Distance back to the all-time high, expressed as the multiple the price would have to do.
  const multipleToAth = (coin.current_price && coin.ath) ? (coin.ath / coin.current_price) : null;

  const icon = safeImageUrl(coin.image);
  const embed = new EmbedBuilder()
    .setAuthor({ name: `${coin.name} (${coin.symbol.toUpperCase()})`, ...(icon ? { iconURL: icon } : {}) })
    .addFields(
      { name: 'Current price', value: formatUsd(coin.current_price), inline: true },
      { name: 'All-time high', value: `${formatUsd(coin.ath)}\n${athDate}`, inline: true },
      {
        name: 'Down from ATH',
        value: downFromAth == null ? 'n/a' : `\`${downFromAth.toFixed(1)}%\`` +
          (multipleToAth ? `\n needs a **${multipleToAth.toFixed(2)}x**` : ''),
        inline: true
      },
      { name: 'All-time low', value: `${formatUsd(coin.atl)}\n${atlDate}`, inline: true },
      { name: 'Up from ATL', value: upFromAtl == null ? 'n/a' : `\`+${numberWithCommas(upFromAtl.toFixed(0))}%\``, inline: true },
      { name: 'Rank', value: coin.market_cap_rank ? `#${coin.market_cap_rank}` : 'unranked', inline: true }
    )
    .setColor(downFromAth != null && downFromAth > -25 ? '#2ee08a' : '#ff5a76')
    .setDescription(quoteAge(coin)).setFooter({ text: 'CoinGecko · id:' + coin.id });

  await reply({ embeds: [embed] });
}

async function compareCoins(coin1Input, coin2Input, channel, interaction) {
  const reply = async (payload) => {
    if (interaction) return interaction.editReply(payload);
    if (channel) return channel.send(payload);
  };

  if (cacheUpdateRunning) {
    await reply(`I'm still completing my initial startup procedures. Currently ${startupProgress}% done, try again in a moment please.`);
    return;
  }

  const [coinA, coinB] = await Promise.all([resolveCoin(coin1Input), resolveCoin(coin2Input)]);
  const missing = !coinA ? coin1Input : !coinB ? coin2Input : null;
  if (missing) {
    await reply(await coinNotFoundMessage(missing, { interaction, command: 'compare' }));
    return;
  }
  if (coinA.id === coinB.id) {
    await reply('Those are the same coin! Pick two different ones to compare.');
    return;
  }

  // The classic "what would X be worth at Y's market cap" calculation.
  let projection = 'n/a';
  if (coinA.market_cap && coinB.market_cap && coinA.current_price) {
    const multiple = coinB.market_cap / coinA.market_cap;
    const projectedPrice = coinA.current_price * multiple;
    projection = `**${coinA.symbol.toUpperCase()}** at **${coinB.symbol.toUpperCase()}**'s market cap would be worth\n` +
      `### ${formatUsd(projectedPrice)}\n` +
      `a **${multiple.toFixed(2)}x** from here`;
  }

  const statLine = (coin) =>
    `Price: \`${formatUsd(coin.current_price)}\`\n` +
    `Cap: \`$${abbreviateNumber(coin.market_cap, 2)}\`\n` +
    `Volume: \`$${abbreviateNumber(coin.total_volume, 2)}\`\n` +
    `Rank: \`${coin.market_cap_rank ? '#' + coin.market_cap_rank : 'unranked'}\`\n` +
    `24h: \`${coin.price_change_percentage_24h == null ? 'n/a' : coin.price_change_percentage_24h.toFixed(2) + '%'}\``;

  const thumb = safeImageUrl(coinA.image);
  const embed = new EmbedBuilder()
    .setTitle(`${coinA.symbol.toUpperCase()} vs ${coinB.symbol.toUpperCase()}`)
    .setDescription(projection + '\n' + coinA.name + ' · ' + quoteAge(coinA) + '\n' + coinB.name + ' · ' + quoteAge(coinB))
    .addFields(
      { name: `${coinA.name}`, value: statLine(coinA), inline: true },
      { name: `${coinB.name}`, value: statLine(coinB), inline: true }
    )
    .setColor('#9d8dff')
    .setFooter({ text: 'Powered by CoinGecko', iconURL: 'https://i.imgur.com/EnWbbrN.png' });
  if (thumb) embed.setThumbnail(thumb);

  await reply({ embeds: [embed] });
}

// Trending searches on CoinGecko. Prices are resolved from the local cache where possible so the
// embed stays useful even if the trending endpoint returns coins we have no market data for.
/**
 * CoinGecko's trending searches, cached. Trending is a slow-moving list, and it is reachable from a
 * scheduled post that can run every 30 minutes in every server, and from /ask. Fetching it per
 * invocation was a standing credit drain.
 * @returns {Promise<object|null>} the /search/trending payload, or null when CoinGecko refused
 */
async function getTrendingData() {
  if (cgTrendingCache.data && Date.now() - cgTrendingCache.at < CG_TRENDING_CACHE_MS) {
    return cgTrendingCache.data;
  }
  const res = await cgFetch('/search/trending');
  if (!res.ok) return null;
  const data = await res.json();
  cgTrendingCache = { at: Date.now(), data };
  return data;
}

async function getTrendingCoins(channel, interaction) {
  const reply = payload => interaction ? interaction.editReply(payload) : channel.send(payload);
  const data = await getTrendingData();
  if (!data) throw new Error('Trending data unavailable');
  const trending = (data.coins || []).slice(0, 10);
  if (trending.length === 0) {
    throw new Error('Empty trending data');
  }

  let description = '';
  trending.forEach((entry, index) => {
    const item = entry.item || {};
    const cached = findCachedCoinById(item.id);
    const price = cached ? market.money(cached.current_price) + ' · ' + quoteAge(cached) : 'n/a';
    const change = cached && cached.price_change_percentage_24h != null
      ? `${cached.price_change_percentage_24h >= 0 ? '🟢 +' : '🔴 '}${cached.price_change_percentage_24h.toFixed(2)}%`
      : '';
    const rank = item.market_cap_rank ? `#${item.market_cap_rank}` : 'unranked';
    description += `**${index + 1}.** **${(item.symbol || '?').toUpperCase()}** — ${item.name || 'Unknown'} (${rank})\n` +
      `\u2003${price} ${change}\n`;
  });

  const trendingThumb = safeImageUrl(trending[0]?.item?.large);
  const embed = new EmbedBuilder()
    .setTitle('Trending on CoinGecko')
    .setDescription(description)
    .setColor('#9d8dff')
    .setFooter({ text: 'Most searched in the last 24h · Powered by CoinGecko', iconURL: 'https://i.imgur.com/EnWbbrN.png' })
    .setTimestamp();
  if (trendingThumb) embed.setThumbnail(trendingThumb);

  await reply({ embeds: [embed] });
}


/* --------------------------------------------

    Price alerts.

    Users register a target price. A job checks the latest available quotes every minute
    and DMs them when the target is crossed. Alerts are one row per alert (rather than a
    JSON blob per user) so the scan can select only what it needs and expiry can be pruned in SQL.

  -------------------------------------------- */

const MAX_ALERTS_PER_USER = 25;

async function ensureAlertsTable() {
  // Created on startup so a fresh deployment needs no manual migration step.
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS tsukibot.pricealerts (
      alert_id     BIGSERIAL PRIMARY KEY,
      user_id      VARCHAR(45)  NOT NULL,
      coin_id      VARCHAR(120) NOT NULL,
      symbol       VARCHAR(32)  NOT NULL,
      coin_name    VARCHAR(200) NOT NULL,
      target_price NUMERIC      NOT NULL,
      direction    VARCHAR(5)   NOT NULL,
      channel_id   VARCHAR(45),
      created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      expires_at   TIMESTAMPTZ
    );
  `);
  await dbPool.query('CREATE INDEX IF NOT EXISTS pricealerts_user_id_idx ON tsukibot.pricealerts (user_id);');
  console.log(pc.green('Price alerts table ready.'));
}

async function addPriceAlert(interaction, coinInput, targetPrice) {
  const fast = Boolean(interaction.options.getBoolean('fast'));
  if (fast && !fastAlertsEnabled) return interaction.editReply('Faster checks are disabled here. Leave fast off for regular sampling.');
  const matches = assets().matches(coinInput);
  if (matches.length > 1) return interaction.editReply(ambiguity(matches));
  const coin = await resolveCoin(coinInput);
  if (!coin) {
    await interaction.editReply(await coinNotFoundMessage(coinInput, { interaction, command: 'alert' }));
    return;
  }
  if (!(targetPrice > 0)) {
    await interaction.editReply('Please provide a target price greater than zero.');
    return;
  }
  if (!market.fresh(coin, cacheUpdatedAt, maxQuoteAge) || targetPrice === coin.current_price) {
    await interaction.editReply('A fresh price and a target different from the current price are required.');
    return;
  }

  // Direction is inferred from where the price sits now, which is what people mean in practice:
  // a target above the current price is a "rises to" alert, below it is a "falls to" alert.
  const direction = targetPrice > coin.current_price ? 'above' : 'below';
  const inserted = await jobs.transaction(dbPool, 'alerts:' + interaction.user.id, async db => {
    const count = await db.query('SELECT COUNT(*) FROM tsukibot.pricealerts WHERE user_id=$1', [interaction.user.id]);
    if (Number(count.rows[0].count) >= MAX_ALERTS_PER_USER) return null;
    return db.query(`INSERT INTO tsukibot.pricealerts
      (user_id,coin_id,symbol,coin_name,target_price,direction,recurring,fast)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING alert_id`,
    [interaction.user.id, coin.id, coin.symbol.toUpperCase(), coin.name, targetPrice, direction,
      Boolean(interaction.options.getBoolean('repeat')), fast]);
  });
  if (!inserted) return interaction.editReply('Alert limit reached. Remove an alert first.');

  const movePercent = ((targetPrice - coin.current_price) / coin.current_price) * 100;
  const alertIcon = safeImageUrl(coin.image);
  const embed = new EmbedBuilder()
    .setAuthor({ name: `Alert set for ${coin.name} (${coin.symbol.toUpperCase()})`, ...(alertIcon ? { iconURL: alertIcon } : {}) })
    .setDescription(
      `I'll DM you when **${coin.symbol.toUpperCase()}** goes **${direction}** ${market.money(targetPrice)}.\n\n` +
      `Currently ${formatUsd(coin.current_price)} — that's a **${movePercent >= 0 ? '+' : ''}${movePercent.toFixed(2)}%** move away.`
    )
    .setColor(direction === 'above' ? '#2ee08a' : '#ff5a76')
    .setFooter({ text: `Alert #${inserted.rows[0].alert_id} · id:${coin.id} · DM only · /alert history`
      + (fast ? ' · one-minute checks while budget lasts' : ' · sampled about every 30 min')
      + (aiSettings.alertContext ? ' · AI market commentary enabled' : '') });

  await interaction.editReply({ embeds: [embed] });
}

async function listPriceAlerts(interaction) {
  const result = await dbPool.query(
    'SELECT * FROM tsukibot.pricealerts WHERE user_id = $1 ORDER BY alert_id;',
    [interaction.user.id]
  );

  if (result.rows.length === 0) {
    await interaction.editReply('You have no price alerts set. Create one with `/alert add`.');
    return;
  }

  // Resolved as one batch: coins outside the market cache cost a single request for the whole
  // list rather than one apiece.
  const pricedById = await resolveCoinsByIds(result.rows.map(row => row.coin_id));

  const lines = [];
  for (const row of result.rows) {
    // Priced by coin_id, not symbol: duplicate tickers would otherwise show the wrong coin's price.
    const cached = pricedById.get(row.coin_id);
    const current = market.fresh(cached,cacheUpdatedAt,maxQuoteAge) ? market.money(cached.current_price) + ' · ' + quoteAge(cached) : 'pricing paused until fresh quotes arrive';
    const snoozeMs = row.snooze_until ? new Date(row.snooze_until).getTime() : 0;
    const status = (snoozeMs > Date.now() ? ' · snoozed until ' + relativeTime(snoozeMs) : '')
      + (row.fast && fastAlertsEnabled ? ' · faster checks when available' : '');
    lines.push(`#${row.alert_id} **${row.coin_name}** ${row.direction} ${market.money(Number(row.target_price))} — ${current}${status}${row.recurring ? ' · recurring' : ''}\n`);
  }
  const description = fitEmbedDescription(lines, '\n*…and {n} more alerts. Remove some with /alert remove.*');

  const embed = new EmbedBuilder()
    .setTitle('Your price alerts')
    .addFields({ name: 'Sampling', value: devMode ? 'Development prices are simulated.' :
      'Main price refresh expected ' + relativeTime((Math.floor(Date.now() / 1800000) + 1) * 1800000) + '. Smaller assets use a separate interval.' })
    .setDescription(description)
    .setColor('#9d8dff')
    .setFooter({ text: 'Remove one with /alert remove id:<number>' });

  await interaction.editReply({ embeds: [embed] });
}

async function removePriceAlert(interaction, alertId) {
  // Scoped to the requesting user, so one person can never delete another's alert by guessing an id.
  const result = await dbPool.query(
    'DELETE FROM tsukibot.pricealerts WHERE alert_id = $1 AND user_id = $2 RETURNING symbol, target_price, direction;',
    [alertId, interaction.user.id]
  );

  if (result.rows.length === 0) {
    await interaction.editReply(`No alert \`#${alertId}\` found on your account. Use \`/alert list\` to see your alerts.`);
    return;
  }

  const removed = result.rows[0];
  await interaction.editReply(`Removed alert \`#${alertId}\`: **${removed.symbol}** ${removed.direction} ${market.money(Number(removed.target_price))}.`);
}

// Runs on a timer. One batched price call covers every coin anyone is watching.
//
// The single-run guard keeps two ticks in this process from doing the same price lookups.
// More than one bot process can still see the same crossing. The database decides which
// worker gets to queue it, and a missed refresh must not block delivery of an earlier alert.
let alertScanRunning = false;

async function checkPriceAlerts() {
  if (alertScanRunning) return;
  alertScanRunning = true;
  try {
    try { if (!cacheUpdateRunning) await runPriceAlertScan(); }
    finally { await jobs.deliver(dbPool, 'alert', deliverAlert, telemetry.recordSystemEvent); }
  }
  finally {
    alertScanRunning = false;
  }
}

async function runPriceAlertScan() {
  await dbPool.query('DELETE FROM tsukibot.pricealerts WHERE expires_at IS NOT NULL AND expires_at < NOW();');

  const alerts = await dbPool.query('SELECT * FROM tsukibot.pricealerts WHERE snooze_until IS NULL OR snooze_until <= NOW()');
  if (alerts.rows.length === 0) return;

  /* This scan runs every minute. It used to spend a CoinGecko credit on every one of those runs
     whenever any alert existed: 1,440 a day, which on a demo key is more than four times the
     entire daily budget on its own.

     Ordinary alerts deliberately ride the cache refresh rather than fetching their own quotes. An earlier
     version fetched fresh quotes on a timer, which sounds prudent but bought almost nothing: the
     cache refreshes every 30 minutes, so paying every 20 improved worst-case alert latency from
     30 minutes to 20 while consuming about a fifth of the entire monthly quota. Following the
     cache costs nothing and gives up ten minutes.

     What the cache genuinely cannot answer is a coin outside the pre-cached pages, which has no
     price at all. Those are fetched here, still gated on an interval: without the gate a single
     alert on an obscure coin would fetch every minute, which is how this cost 1,440 a day
     originally. In the normal case, where every watched coin is in the cache, this block never
     needs to fetch an ordinary quote. */

  const coinIds = [...new Set(alerts.rows.map(row => row.coin_id))];
  const prices = Object.create(null);
  for (const coinId of coinIds) {
    // A stale cached quote is deliberately null. Only an absent coin (undefined) belongs
    // in the uncached batch, or an outage could put the entire list on the live endpoint.
    const cached = findCachedCoinById(coinId);
    if (cached) prices[coinId] = market.fresh(cached, cacheUpdatedAt, maxQuoteAge)
      ? { usd: cached.current_price, observed: market.observed(cached, cacheUpdatedAt) } : null;
  }
  const uncached = coinIds.filter(id => prices[id] === undefined);

  const batches = [];
  if (uncached.length > 0 && Date.now() - lastAlertLiveFetch >= ALERT_UNCACHED_INTERVAL_MS) {
    lastAlertLiveFetch = Date.now();
    batches.push({ ids: uncached });
  }
  // Faster checks are opt-in and have their own daily request cap. Leave out any IDs
  // already covered by the ordinary batch on this tick.
  if (fastAlertsEnabled) {
    const normal = new Set(batches[0]?.ids);
    const ids = [...new Set(alerts.rows.filter(a => a.fast && !normal.has(a.coin_id)).map(a => a.coin_id))];
    batches.push({ ids, fast: true });
  }
  for (const { ids, fast } of batches) {
    // CoinGecko accepts a comma-separated id list. Chunk it to keep the URL a sane
    // length if the bot ever ends up watching hundreds of coins.
    for (let i = 0; i < ids.length; i += 100) {
      if (fast && !await jobs.reserveAlertRequest(dbPool,fastAlertLimit)) break;
      const chunk = ids.slice(i, i + 100);
      try {
        const res = await cgFetch(`/simple/price?ids=${encodeURIComponent(chunk.join(','))}&vs_currencies=usd&include_last_updated_at=true`);
        if (!res.ok) continue;
        const data = await res.json();
        for (const id of chunk) {
          const quote = data[id];
          const observed = Number.isFinite(quote?.last_updated_at) && quote.last_updated_at > 0
            ? quote.last_updated_at * 1000 : Date.now();
          if (market.fresh({ current_price: quote?.usd }, observed, maxQuoteAge)
              && observed > (prices[id]?.observed || 0)) prices[id] = { usd: quote.usd, observed };
        }
      } catch { console.warn('Uncached alert prices temporarily unavailable.'); }
    }
  }

  for (const alert of alerts.rows) {
    const price = prices[alert.coin_id]?.usd;
    if (price == null) continue;
    const hit = alert.direction === 'above' ? price >= Number(alert.target_price) : price <= Number(alert.target_price);
    const observed = prices[alert.coin_id].observed;
    if (hit && alert.armed) await jobs.trigger(dbPool, alert, price, observed, telemetry.recordSystemEvent);
    if (!hit && !alert.armed) await jobs.rearm(dbPool, alert, observed);
  }
}

// An alert can contain private financial information. A closed DM leaves a failed
// delivery in /alert history for the user to retry. Never send it to the original channel.
async function deliverAlert(task) {
  const data = task.payload;
  const user = await client.users.fetch(task.user_id);
  const embed = new EmbedBuilder().setTitle(`${data.name} · ${data.direction} ${market.money(data.target)}`)
    .setDescription('Observed ' + market.money(data.price) + ' · id:' + data.coin)
    .setTimestamp(new Date(task.due)).setFooter({ text: 'Private alert · delivery #' + task.delivery_id }).setColor('#9d8dff');
  const message = await user.send({ embeds: [embed], nonce: String(task.delivery_id), enforceNonce: true });
  if (aiSettings.alertContext === true) {
    void alertContextFor({ coin_id: data.coin, coin_name: data.name, symbol: data.symbol }, data.price)
      .then(context => {
        const text = context?.text?.trim();
        if (!text) return;
        const fields = [{ name: 'AI market context', value: text.slice(0, 1000) }];
        const src = sourcesField(context.sources?.slice(0, 1));
        if (src) fields.push(src);
        return message.edit({ embeds: [embed.addFields(fields)] });
      })
      .catch(() => {});
  }
}

async function alertTools(interaction, sub) {
  const user = interaction.user;
  const id = interaction.options.getInteger('id');
  if (sub === 'test') {
    try { await user.send('TsukiBot can deliver private alerts here.'); }
    catch (err) { interaction.failure = err; return interaction.editReply('DM unavailable. Enable DMs or check /alert history.'); }
    return interaction.editReply('Test DM sent.');
  }
  if (sub === 'snooze') {
    const result = await dbPool.query(`UPDATE tsukibot.pricealerts SET snooze_until=NOW()+$3*INTERVAL '1 minute'
      WHERE user_id=$1 AND alert_id=$2`, [user.id,id,interaction.options.getInteger('minutes')]);
    return interaction.editReply(result.rowCount ? 'Alert snoozed.' : 'Alert not found.');
  }
  if (sub === 'retry') {
    const result = await dbPool.query(`UPDATE tsukibot.deliveries SET state='pending',retry_at=NOW(),attempts=0
      WHERE user_id=$1 AND kind='alert' AND state='failed' AND delivery_id=$2`,[user.id,id]);
    return interaction.editReply(result.rowCount ? 'Queued for private delivery.' : 'Failed delivery not found.');
  }
  const { rows } = await dbPool.query(`SELECT * FROM tsukibot.deliveries WHERE user_id=$1 AND kind='alert'
    ORDER BY delivery_id DESC LIMIT 10`,[user.id]);
  return interaction.editReply(rows.map(r => `#${r.delivery_id} · ${r.payload.symbol} ${r.payload.direction} ${market.money(r.payload.target)} · ${market.money(r.payload.price)} · ${r.state} · ${relativeTime(new Date(r.due).getTime())}`).join('\n') || 'No deliveries yet.');
}


/* --------------------------------------------

    Portfolio tracking.

    Deliberately a separate table from tsukibot.profiles rather than an extra column on it: the
    old tbpa watchlist stored its coins as a single delimited string, and bolting amounts onto that
    format would make both features harder to read. /tbpa stays the quick watchlist; /portfolio
    is the one that carries amounts.

  -------------------------------------------- */

const MAX_HOLDINGS_PER_USER = 50;

async function ensureHoldingsTable() {
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS tsukibot.holdings (
      user_id   VARCHAR(45)  NOT NULL,
      coin_id   VARCHAR(120) NOT NULL,
      symbol    VARCHAR(32)  NOT NULL,
      coin_name VARCHAR(200) NOT NULL,
      amount    NUMERIC      NOT NULL,
      PRIMARY KEY (user_id, coin_id)
    );
  `);
  console.log(pc.green('Portfolio holdings table ready.'));
}

async function setHolding(interaction, coinInput, amount) {
  const user = interaction.user.id;
  // An amount of zero is the natural way to say "I no longer hold this", so treat it as a removal.
  if (amount === 0) return interaction.editReply(await personal.removeHolding(dbPool, user, coinInput));
  if (!market.validPrice(amount)) return interaction.editReply('Provide a positive holding amount.');
  const matches = assets().matches(coinInput);
  if (matches.length > 1) return interaction.editReply(ambiguity(matches));
  const coin = await resolveCoin(coinInput);
  if (!coin) return interaction.editReply(await coinNotFoundMessage(coinInput, { interaction, command: 'portfolio' }));
  const cost = interaction.options.getNumber('cost');
  if (cost != null && (!Number.isFinite(cost) || cost < 0)) {
    return interaction.editReply('Cost basis must be zero or greater.');
  }
  // Count and write under the same per-user lock. Updating a holding at the limit is
  // fine, and leaving out the cost should preserve the basis the user already entered.
  const stored = await jobs.transaction(dbPool, 'holdings:' + user, async db => {
    const count = await db.query('SELECT count(*) FROM tsukibot.holdings WHERE user_id=$1 AND coin_id<>$2', [user,coin.id]);
    if (Number(count.rows[0].count) >= MAX_HOLDINGS_PER_USER) return false;
    await db.query(`INSERT INTO tsukibot.holdings(user_id,coin_id,symbol,coin_name,amount,cost_usd)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,coin_id) DO UPDATE SET
      amount=$5,symbol=$3,coin_name=$4,cost_usd=coalesce($6,tsukibot.holdings.cost_usd)`,
    [user,coin.id,coin.symbol.toUpperCase(),coin.name,amount,cost]);
    return true;
  });
  const totalWorth = market.validPrice(coin.current_price) ? market.money(coin.current_price * amount) : 'value unavailable';
  return interaction.editReply(stored ? `Set ${amount} ${assetLabel(coin)} · ${totalWorth} · ${quoteAge(coin)}` : 'Holding limit reached. Use /portfolio remove.');
}

// Renders the portfolio chart page to a PNG buffer via the existing puppeteer cluster.
// Returns null on any failure: the chart is a bonus, and must never take the command down with it.
async function renderPortfolioChart(payload) {
  if (!cluster) return null;

  if (renderBusy()) return null;
  const id = stashPortfolioChart(payload);
  const url = `http://127.0.0.1:${devMode ? 8086 : 8080}/portfolio/${id}`;
  try {
    const card = await cluster.execute(url, async ({ page, data }) => {
      // Portrait and full-page: the card's height varies with how many holdings there are.
      await page.setViewport({ width: 520, height: 390, deviceScaleFactor: 2 });
      // 'load' rather than 'networkidle0': the page is entirely inline CSS and SVG with no
      // subresources, and waiting for network idle on a page that makes no requests can stall.
      const response = await page.goto(data, { waitUntil: 'load', timeout: 15000 });
      if (!response?.ok() || !await page.$('.hero')) throw new Error('Portfolio page unavailable');
      // Buffer.from: newer Node makes Puppeteer return a plain Uint8Array, which discord.js rejects.
      const shot = Buffer.from(await page.screenshot({ type: 'png' }));
      // Release the page's memory before it goes back to the pool.
      await page.goto('about:blank');
      return shot;
    });
    featureHealth.ok(PORTFOLIO_CARD_FEATURE);
    return card;
  }
  catch (err) {
    console.log(pc.yellow('Portfolio chart render failed, sending the embed without it: ' + err.message));
    featureHealth.fail(PORTFOLIO_CARD_FEATURE, { detail: err });
    return null;
  }
  finally {
    portfolioChartPayloads.delete(id);
  }
}

// Portfolio-level change over a timeframe, derived by backing each holding's prior value out of
// its own percentage move. Holdings missing that timeframe are excluded from both sides so they
// cannot skew the result.
function weightedChange(priced, field) {
  let now = 0;
  let before = 0;
  for (const holding of priced) {
    if (holding.value == null || holding[field] == null) continue;
    const prior = holding.value / (1 + holding[field] / 100);
    if (!Number.isFinite(prior) || prior <= 0) continue;
    now += holding.value;
    before += prior;
  }
  if (before <= 0) return null;
  return { percent: ((now - before) / before) * 100, amount: now - before };
}

async function showPortfolio(interaction) {
  const holdings = await dbPool.query(
    'SELECT * FROM tsukibot.holdings WHERE user_id = $1 ORDER BY coin_id;',
    [interaction.user.id]
  );

  if (holdings.rows.length === 0) {
    await interaction.editReply('Your portfolio is empty. Add a holding with `/portfolio set coin:eth amount:2.5`.');
    return;
  }

  // Holdings in the market cache are free. Anything outside it is fetched as one batched request
  // for the whole portfolio, so a wallet full of obscure tokens costs one credit, not one each.
  const pricedById = await resolveCoinsByIds(holdings.rows.map(row => row.coin_id));

  const priced = [];
  let totalValue = 0;

  for (const row of holdings.rows) {
    // By coin_id for the same reason as alerts: symbols are not unique on CoinGecko.
    const coin = pricedById.get(row.coin_id);
    const amount = Number(row.amount);
    if (!market.fresh(coin, cacheUpdatedAt, maxQuoteAge)) {
      priced.push({ symbol: row.symbol, id: row.coin_id, amount, value: null, change24h: null,
        cost: row.cost_usd == null ? null : Number(row.cost_usd) * amount });
      continue;
    }
    const value = coin.current_price * amount;
    totalValue += value;
    priced.push({
      symbol: row.symbol, id: row.coin_id, observed: market.observed(coin,cacheUpdatedAt),
      cost: row.cost_usd == null ? null : Number(row.cost_usd) * amount,
      amount,
      value,
      price: coin.current_price,
      image: coin.image,
      change1h: coin.price_change_percentage_1h_in_currency,
      change24h: coin.price_change_percentage_24h_in_currency ?? coin.price_change_percentage_24h,
      change7d: coin.price_change_percentage_7d_in_currency,
      change30d: coin.price_change_percentage_30d_in_currency,
      athChange: coin.ath_change_percentage
    });
  }

  priced.sort((a, b) => (b.value || 0) - (a.value || 0));
  // An unpriced holding is still part of the portfolio. Show how much we could value,
  // and only count a profit or loss when both the current price and the cost are known.
  const covered = priced.filter(h => h.value != null);
  const coverage = covered.length + '/' + priced.length + ' priced';
  const basis = covered.filter(h => h.cost != null);
  const profit = basis.reduce((n,h) => n + h.value - h.cost, 0);
  const totalLabel = !covered.length ? 'Unavailable' : formatUsdAmount(totalValue);
  const valueLabel = covered.length === priced.length ? 'Total value' : 'Priced subtotal';
  if (interaction.options.getSubcommand() === 'export') {
    const rows = priced.map(h => [h.id,h.symbol,h.amount,h.price,h.value,h.cost,h.cost == null || h.value == null ? null : h.value - h.cost,
      h.observed && new Date(h.observed).toISOString()]);
    return interaction.editReply({ content: coverage + ' · ' + valueLabel + ' ' + totalLabel,
      files: [{ name: 'portfolio.csv', attachment: personal.csv([['ID','Asset','Amount','USD price','USD value','USD cost','Unrealized P/L','Observed UTC'], ...rows]) }] });
  }
  const move = (pct) => pct == null ? '  --  ' : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;

  // Discord embeds render in a proportional font, so padding with spaces does nothing there.
  // The holdings table therefore lives in a code block, which is the only way to get columns
  // to actually line up.
  const symbolWidth = Math.max(4, ...priced.map(h => h.symbol.length));
  const valueWidth = Math.max(6, ...priced.map(h => h.value == null ? 0 : formatUsdAmount(h.value).length));

  const holdingBlocks = priced.map(holding => {
    if (holding.value == null) {
      return holding.symbol + ' · ' + holding.id + ' · no fresh price';
    }
    const share = totalValue > 0 ? (holding.value / totalValue) * 100 : 0;
    // The @ price keeps full precision (sub-cent coins need it); the dollar value does not.
    return `${holding.symbol.padEnd(symbolWidth)} ${(share.toFixed(1) + '%').padStart(6)} ` +
      `${formatUsdAmount(holding.value).padStart(valueWidth)}\n` +
      `  ${holding.amount} @ ${market.money(holding.price)} · ${holding.id}`;
  });

  // Portfolio-level performance across every timeframe the cache carries.
  const timeframes = [
    { label: '1h', field: 'change1h' },
    { label: '24h', field: 'change24h' },
    { label: '7d', field: 'change7d' },
    { label: '30d', field: 'change30d' }
  ].map(t => ({ ...t, result: weightedChange(priced, t.field) })).filter(t => t.result);

  const dayChange = timeframes.find(t => t.label === '24h');

  // Render the chart before building the embed, because what the embed needs to say depends on
  // whether the chart is there to say it. With a chart, repeating the total and every timeframe
  // in text just prints the same figures twice a few pixels apart.
  const chartSlices = priced
    .filter(h => h.value != null && totalValue > 0)
    .map(h => ({ symbol: h.symbol, share: (h.value / totalValue) * 100, value: formatUsdAmount(h.value) }));
  if (chartSlices.length > 8) {
    const rest = chartSlices.splice(7);
    chartSlices.push({ symbol: 'Other', share: rest.reduce((n,s) => n + s.share, 0) });
  }

  let chart = null;
  if (chartSlices.length > 0 && timeframes.length > 0) {
    chart = await renderPortfolioChart({
      slices: chartSlices,
      timeframes: timeframes.map(t => ({
        label: t.label,
        percent: t.result.percent,
        amount: t.result.amount,
        amountLabel: formatUsdAmount(Math.abs(t.result.amount))
      })),
      totalLabel, valueLabel
    });
  }

  // Fit as many holdings as the description allows, leaving room for the fences and the note.
  const FENCE_OVERHEAD = 10;
  let descriptionBody = '';
  let shown = 0;
  for (const block of holdingBlocks) {
    if (descriptionBody.length + block.length + FENCE_OVERHEAD > EMBED_DESCRIPTION_LIMIT - 140) break;
    descriptionBody += (shown > 0 ? '\n\n' : '') + block;
    shown++;
  }
  const hiddenCount = holdingBlocks.length - shown;
  const description = '```\n' + descriptionBody + '\n```' +
    (hiddenCount > 0 ? `\n*…and ${hiddenCount} more holdings (download all rows with /portfolio export).*` : '');

  const embed = new EmbedBuilder()
    .setTitle('Your portfolio · ' + coverage)
    .setDescription(description)
    .setColor(dayChange && dayChange.result.percent < 0 ? '#ff5a76' : '#2ee08a')
    .setFooter({ text: 'CoinGecko · returns use current positions and available history · oldest included quote' });
  if (covered.length) embed.setTimestamp(new Date(Math.min(...covered.map(h => h.observed))));
  if (basis.length) embed.addFields({ name: 'Unrealized profit/loss · ' + basis.length + ' holdings with cost', value:
    (profit < 0 ? '−' : '+') + formatUsdAmount(Math.abs(profit)) });

  if (chart) {
    // The chart carries the total and every timeframe, so the text only anchors the total.
    embed.addFields({ name: valueLabel, value: totalLabel });
  }
  else {
    // No chart: the embed has to carry the performance table itself.
    const amountWidth = Math.max(7, ...timeframes.map(t =>
      ((t.result.amount >= 0 ? '+' : '-') + formatUsdAmount(Math.abs(t.result.amount))).length));
    const performanceLines = timeframes.map(t => {
      const percent = `${t.result.percent >= 0 ? '+' : ''}${t.result.percent.toFixed(2)}%`;
      const amount = `${t.result.amount >= 0 ? '+' : '-'}${formatUsdAmount(Math.abs(t.result.amount))}`;
      return `${(t.label + ':').padEnd(5)}${percent.padStart(8)}${amount.padStart(amountWidth + 2)}`;
    }).join('\n');
    const totalRow = 'value: ' + totalLabel;
    embed.addFields({
      name: valueLabel,
      value: '```\n' + totalRow + '\n' + (performanceLines || 'no performance data') + '\n```'
    });
  }

  // Best and worst 24h movers, only meaningful once there is more than one holding to compare.
  const withChange = priced.filter(h => h.value != null && h.change24h != null);
  if (withChange.length >= 2) {
    const sortedByChange = [...withChange].sort((a, b) => b.change24h - a.change24h);
    const best = sortedByChange[0];
    const worst = sortedByChange[sortedByChange.length - 1];
    embed.addFields(
      { name: 'Best 24h', value: `**${best.symbol}** ${move(best.change24h)}`, inline: true },
      { name: 'Worst 24h', value: `**${worst.symbol}** ${move(worst.change24h)}`, inline: true }
    );

    // With a single holding this is just that coin's ATH distance, which /ath answers better.
    const withAth = priced.filter(h => h.value != null && h.athChange != null);
    if (withAth.length > 0) {
      const furthest = [...withAth].sort((a, b) => a.athChange - b.athChange)[0];
      embed.addFields({
        name: 'Furthest below ATH',
        value: `**${furthest.symbol}** ${furthest.athChange.toFixed(1)}%`,
        inline: true
      });
    }
  }

  // Largest holding's icon, as a small visual anchor.
  const largest = priced.find(h => safeImageUrl(h.image));
  if (largest) embed.setThumbnail(safeImageUrl(largest.image));

  const reply = { embeds: [embed] };
  if (chart) {
    embed.setImage('attachment://portfolio.png');
    reply.files = [{ attachment: chart, name: 'portfolio.png' }];
  }

  await interaction.editReply(reply);
}

async function clearPortfolio(interaction) {
  const user = interaction.user.id;
  const snapshot = async db => (await db.query('SELECT coin_id,xmin::text AS revision FROM tsukibot.holdings WHERE user_id=$1 ORDER BY coin_id', [user])).rows;
  // Confirm the holdings the user saw. If another command edits the portfolio while
  // the button is on screen, ask them to review the new list before clearing it.
  const before = await snapshot(dbPool);
  if (!before.length) return interaction.editReply('Your portfolio is empty.');
  return interaction.editReply(personal.confirmation(user, 'Clear portfolio', `Remove all ${before.length} holdings?`,
    () => jobs.transaction(dbPool,'holdings:' + user, async db => {
      if (JSON.stringify(before) !== JSON.stringify(await snapshot(db))) return 'Holdings changed. Review your portfolio first.';
      await db.query('DELETE FROM tsukibot.holdings WHERE user_id=$1', [user]);
      return 'Portfolio cleared.';
    })));
}


/* --------------------------------------------

    AI features.

    /brief, /why, /ask, /translate and the Explain button under charts all call Claude through
    src/ai.js. This section owns the Discord side of them: the shared client, the daily limits,
    logging what each call cost, and turning a failure into a reply.

    Every one of them says it is not configured, rather than failing, when there is no Anthropic key.

    Limits are optional and live under "ai" in keys.api:

      "ai": { "perUserDaily": 15, "dailyBudgetUsd": 10 }

    perUserDaily caps how many answers one person can generate per UTC day (bot admins are exempt).
    dailyBudgetUsd stops all AI generation for the rest of the UTC day once the estimated spend
    reaches it. Cached answers count against neither. PostgreSQL keeps the reservations across restarts.

  -------------------------------------------- */

// Discord rejects an embed whose description exceeds 4096 characters. A user with dozens of
// holdings or alerts can generate more than that, so lists are trimmed to fit with a note saying so.
const EMBED_DESCRIPTION_LIMIT = 4096;

function fitEmbedDescription(lines, overflowNote) {
  let description = '';
  let shown = 0;
  for (const line of lines) {
    // Leave room for the overflow note we may still need to append.
    if (description.length + line.length > EMBED_DESCRIPTION_LIMIT - 120) break;
    description += line;
    shown++;
  }
  if (shown < lines.length) {
    description += overflowNote.replace('{n}', String(lines.length - shown));
  }
  return description;
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const aiSettings = (keys && keys.ai) || {};
const aiBudget = require('./src/ai-budget');
const aiLimits = {
  perUserDaily: positiveNumber(aiSettings.perUserDaily, 15),
  dailyBudgetUsd: positiveNumber(aiSettings.dailyBudgetUsd, 10),
  reserveUsd: positiveNumber(aiSettings.reserveUsd, 0.50)
};
// A scheduled brief has no caller to charge. It still uses the shared daily budget.
function runAI(interaction, operation) {
  const id = interaction?.user?.id;
  return aiBudget.run(dbPool, aiLimits, id && !isBotAdmin(id) ? id : null, operation, ai.sumUsage);
}

const AI_EMBED_COLOR = '#9d8dff';

let anthropicClient;

// One client for the life of the process, so its connection pool is reused between calls.
function getAnthropicClient() {
  if (anthropicClient !== undefined) return anthropicClient;
  const apiKey = process.env.ANTHROPIC_API_KEY || keys.anthropic;
  if (!apiKey) {
    anthropicClient = null;
    return null;
  }
  const Anthropic = require('@anthropic-ai/sdk');
  const AnthropicClient = Anthropic.default || Anthropic;
  anthropicClient = new AnthropicClient({ apiKey, timeout: 60000, maxRetries: 1 });
  return anthropicClient;
}

/**
 * Gate for a user-triggered AI command: configured, started up, and within the daily limits.
 * Replies ephemerally when the answer is no, so it must run before the interaction is deferred.
 * @param {object} interaction
 * @param {{needsMarketData?: boolean}} [options]
 * @returns {Promise<boolean>} true when the caller may go ahead
 */
async function aiCommandReady(interaction, { needsMarketData = true } = {}) {
  if (!getAnthropicClient()) {
    await interaction.reply({ content: 'Sorry, AI features are not configured on this bot. The bot administrator needs to add an Anthropic API key.', flags: MessageFlags.Ephemeral });
    return false;
  }
  if (!dbReady) {
    await interaction.reply({ content: 'Storage is not ready yet. Retry shortly.', flags: MessageFlags.Ephemeral });
    return false;
  }
  if (needsMarketData && cacheUpdateRunning) {
    await interaction.reply({ content: `I'm still completing my initial startup procedures. Currently ${startupProgress}% done, try again in a moment please.`, flags: MessageFlags.Ephemeral });
    return false;
  }
  return true;
}

/**
 * Adds a finished call to today's spend, logs it, and records it in telemetry, so AI cost can be
 * read back per feature with the rest of the usage data.
 * @param {string} feature
 * @param {object} usage from src/ai.js sumUsage
 * @param {{userId?: string, guildId?: string, channelId?: string, durationMs?: number}} [context]
 */
function recordAiCall(feature, usage, context = {}) {
  const tokensIn = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  console.log(pc.magenta(`AI ${feature}: `) + pc.cyan(`${tokensIn} tokens in, ${usage.outputTokens} out` +
    (usage.webSearches ? `, ${usage.webSearches} web searches` : '') + `, ~$${usage.costUsd.toFixed(4)}`) +
    (usage.fellBack ? pc.yellow(' (answered by the fallback model)') : ''));
  telemetry.recordSystemEvent('ai-call', {
    subcommand: feature,
    userId: context.userId,
    guildId: context.guildId,
    channelId: context.channelId,
    params: {
      model: ai.MODEL,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cache_read_tokens: usage.cacheReadTokens,
      cache_write_tokens: usage.cacheWriteTokens,
      web_searches: usage.webSearches,
      requests: usage.requests,
      fell_back: usage.fellBack,
      est_cost_usd: usage.costUsd
    },
    durationMs: context.durationMs
  });
}

function aiContext(interaction, startedAt) {
  return { userId: interaction.user.id, guildId: interaction.guildId, channelId: interaction.channelId, durationMs: Date.now() - startedAt };
}

const AI_BUDGET_ERROR = 'AI_BUDGET';

/** What to tell the user when an AI request fails. */
function aiFailureMessage(err) {
  if (err?.code === 'AI_LIMIT') return 'Your daily AI allowance is exhausted. It resets at midnight UTC.';
  if (err && err.code === AI_BUDGET_ERROR) {
    return 'TsukiBot\'s AI features have reached their limit for today. They reset at midnight UTC.';
  }
  if (err instanceof ai.AiDeclinedError) {
    return 'Sorry, I couldn\'t produce an answer for that. Try rephrasing it, or try again later.';
  }
  const Anthropic = require('@anthropic-ai/sdk');
  const sdk = Anthropic.default || Anthropic;
  if (err instanceof sdk.RateLimitError || err instanceof sdk.InternalServerError || err instanceof sdk.APIConnectionError) {
    return 'The AI service is busy right now. Please try again in a minute.';
  }
  return 'Sorry, the AI request failed. Please try again later.';
}

function logAiFailure(feature, err) {
  console.warn('AI request failed', feature, err.code || err.name);
}

/**
 * An embed field linking the web pages an answer cites. Titles come from the web, so the
 * characters that would break a markdown link are removed and the URL is percent-escaped.
 * @param {Array<{title: string, url: string}>} sources
 * @returns {{name: string, value: string}|null}
 */
function sourcesField(sources) {
  let value = '';
  for (const source of sources || []) {
    if (!/^https?:\/\//i.test(source.url)) continue;
    const title = source.title.replace(/[[\]]/g, '').slice(0, 90) || 'source';
    const url = source.url.replace(/\)/g, '%29').replace(/\s/g, '%20');
    const line = `• [${title}](${url})\n`;
    if (value.length + line.length > 1024) break;
    value += line;
  }
  return value ? { name: 'Sources', value: value.trim() } : null;
}

/** Bounded insert for the answer caches below: the oldest entry goes once the map is full. */
function cacheSet(map, key, value, limit = 200) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

async function fetchFearGreed() {
  try {
    const res = await fetch('https://api.alternative.me/fng/?limit=1');
    if (!res.ok) return null;
    const data = await res.json();
    const entry = data && data.data && data.data[0];
    return entry ? { value: Number(entry.value), classification: entry.value_classification } : null;
  }
  catch {
    return null;
  }
}

/* --------------------------------------------

    AI market brief.

    Composes the data the bot already caches into one glanceable summary. The result is cached
    globally: the underlying market data is identical for every server, so there is no reason to
    pay for the same summary twice. /brief accepts a brief up to 20 minutes old, and scheduled posts
    one up to an hour old, so a server posting every 30 minutes does not trigger a new one each time.

    When the market has moved notably, the brief may search the web for the news behind the move.

  -------------------------------------------- */

const BRIEF_CACHE_MS = 20 * 60 * 1000;
const BRIEF_SCHEDULED_MAX_AGE_MS = 60 * 60 * 1000;
let briefCache = { text: null, sources: [], generatedAt: 0 };
let briefInFlight = null;

// Gather the market data the brief is written from, entirely out of the existing caches.
async function collectMarketSnapshot() {
  const ranked = cgArrayDictParsed
    .filter(coin => coin && coin.market_cap_rank && coin.market_cap_rank <= 10)
    .sort((a, b) => a.market_cap_rank - b.market_cap_rank);
  const topCoins = ranked
    .map(coin => `${coin.symbol.toUpperCase()}: ${formatUsd(coin.current_price)} ` +
      `(24h ${coin.price_change_percentage_24h == null ? 'n/a' : coin.price_change_percentage_24h.toFixed(2) + '%'})`);

  const movable = cgArrayDictParsed.filter(coin =>
    coin.market_cap_rank != null && coin.price_change_percentage_24h != null && coin.total_volume >= 1000000);
  const sorted = [...movable].sort((a, b) => b.price_change_percentage_24h - a.price_change_percentage_24h);
  // Named as well as ticked: small tokens reuse big tickers (there are movers listed as "BTC"), and
  // a bare symbol made the brief describe a 30% crash in a token that is not Bitcoin.
  const describeMover = coin => `${coin.symbol.toUpperCase()} (${coin.name}) ${coin.price_change_percentage_24h.toFixed(1)}%`;

  const fearGreed = await fetchFearGreed();

  let globalStats = 'unavailable';
  let marketCap24h = null;
  try {
    const { data } = await cgGlobal();
    marketCap24h = data.market_cap_change_percentage_24h_usd;
    globalStats = `total market cap $${abbreviateNumber(data.total_market_cap.usd, 2)}, ` +
      `24h volume $${abbreviateNumber(data.total_volume.usd, 2)}, ` +
      `BTC dominance ${data.market_cap_percentage.btc.toFixed(1)}%, ` +
      `market cap 24h change ${marketCap24h.toFixed(2)}%`;
  }
  catch {
    // Non-fatal: the brief simply omits the global figures.
  }

  const btc = ranked.find(coin => coin.id === 'bitcoin');
  return {
    text: [
      `Global: ${globalStats}`,
      `Fear & Greed index: ${fearGreed ? `${fearGreed.value} (${fearGreed.classification})` : 'unavailable'}`,
      `Top 10 by market cap: ${topCoins.join('; ')}`,
      `Biggest 24h gainers: ${sorted.slice(0, 5).map(describeMover).join(', ')}`,
      `Biggest 24h losers: ${sorted.slice(-5).reverse().map(describeMover).join(', ')}`
    ].join('\n'),
    moves: {
      btc24h: btc ? btc.price_change_percentage_24h : null,
      marketCap24h,
      topCoin24h: ranked.map(coin => coin.price_change_percentage_24h)
    }
  };
}

async function generateBrief() {
  const startedAt = Date.now();
  const snapshot = await collectMarketSnapshot();
  const result = await runAI(null, () => ai.writeMarketBrief(getAnthropicClient(), snapshot.text, { searchNews: ai.briefNeedsNews(snapshot.moves) }));
  recordAiCall('brief', result.usage, { durationMs: Date.now() - startedAt });
  briefCache = { text: result.text, sources: result.sources, generatedAt: Date.now() };
  return { ...briefCache, cached: false };
}

/**
 * The current brief, generating a new one only when the cached one is older than maxAgeMs.
 * Callers that arrive while one is being written share it rather than starting another.
 * @param {number} maxAgeMs
 * @returns {Promise<{text: string, sources: Array<object>, generatedAt: number, cached: boolean}>}
 */
async function getBrief(maxAgeMs) {
  if (briefCache.text && Date.now() - briefCache.generatedAt < maxAgeMs) {
    return { ...briefCache, cached: true };
  }
  if (!briefInFlight) {
    briefInFlight = generateBrief().finally(() => { briefInFlight = null; });
  }
  return briefInFlight;
}

function buildBriefEmbed(brief) {
  const embed = new EmbedBuilder()
    .setTitle('Market Brief')
    .setDescription(brief.text.slice(0, 4000))
    .setColor(AI_EMBED_COLOR)
    .setFooter({ text: 'AI summary of CoinGecko data · not financial advice' })
    .setTimestamp(new Date(brief.generatedAt));
  const sources = sourcesField(brief.sources);
  if (sources) embed.addFields(sources);
  return embed;
}

async function getMarketBrief(interaction) {
  if (!getAnthropicClient()) {
    await interaction.editReply('Sorry, the market brief command is not configured. The bot administrator needs to add an Anthropic API key.');
    return;
  }

  if (!dbReady) {
    await interaction.editReply('Storage is not ready yet. Retry shortly.');
    return;
  }

  if (cacheUpdateRunning) {
    await interaction.editReply(`I'm still completing my initial startup procedures. Currently ${startupProgress}% done, try again in a moment please.`);
    return;
  }

  try {
    const brief = await getBrief(BRIEF_CACHE_MS);
    await interaction.editReply({ embeds: [buildBriefEmbed(brief)] });
  }
  catch (err) {
    interaction.failure = err;
    logAiFailure('brief', err);
    await interaction.editReply(aiFailureMessage(err));
  }
}

/* --------------------------------------------

    /why <coin>

    Explains a coin's recent move from its figures, the wider market's, and a web search for news.
    Cached per coin for 30 minutes across every server, so a coin everyone is asking about costs
    one answer rather than one per question.

  -------------------------------------------- */

const WHY_CACHE_MS = 30 * 60 * 1000;
const whyCache = new Map();

/** Bitcoin and whole-market figures, so an explanation can tell a coin's own move from the market's. */
async function marketContextText() {
  const lines = [];
  const btc = findCachedCoinById('bitcoin');
  if (btc) {
    const facts = coinFacts(btc);
    lines.push(`Bitcoin: price $${facts.price_usd}, 24h ${facts.change_24h_pct}%, 7d ${facts.change_7d_pct}%, 30d ${facts.change_30d_pct}%`);
  }
  try {
    const { data } = await cgGlobal();
    lines.push(`Total crypto market cap: $${abbreviateNumber(data.total_market_cap.usd, 2)}, ` +
      `24h change ${data.market_cap_change_percentage_24h_usd.toFixed(2)}%`);
  }
  catch {
    // Optional context.
  }
  return lines.join('\n') || 'unavailable';
}

async function explainCoinMove(interaction, coinInput) {
  const startedAt = Date.now();
  try {
    const coin = await resolveCoin(coinInput);
    if (!coin) {
      await interaction.editReply(await coinNotFoundMessage(coinInput, { interaction, command: 'why' }));
      return;
    }

    let entry = whyCache.get(coin.id);
    if (!entry || Date.now() - entry.generatedAt >= WHY_CACHE_MS) {
      const computeWhy = async () => {
        const result = await runAI(interaction, async () => ai.explainMove(getAnthropicClient(), {
          name: coin.name, symbol: coin.symbol.toUpperCase(),
          facts: coinFactsText(coinFacts(coin)), marketFacts: await marketContextText()
        }));
        recordAiCall('why', result.usage, aiContext(interaction, startedAt));
        const value = { text: result.text, sources: result.sources, generatedAt: Date.now() };
        cacheSet(whyCache, coin.id, value);
        return value;
      };
      try {
        entry = await aiBudget.shared('why:' + coin.id, computeWhy);
      } catch (err) {
        // Another concurrent caller hitting their own personal daily limit must not reject us.
        if (err?.code === 'AI_LIMIT' && err.ownerId && err.ownerId !== interaction.user.id) {
          entry = await aiBudget.shared('why:' + coin.id, computeWhy);
        } else {
          throw err;
        }
      }
    }

    const embed = new EmbedBuilder()
      .setTitle(`Why ${coin.name} (${coin.symbol.toUpperCase()}) moved`)
      .setDescription(entry.text.slice(0, 4000))
      .setColor(AI_EMBED_COLOR)
      .setFooter({ text: 'AI summary · prices from CoinGecko · not financial advice' })
      .setTimestamp(new Date(entry.generatedAt));
    const thumb = safeImageUrl(coin.image);
    if (thumb) embed.setThumbnail(thumb);
    const sources = sourcesField(entry.sources);
    if (sources) embed.addFields(sources);
    await interaction.editReply({ embeds: [embed] });
  }
  catch (err) {
    interaction.failure = err;
    logAiFailure('why', err);
    await interaction.editReply(aiFailureMessage(err));
  }
}

/* --------------------------------------------

    /ask <question>

    A free-form question, answered by Claude with the bot's own market lookups as tools (see
    src/ai-tools.js) plus web search. The tools only read the caches and public APIs the slash
    commands already use, so a question can never change anything.

  -------------------------------------------- */

const ASK_MAX_QUESTION_CHARS = 300;

/** Data access for the /ask tools, reading the same caches the slash commands do. */
function aiMarketDeps() {
  return {
    resolveCoin,
    isFresh: coin => market.fresh(coin, cacheUpdatedAt, maxQuoteAge),
    marketCoins: () => cgArrayDictParsed,
    marketOverview: async () => {
      const [global, fearGreed] = await Promise.all([cgGlobal().catch(() => null), fetchFearGreed()]);
      const data = global && global.data;
      if (!data && !fearGreed) return { error: 'market overview is unavailable right now' };
      return {
        total_market_cap_usd: data ? Number(data.total_market_cap.usd.toPrecision(4)) : null,
        market_cap_change_24h_pct: data ? Number(data.market_cap_change_percentage_24h_usd.toFixed(2)) : null,
        total_volume_24h_usd: data ? Number(data.total_volume.usd.toPrecision(4)) : null,
        btc_dominance_pct: data ? Number(data.market_cap_percentage.btc.toFixed(2)) : null,
        eth_dominance_pct: data ? Number(data.market_cap_percentage.eth.toFixed(2)) : null,
        active_cryptocurrencies: data ? data.active_cryptocurrencies : null,
        fear_greed_index: fearGreed
      };
    },
    forexRates: () => forexRates,
    trending: async () => {
      const data = await getTrendingData();
      if (!data) return { error: 'CoinGecko trending data is unavailable right now' };
      return (data.coins || []).slice(0, 10).map(({ item }) => ({
        name: item.name,
        symbol: (item.symbol || '').toUpperCase(),
        market_cap_rank: item.market_cap_rank || null,
        change_24h_pct: item.data && item.data.price_change_percentage_24h && item.data.price_change_percentage_24h.usd != null
          ? Number(item.data.price_change_percentage_24h.usd.toFixed(2)) : null
      }));
    },
    fundingRates: async (base) => {
      const results = await Promise.all(FUNDING_EXCHANGES.map(exchange => fetchFundingRateFrom(exchange, base)));
      return results.filter(Boolean).map(rate => ({
        exchange: rate.exchange,
        symbol: rate.symbol,
        funding_rate_pct: Number((rate.fundingRate * 100).toFixed(4)),
        next_funding: rate.fundingDatetime || rate.nextFundingDatetime || null
      }));
    },
    aaveUsdc,
    ethGas: async () => {
      if (!keys.etherscan) return { error: 'Etherscan is not configured.' };
      // The URL carries the Etherscan key, so errors here describe the failure without it.
      const res = await fetch(`https://api.etherscan.io/v2/api?chainid=1&module=gastracker&action=gasoracle&apikey=${keys.etherscan}`);
      if (!res.ok) return { error: `Etherscan returned HTTP ${res.status}` };
      const data = await res.json();
      if (data.status !== '1' || typeof data.result !== 'object') return { error: 'Etherscan gas data is unavailable right now' };
      return {
        safe_gwei: Number(data.result.SafeGasPrice),
        standard_gwei: Number(data.result.ProposeGasPrice),
        fast_gwei: Number(data.result.FastGasPrice),
        base_fee_gwei: Number(data.result.suggestBaseFee)
      };
    }
  };
}

async function answerAsk(interaction, rawQuestion) {
  const startedAt = Date.now();
  const question = String(rawQuestion || '').trim().slice(0, ASK_MAX_QUESTION_CHARS);
  if (!question) {
    await interaction.editReply('Please enter a question to ask.');
    return;
  }
  try {
    const result = await runAI(interaction, () => ai.answerQuestion(getAnthropicClient(), question, buildMarketTools(aiMarketDeps())));
    recordAiCall('ask', result.usage, aiContext(interaction, startedAt));

    const embed = new EmbedBuilder()
      .setAuthor({ name: `${interaction.user.username} asked`, iconURL: interaction.user.displayAvatarURL() })
      .setTitle(question.length > 250 ? question.slice(0, 247) + '...' : question)
      .setDescription(result.text.slice(0, 4000))
      .setColor(AI_EMBED_COLOR)
      .setFooter({ text: 'AI answer from live market data · not financial advice' })
      .setTimestamp();
    const sources = sourcesField(result.sources);
    if (sources) embed.addFields(sources);
    await interaction.editReply({ embeds: [embed] });
  }
  catch (err) {
    interaction.failure = err;
    logAiFailure('ask', err);
    await interaction.editReply(aiFailureMessage(err));
  }
}

/* --------------------------------------------

    /translate <text> [to]

    Claude in place of Google Translate: it keeps tickers and crypto slang intact, translates into
    any language rather than English only, and needs no Google Cloud project. The reply is an embed
    so a translated @everyone or role mention cannot ping anyone.

  -------------------------------------------- */

async function translateMessage(interaction, text, targetLanguage) {
  const startedAt = Date.now();
  try {
    const result = await runAI(interaction, () => ai.translateText(getAnthropicClient(), text, targetLanguage));
    recordAiCall('translate', result.usage, aiContext(interaction, startedAt));
    const embed = new EmbedBuilder()
      .setDescription(result.translation.slice(0, 4000))
      .setColor(AI_EMBED_COLOR)
      .setFooter({ text: `Translated from ${result.sourceLanguage || 'the original'} to ${targetLanguage} by AI` });
    await interaction.editReply({ embeds: [embed] });
  }
  catch (err) {
    interaction.failure = err;
    logAiFailure('translate', err);
    await interaction.editReply(aiFailureMessage(err));
  }
}

/* --------------------------------------------

    "Did you mean" for coin lookups that found nothing.

    Typo and prefix matching over CoinGecko's full coin list runs first and is free. Claude is
    asked only when that finds nothing or the query reads like a description, and every coin it
    names is checked against the real list before it is shown. Answers are cached per query for a
    day, and spend only the bot-wide budget: a typo should not use up someone's daily AI answers.

    Each miss from a user is recorded as a "coin-not-found" telemetry event with what was
    suggested, so the weekly digest shows how often lookups miss and what people were after.

  -------------------------------------------- */

const SUGGESTION_CACHE_MS = 24 * 60 * 60 * 1000;
const suggestionCache = new Map();
let suggestionPool = { builtAt: 0, size: -1, coins: [] };

/** CoinGecko's full coin list with market cap ranks from the cache, rebuilt when the list changes. */
function coinSuggestionPool() {
  if (suggestionPool.size === cgCoinList.length && Date.now() - suggestionPool.builtAt < 30 * 60 * 1000) {
    return suggestionPool.coins;
  }
  const ranks = new Map(cgArrayDictParsed.map(coin => [coin.id, coin.market_cap_rank]));
  const coins = cgCoinList
    .filter(coin => coin && coin.id && coin.symbol)
    .map(coin => ({ id: coin.id, symbol: coin.symbol, name: coin.name || coin.id, rank: ranks.get(coin.id) || null }));
  suggestionPool = { builtAt: Date.now(), size: cgCoinList.length, coins };
  return coins;
}

/**
 * The real coin an AI guess refers to: ticker and name together first, then the name alone, then
 * the ticker alone but only for a coin in the market cache, so an obscure token sharing a big
 * ticker is never offered.
 */
function matchGuess(guess, pool) {
  const symbol = String(guess.symbol || '').toLowerCase();
  const name = coinSuggest.normalize(guess.name);
  const best = (list) => list.sort((a, b) => (a.rank || Infinity) - (b.rank || Infinity))[0] || null;
  const bySymbol = pool.filter(coin => coin.symbol.toLowerCase() === symbol);
  return best(bySymbol.filter(coin => coinSuggest.normalize(coin.name) === name || coinSuggest.normalize(coin.id) === name)) ||
    best(pool.filter(coin => coinSuggest.normalize(coin.name) === name)) ||
    best(bySymbol.filter(coin => coin.rank)) ||
    null;
}

/**
 * Up to three coins the user probably meant, best first.
 * @param {string} query
 * @returns {Promise<Array<{id: string, symbol: string, name: string, rank: number|null}>>}
 */
async function suggestCoinsFor(query, allowAI) {
  const key = coinSuggest.normalize(query);
  if (key.length < 2) return [];
  const cached = suggestionCache.get(key);
  if (cached && Date.now() - cached.at < SUGGESTION_CACHE_MS) return cached.suggestions;

  const pool = coinSuggestionPool();
  let suggestions = coinSuggest.suggestCoins(query, pool);
  // A close typo match is the answer already. Claude is for when there is none, or when a
  // description only produced loose matches.
  const worthAsking = suggestions.length === 0 || (coinSuggest.looksDescriptive(query) && suggestions[0].score > 1);
  if (allowAI && aiSettings.coinSuggestions === true && worthAsking && key.length >= 3 && getAnthropicClient()) {
    try {
      // Several lookups can wait on the same request. Record its cost once, alongside the call.
      const guesses = await aiBudget.shared('guess:' + key, async () => {
        const startedAt = Date.now();
        const result = await runAI(null, () => ai.guessCoins(getAnthropicClient(), String(query).slice(0, 100)));
        recordAiCall('coin-guess', result.usage, { durationMs: Date.now() - startedAt });
        return result.guesses;
      });
      const guessed = guesses.map(guess => matchGuess(guess, pool)).filter(Boolean);
      const seen = new Set();
      suggestions = [...guessed, ...suggestions].filter(coin => !seen.has(coin.id) && seen.add(coin.id)).slice(0, 3);
    }
    catch (err) {
      logAiFailure('coin-guess', err);
    }
  }
  cacheSet(suggestionCache, key, { suggestions, at: Date.now() }, 500);
  return suggestions;
}

/** User input made safe to echo: no markdown, mentions or line breaks. */
function cleanQuery(query) {
  return sanitizeDiscordText(query, 40);
}

/** Records a lookup a user made that found nothing, with what was suggested. */
function noteCoinMiss(interaction, command, query, suggestions) {
  telemetry.recordSystemEvent('coin-not-found', {
    subcommand: command,
    userId: interaction && interaction.user ? interaction.user.id : undefined,
    guildId: interaction ? interaction.guildId : undefined,
    channelId: interaction ? interaction.channelId : undefined,
    params: {
      suggested: suggestions.length ? suggestions.map(coin => coin.symbol.toUpperCase()).join(' ') : 'none'
    }
  });
}

/**
 * The reply for a coin that was not found, with suggestions. Records the miss when it came from
 * a user, so scheduled posts with a dead coin do not count every half hour. When the query names
 * a listed company, the reply also points at /stocks.
 * @param {string} query
 * @param {{interaction?: object|null, command: string}} options
 * @returns {Promise<{text: string, stock: {symbol: string, name: string}|null}>}
 */
async function coinNotFoundReply(query, { interaction = null, command }) {
  const personalQuery = ['alert','portfolio','watchlist','tbpa'].includes(command);
  let [suggestions, stock] = await Promise.all([
    suggestCoinsFor(query, !personalQuery).catch(() => []),
    personalQuery ? null : stockHints.lookup(query)
  ]);
  if (interaction && !personalQuery) noteCoinMiss(interaction, command, query, suggestions);
  // A bare ticker that CoinGecko also knows as a coin's ticker was meant as the coin.
  const wanted = String(query).toUpperCase();
  if (stock && stock.byTicker && suggestions.some(coin => String(coin.symbol).toUpperCase() === wanted)) stock = null;
  const hint = coinSuggest.formatSuggestions(suggestions);
  let text = `Couldn't find **${cleanQuery(query)}** on CoinGecko. ` + (hint || (stock ? '' : 'Try the ticker symbol or the full name.'));
  if (stock) text = text.trimEnd() + '\n' + stockHint.formatStockHint(stock);
  return { text, stock };
}

/** The not-found reply as text only, for replies that carry no buttons. */
async function coinNotFoundMessage(query, options) {
  return (await coinNotFoundReply(query, options)).text;
}

/** Quick-tap /stocks buttons for the stocks a set of not-found replies named (none when there are none). */
function stockButtonRows(stocks) {
  const symbols = [...new Set(stocks.filter(Boolean).map(stock => stock.symbol))].slice(0, 5);
  if (symbols.length === 0) return [];
  return [new ActionRowBuilder().addComponents(symbols.map(symbol => new ButtonBuilder()
    .setCustomId(stockHint.stockButtonId(symbol))
    .setLabel(`${symbol} stock price`)
    .setEmoji('📈')
    .setStyle(ButtonStyle.Primary)))];
}

/**
 * Not-found replies for several queries as one message, with a /stocks button for each that
 * named a listed company.
 * @returns {Promise<{content: string, components: object[]}>}
 */
async function coinsNotFoundPayload(queries, { interaction = null, command, footer = '' }) {
  const replies = await Promise.all(queries.slice(0, 3).map(query => coinNotFoundReply(query, { interaction, command })));
  return {
    content: replies.map(reply => reply.text).join('\n') + footer,
    components: stockButtonRows(replies.map(reply => reply.stock))
  };
}

/** Answers a price request where nothing matched, deferring first because suggestions can take a moment. */
async function replyCoinsNotFound(interaction, channel, queries, command) {
  if (interaction && !interaction.deferred && !interaction.replied) await deferReply(interaction);
  const payload = await coinsNotFoundPayload(queries, { interaction, command });
  if (interaction) await interaction.editReply(payload);
  else if (channel) await channel.send(payload);
}

/** A quick-tap /stocks button under a not-found reply: posts that stock's price, as /stocks would. */
async function handleStockButton(interaction) {
  const symbol = stockHint.parseStockButtonId(interaction.customId);
  if (!symbol) return;
  await deferReply(interaction);
  await getStocks(symbol, makeResponder(interaction));
}

/* --------------------------------------------

    Price alert context.

    One AI-written sentence on what the coin and the market were doing when an alert fired, with
    a news search behind it. Every alert on the same coin shares it for half an hour, and it gives
    up after 30 seconds, so a slow answer never holds an alert back. Skipped when AI is not
    configured or the daily budget is spent. Spends only the bot-wide budget.

  -------------------------------------------- */

const ALERT_CONTEXT_CACHE_MS = 30 * 60 * 1000;
const ALERT_CONTEXT_TIMEOUT_MS = 30 * 1000;
const alertContexts = new Map();

/**
 * @param {object} alert a pricealerts row
 * @param {number} price the price that triggered it
 * @returns {Promise<{text: string, sources: Array<object>}|null>}
 */
async function alertContextFor(alert, price) {
  const client = getAnthropicClient();
  if (!client) return null;
  const key = alert.coin_id + ':' + price;
  const cached = alertContexts.get(key);
  if (cached && Date.now() - cached.at < ALERT_CONTEXT_CACHE_MS) return cached;

  const startedAt = Date.now();
  const coin = findCachedCoinById(alert.coin_id);
  const work = aiBudget.shared('alert:' + key, async () => {
    const result = await runAI(null, async () => ai.writeAlertContext(client, {
      name: alert.coin_name,
      symbol: alert.symbol,
      price,
      facts: coin ? coinFactsText(coinFacts(coin)) : `Price (USD): ${price}`,
      marketFacts: await marketContextText()
    }));
    recordAiCall('alert-context', result.usage, { userId: alert.user_id, durationMs: Date.now() - startedAt });
    const entry = { text: result.text, sources: result.sources, at: Date.now() };
    cacheSet(alertContexts, key, entry);
    return entry;
  });
  const timeout = new Promise(resolve => setTimeout(() => resolve(null), ALERT_CONTEXT_TIMEOUT_MS).unref());
  return Promise.race([work.catch(err => { logAiFailure('alert-context', err); return null; }), timeout]);
}

/* --------------------------------------------

    Owner reports: the AI section of the weekly digest, and the daily error summary.

    The report figures and the error log are redacted before they are sent: every string in
    keys.api long enough to be a credential is removed, along with anything shaped like a key or
    token. Both spend only the bot-wide budget.

  -------------------------------------------- */

const ERROR_LOG_TAIL_BYTES = 1024 * 1024;

/** Actual credential values from keys.api and the environment, for log redaction. */
function secretValues() {
  const values = [];
  const SECRET_KEY_NAMES = new Set([
    'token', 'devToken', 'tsukibot', 'dbots', 'anthropic', 'etherscan', 'infura',
    'finnhub', 'cryptocompare', 'coinalyze', 'openexchangerates.org',
    'coingecko', 'coingeckoPro', 'coingeckoDemo', 'coinmarketcapfailover'
  ]);
  const add = (value) => {
    if (typeof value === 'string' && value.length >= 8) values.push(value);
  };
  if (keys && typeof keys === 'object') {
    for (const [key, value] of Object.entries(keys)) {
      if (SECRET_KEY_NAMES.has(key) || /^coinmarketcap\d+$/i.test(key) || /(token|secret|password|apikey|api_key)$/i.test(key)) {
        add(value);
      }
    }
  }
  for (const envName of [
    'ANTHROPIC_API_KEY', 'TSUKIBOT_TOKEN', 'TSUKIBOT_DEV_TOKEN', 'TSUKIBOT_DB_PASSWORD',
    'COINGECKO_API_KEY', 'COINGECKO_PRO_API_KEY', 'ETHERSCAN_API_KEY', 'INFURA_API_KEY',
    'FINNHUB_API_KEY', 'CRYPTOCOMPARE_API_KEY', 'COINALYZE_API_KEY', 'OPENEXCHANGERATES_APP_ID'
  ]) {
    add(process.env[envName]);
  }
  return values;
}

/** The AI summary a digest or error summary leads with, or null when AI is off or fails. */
async function summarizeOwnerReport(kind, facts) {
  const client = getAnthropicClient();
  if (!client) return null;
  const startedAt = Date.now();
  const result = await runAI(null, () => ai.summarizeReport(client, kind, redactSecrets(facts, secretValues())));
  recordAiCall(kind === 'errors' ? 'error-summary' : 'digest-summary', result.usage, { durationMs: Date.now() - startedAt });
  return result.text;
}

/**
 * The bot's own error log since sinceMs, collapsed and redacted. PM2 passes the log's path in
 * pm_err_log_path; run any other way there is no log to read, and this returns null.
 * @param {number} sinceMs
 */
async function readRecentErrorLog(sinceMs) {
  const logPath = process.env.pm_err_log_path;
  if (!logPath) return null;
  const handle = await fs.promises.open(logPath, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, ERROR_LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    // A tail that starts mid-file starts mid-line, so its first line is dropped.
    const text = buffer.toString('utf8').split('\n').slice(size > length ? 1 : 0).join('\n');
    return summarizeLogTail(text, { sinceMs, secrets: secretValues() });
  }
  finally {
    await handle.close();
  }
}


/* --------------------------------------------

    Recurring scheduled posts.

    A stored job is just {command, args, channel, interval} replayed through the same functions the
    slash commands use. The small channel adapter below also lets the person creating a job
    preview it without actually posting in the destination channel.

    Due jobs are found by polling once a minute rather than by registering a node-schedule entry
    per job. That keeps the schedule in the database as the single source of truth, so nothing has
    to be rehydrated on restart and a job can never be silently lost.

  -------------------------------------------- */

const SCHEDULABLE_COMMANDS = {
  hmap: 'Market heatmap',
  fg: 'Fear & Greed index',
  movers: 'Biggest 24h movers',
  trending: 'Trending coins',
  pop: 'Top 10 coins',
  cg: 'Prices for specific coins',
  brief: 'AI market brief'
};

// Scheduled briefs reuse one that is up to an hour old, so anything more frequent would repeat it.
const BRIEF_MIN_SCHEDULE_MINUTES = 60;

const SCHEDULE_INTERVALS = {
  '30m': 30,
  '1h': 60,
  '4h': 240,
  '12h': 720,
  daily: 1440
};

const MAX_SCHEDULES_PER_GUILD = 10;

// View Channel is listed explicitly because discord.js's permissionsFor() still reports Send Messages
// in a channel the bot cannot see, and Discord then rejects every post with 50001 Missing Access.
const SCHEDULE_POST_PERMISSIONS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];

async function ensureSchedulesTable() {
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS tsukibot.scheduled_posts (
      job_id           BIGSERIAL PRIMARY KEY,
      guild_id         VARCHAR(45)  NOT NULL,
      channel_id       VARCHAR(45)  NOT NULL,
      command          VARCHAR(32)  NOT NULL,
      args             VARCHAR(200),
      interval_minutes INTEGER      NOT NULL,
      created_by       VARCHAR(45)  NOT NULL,
      last_run         TIMESTAMPTZ
    );
  `);
  await dbPool.query('CREATE INDEX IF NOT EXISTS scheduled_posts_guild_idx ON tsukibot.scheduled_posts (guild_id);');
  console.log(pc.green('Scheduled posts table ready.'));
}

async function createSchedule(interaction, command, channel, intervalKey, args) {
  const zone = interaction.options.getString('timezone') || 'UTC';
  const time = interaction.options.getString('at');
  if (time && (intervalKey !== 'daily' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) return interaction.editReply('Use daily with a local time in HH:MM format.');
  if (!time && interaction.options.getString('timezone')) return interaction.editReply('Include a local time with timezone.');
  if (time && !(await dbPool.query('SELECT name FROM pg_timezone_names WHERE name=$1',[zone])).rows.length) return interaction.editReply('Use a timezone such as America/Chicago.');
  if (args && args.length > 200) return interaction.editReply('Use at most 200 characters.');
  if (!SCHEDULABLE_COMMANDS[command]) {
    await interaction.editReply('That command cannot be scheduled.');
    return;
  }
  const intervalMinutes = SCHEDULE_INTERVALS[intervalKey];
  if (!intervalMinutes) {
    await interaction.editReply('That interval is not supported.');
    return;
  }
  if (command === 'cg' && !args) {
    await interaction.editReply('Scheduling `cg` needs a list of coins. Add them with the `coins` option, e.g. `coins: btc eth`.');
    return;
  }
  if (command === 'brief') {
    if (!getAnthropicClient()) {
      await interaction.editReply('AI briefs are not configured on this bot. The bot administrator needs to add an Anthropic API key.');
      return;
    }
    if (intervalMinutes < BRIEF_MIN_SCHEDULE_MINUTES) {
      await interaction.editReply('AI market briefs can be scheduled at most hourly. Pick `Hourly` or longer.');
      return;
    }
  }

  if (channel.guildId !== interaction.guildId || !channel.isTextBased()) {
    await interaction.editReply('Please choose a text channel.');
    return;
  }

  // Check up front that the bot can actually post there, rather than failing silently every cycle.
  const botPermissions = channel.permissionsFor(interaction.guild.members.me);
  if (!botPermissions || !botPermissions.has(SCHEDULE_POST_PERMISSIONS) ||
      (command === 'hmap' && !botPermissions.has(PermissionFlagsBits.AttachFiles))) {
    await interaction.editReply('I need View Channel, Send Messages, Embed Links and, for heatmaps, Attach Files.');
    return;
  }

  if (command === 'cg') {
    const chosen = [];
    for (const input of priceInputs(args)) {
      const matches = assets().matches(input);
      if (!matches.length) return interaction.editReply('Unknown asset: ' + cleanQuery(input));
      if (matches.length > 1) return interaction.editReply(ambiguity(matches));
      chosen.push('id:' + matches[0].id);
    }
    args = chosen.join(' ');
    if (!args || args.length > 200) return interaction.editReply('Choose a smaller, nonempty list of assets.');
  } else args = null;
  const inserted = await jobs.transaction(dbPool,'schedules:' + interaction.guildId, async db => {
    const count = await db.query('SELECT count(*) FROM tsukibot.scheduled_posts WHERE guild_id=$1',[interaction.guildId]);
    if (Number(count.rows[0].count) >= MAX_SCHEDULES_PER_GUILD) return null;
    return db.query(`INSERT INTO tsukibot.scheduled_posts
      (guild_id,channel_id,command,args,interval_minutes,created_by,zone,local_time,next_due)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $8::time IS NULL THEN date_trunc('minute', NOW())
        ELSE (((NOW() AT TIME ZONE $7)::date +
          CASE WHEN (NOW() AT TIME ZONE $7)::time >= $8 THEN 1 ELSE 0 END + $8::time) AT TIME ZONE $7) END)
      RETURNING job_id,next_due`,[interaction.guildId,channel.id,command,args,intervalMinutes,interaction.user.id,zone,time]);
  });
  if (!inserted) return interaction.editReply('This server has reached the schedule limit.');
  const job = inserted.rows[0];
  return interaction.editReply(`Scheduled #${job.job_id} · ${SCHEDULABLE_COMMANDS[command]} in ${channel} · ${intervalKey} · first post ${relativeTime(new Date(job.next_due).getTime())}. Use /schedule preview to check the content.`);
}

async function listSchedules(interaction) {
  const result = await dbPool.query(
    'SELECT * FROM tsukibot.scheduled_posts WHERE guild_id = $1 ORDER BY job_id;',
    [interaction.guildId]
  );

  if (result.rows.length === 0) {
    await interaction.editReply('This server has no scheduled posts. Create one with `/schedule create`.');
    return;
  }

  const intervalName = (minutes) =>
    Object.keys(SCHEDULE_INTERVALS).find(key => SCHEDULE_INTERVALS[key] === minutes) || `${minutes}m`;

  let description = '';
  for (const row of result.rows) {
    const lastRun = row.last_run ? `<t:${Math.floor(new Date(row.last_run).getTime() / 1000)}:R>` : 'never';
    description += `\`#${row.job_id}\` **${SCHEDULABLE_COMMANDS[row.command] || row.command}**` +
      `${row.args ? ` (\`${row.args}\`)` : ''} in <#${row.channel_id}>\n` +
      ` every ${intervalName(row.interval_minutes)} · last posted ${lastRun} · ${row.paused ? 'paused' : 'next ' + relativeTime(new Date(row.next_due).getTime())}\n`;
  }

  const embed = new EmbedBuilder()
    .setTitle('Scheduled posts')
    .setDescription(description)
    .setColor('#9d8dff')
    .setFooter({ text: 'Remove one with /schedule delete id:<number>' });

  await interaction.editReply({ embeds: [embed] });
}

async function deleteSchedule(interaction, jobId) {
  // Scoped to this guild so an admin can never delete another server's schedule by guessing an id.
  const result = await dbPool.query(`WITH removed AS (
    DELETE FROM tsukibot.scheduled_posts WHERE job_id=$1 AND guild_id=$2 RETURNING command,job_id
  ), clean AS (DELETE FROM tsukibot.deliveries WHERE job_id IN (SELECT job_id FROM removed))
  SELECT command FROM removed`, [jobId, interaction.guildId]);

  if (result.rows.length === 0) {
    await interaction.editReply(`No scheduled post \`#${jobId}\` found in this server. Use \`/schedule list\` to see them.`);
    return;
  }
  await interaction.editReply(`Removed scheduled post \`#${jobId}\` (${SCHEDULABLE_COMMANDS[result.rows[0].command] || result.rows[0].command}).`);
}

// Replays one stored job into its channel using the same functions the slash commands call.
async function manageSchedule(interaction, sub, id) {
  const params = [id,interaction.guildId];
  const { rows } = await dbPool.query('SELECT * FROM tsukibot.scheduled_posts WHERE job_id=$1 AND guild_id=$2',params);
  if (!rows.length) return interaction.editReply('Schedule not found.');
  if (sub === 'preview') return runScheduledPost(rows[0],makeResponder(interaction));
  await jobs.transaction(dbPool,'schedule:' + id,async db => {
    await db.query('UPDATE tsukibot.scheduled_posts SET paused=$3 WHERE job_id=$1 AND guild_id=$2',[...params,sub === 'pause']);
    if (sub === 'resume') await db.query(`UPDATE tsukibot.deliveries SET state='pending',retry_at=NOW(),attempts=0
      WHERE job_id=$1 AND state='failed'`,[id]);
  });
  return interaction.editReply(sub === 'pause' ? 'Paused. Any in-flight post may still finish.' : 'Resumed.');
}

async function runScheduledPost(post, preview, deliveryId) {
  const target = preview || await client.channels.fetch(post.channel_id);
  // Permissions can change long after /schedule create. Check the destination again
  // before fetching prices, rendering a chart or paying for an AI brief.
  if (!preview) {
    if (!target?.isTextBased() || target.guildId !== post.guild_id) throw Object.assign(new Error('Channel unavailable'),{ code: 10003 });
    const botPermissions = target.permissionsFor(target.guild.members.me);
    if (!botPermissions || !botPermissions.has(SCHEDULE_POST_PERMISSIONS) ||
        (post.command === 'hmap' && !botPermissions.has(PermissionFlagsBits.AttachFiles))) {
      throw Object.assign(new Error('Missing channel permissions'), { code: 50013 });
    }
  }
  let part = 0;
  // Give each page its own nonce. Retrying the same delivery uses the same sequence
  // so Discord can recognize recently sent pages even if our connection dropped mid-post.
  const channel = {
    guild: target.guild,
    send(payload) {
      if (preview) return target.send(payload);
      const message = typeof payload === 'string' ? { content:payload } : payload;
      return target.send({ ...message, nonce: 'p' + deliveryId + '-' + (++part), enforceNonce:true });
    },
    fail: msg => { throw new Error(msg); }
  };
  switch (post.command) {
    case 'hmap':
      await channel.send(heatmapFile());
      break;
    case 'fg':
      await getFearGreedIndex(channel, client.user, null);
      break;
    case 'movers':
      await getBiggestMovers(channel, client.user);
      break;
    case 'trending':
      await getTrendingCoins(channel, null);
      break;
    case 'pop':
      await getPriceCG(getTop10Symbols(), channel, 'p');
      break;
    case 'cg':
      await getPriceCG((post.args || '').split(' ').filter(v => v !== ''), channel, '-');
      break;
    case 'brief': {
      if (!getAnthropicClient()) throw new Error('AI briefs are not configured (no Anthropic key)');
      if (cacheUpdateRunning) throw new Error('market cache still loading');
      const brief = await getBrief(BRIEF_SCHEDULED_MAX_AGE_MS);
      await channel.send({ embeds: [buildBriefEmbed(brief)] });
      break;
    }
    default:
      throw new Error(`unknown scheduled command "${post.command}"`);
  }
}

// Queue the due occurrences before delivering. src/jobs.js only advances next_due
// after the post is sent, which keeps a failed attempt from skipping a whole interval.
async function runDueScheduledPosts() {
  await jobs.enqueuePosts(dbPool);
  await jobs.deliver(dbPool,'post', (task,post) => runScheduledPost(post,null,task.delivery_id), telemetry.recordSystemEvent,
    async post => (await client.users.fetch(post.created_by)).send(`Schedule #${post.job_id} paused after a delivery failure. Check permissions and use /schedule resume.`));
}

async function handleWatchlist(interaction, action, inputs) {
  if (inputs.length > 100 || inputs.some(x => x.length > 100)) return interaction.editReply('Use up to 100 tickers or IDs.');
  const result = await personal.watchlist(dbPool,interaction.user.id,action,inputs,assets().matches);
  if (action !== 'show') return sendRows(makeResponder(interaction),'**Watchlist**',result.length ? result : ['Provide at least one asset.']);
  if (!result.length) return interaction.editReply('Your watchlist is empty. Use /tbpa-add.');
  const coins = result.map(r => r.coin_id.startsWith('legacy:') ? r.symbol : 'id:' + r.coin_id);
  return getPriceCG(coins,null,'-',interaction);
}



// -------------------------------------------
// -------------------------------------------
//
//              DISCORD FUNCTIONS
//
// -------------------------------------------
// -------------------------------------------

// Create a client and set client parameters
const client = new Client({ intents: [GatewayIntentBits.Guilds], shards: 'auto', allowedMentions: { parse: [] } });
const clientShardHelper = new ShardClientUtil(client);

// Let Discord come online even when PostgreSQL is still starting. The dispatcher gates
// only the commands that need storage. In Docker the migration login has already run
// the schema scripts, so the bot can use a restricted role here.
async function prepareStorage() {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (process.env.TSUKIBOT_SKIP_DDL !== 'true') {
        await dbPool.query('CREATE SCHEMA IF NOT EXISTS tsukibot');
        await dbPool.query('CREATE TABLE IF NOT EXISTS tsukibot.profiles (coins char(1000), id char(45) UNIQUE)');
        await ensureAlertsTable();
        await ensureHoldingsTable();
        await ensureSchedulesTable();
        await telemetry.ensureTelemetryTable();
        await telemetryReports.ensureFeatureSnapshotsTable();
        await dbPool.query(fs.readFileSync(path.join(__dirname,'src','schema.sql'),'utf8'));
      }
      await dbPool.query('SELECT 1 FROM tsukibot.deliveries LIMIT 1');
      await personal.importTags(dbPool,tagsJSON.tags);
      dbReady = true;
      return;
    } catch (err) {
      console.error('Storage initialization failed', err.code || err.name);
      if (attempt < 3) await sleep(1000 * 2 ** attempt);
    }
  }
  setTimeout(prepareStorage,60000).unref();
}

// Wait for the client to be ready, then load up.
client.once('clientReady', async () => {

  if (keys.dbl == 'yes') {
    // Create Top.gg posting process using the bot client
    // Bot stats will be reported automatically every 30 minutes with this
    poster = AutoPoster(keys.dbots, client);
    poster.on('error', (err) => {
      // Catch issues with Top.gg updater
      console.log(pc.yellow('Top.gg poster failed to update due to the following error:  ' + pc.cyan(err)));
    });
  }

  console.log(pc.yellow('------------------------------------------------------ ' + pc.greenBright('Bot Start') + ' ------------------------------------------------------'));
  console.log(pc.green('                                                    Active Shards: ' + pc.blue(clientShardHelper.count)));

  // Show dev mode active status
  if (devMode) console.log(pc.yellow('Dev mode active!'));

  // Display help command on bot's status
  client.user.setActivity('/help', { type: ActivityType.Watching });

  // First run of scheduled executions.
  // Each of these is fire-and-forget, so each needs its own catch: an unhandled rejection here used
  // to be logged by the global handler and then silently skipped, with no retry until the next tick.
  const logStartupFailure = (name) => (err) => {
    console.log(pc.red(`Startup task ${name} failed: ` + pc.cyan(err && err.message ? err.message : err)));
  };

  if (!devMode) {
    updateExchangeRates().catch(logStartupFailure('updateExchangeRates'));
    updateCmcKey();
    getCMCData().catch(logStartupFailure('getCMCData'));
  }
  // Raise the startup gate before kicking off the first pass, not after. getCGData suspends at its
  // first await, so setting this afterwards left a window where commands saw the gate down.
  cacheUpdateRunning = true;
  // Daily snapshots of what users have set up (alerts, portfolios, schedules, watchlists), which is
  // what gives /usage features a trend. One is taken now so a fresh install has a first point, then
  // one a day just after midnight. Restarts add extra rows; the readers keep the latest per day.
  void prepareStorage().then(async () => {
    if (dbReady && !devMode) await telemetryReports.recordFeatureSnapshot().catch(logStartupFailure('feature snapshot'));
    setInterval(async () => {
      if (!dbReady) return;
      try { await dbPool.query('SELECT 1'); }
      catch {
        dbReady = false;
        await prepareStorage();
      }
    },30000).unref();
  }).catch(logStartupFailure('feature snapshot'));
  if (!devMode) {
    schedule.scheduleJob('5 0 * * *', async () => {
      if (!dbReady) return;
      try {
        await telemetryReports.recordFeatureSnapshot();
        const days = Number(keys.usage?.retentionDays);
        if (Number.isInteger(days) && days > 0) await telemetryReports.pruneOlderThan(days);
        await dbPool.query("DELETE FROM tsukibot.ai_usage WHERE created_at < NOW()-INTERVAL '2 days'");
        await dbPool.query("DELETE FROM tsukibot.deliveries WHERE state='sent' AND delivered_at < NOW()-INTERVAL '30 days'");
      } catch (err) {
        logStartupFailure('daily maintenance')(err);
      }
    });
  }
  // Resolve who owns the application so /usage has an admin list even when keys.api defines none.
  // For a team-owned app only the team owner is automatically a data admin.
  client.application.fetch()
    .then(app => {
      const owners = new Set();
      const owner = app.owner?.ownerId || app.owner?.id;
      if (owner) owners.add(String(owner));
      applicationOwnerIds = owners;
      console.log(pc.green('Telemetry admins resolved: ') +
        pc.cyan(`${owners.size} owner(s), ${configuredAdmins.size} configured`));
    })
    .catch(logStartupFailure('resolve application owner'));

  // Only permit non-loopback binds behind a configured HTTPS proxy.
  const dash = usageConfig.dashboard;
  const local = ['127.0.0.1','::1','localhost'].includes(dash.host);
  const trustedProxy = process.env.TSUKIBOT_DASHBOARD_PROXY === 'true' && /^https:\/\//.test(dash.publicUrl);
  // The one exception: the operator opted in to plain HTTP on a specific private IPv4 address.
  // A wildcard bind (0.0.0.0) never qualifies, so the dashboard cannot land on a public interface.
  const privateLan = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(dash.host);
  const lanOptIn = dash.allowLan && privateLan && !dash.publicUrl;
  if (dash.enabled) {
    if (lanOptIn) {
      console.warn(pc.yellow(`Usage dashboard is serving plain HTTP on the LAN at ${dash.host} (allowLan). Anyone on that network can reach the sign-in page and observe its traffic.`));
    }
    if (lanOptIn || ((local || trustedProxy) && (!dash.publicUrl || /^https:\/\//.test(dash.publicUrl)))) {
      usageDashboard.start({ host: usageConfig.dashboard.host, port: usageConfig.dashboard.port })
        .then(() => console.log(pc.green('Usage dashboard listening at ') + pc.cyan(usageDashboardUrl()) +
          pc.green(' (run /usage dashboard for a sign-in link)')))
        .catch(logStartupFailure('usage dashboard'));
    } else {
      console.warn(pc.yellow('Usage dashboard was not started: non-loopback host or custom publicUrl requires an https:// publicUrl and TSUKIBOT_DASHBOARD_PROXY=true, or "allowLan": true with a specific private LAN address as host.'));
    }
  }
  if (!telemetryCharts.isAvailable()) {
    console.log(pc.yellow('Chart images are unavailable, /usage falls back to text charts: ' + pc.cyan(telemetryCharts.unavailableReason())));
  }

  // The bot reporting to the owner unprompted: a weekly digest and a watchdog. Neither runs in dev
  // mode. Development jobs have a separate opt-in below.
  usageInsights = createInsights({
    reports: telemetryReports,
    telemetry,
    send: sendUsageReport,
    getBudget: getMonthlyCreditBudget,
    summarize: getAnthropicClient() ? summarizeOwnerReport : undefined,
    readErrorLog: readRecentErrorLog,
    config: { digest: usageConfig.digest, watchdog: usageConfig.watchdog, errorSummary: usageConfig.errorSummary },
    log: (msg) => console.log(pc.green(msg)),
    logError: (msg) => console.log(pc.red(msg))
  });
  if (!devMode) {
    const insightTask = (name, task) => () => task().catch(err => {
      console.log(pc.red(`Scheduled task ${name} failed: ` + pc.cyan(err && err.message ? err.message : err)));
    });
    if (usageConfig.digest.enabled) {
      schedule.scheduleJob(usageInsights.digestRule(), insightTask('usageDigest', () => usageInsights.sendWeeklyDigest()));
    }
    if (usageConfig.watchdog.enabled) {
      schedule.scheduleJob(usageInsights.watchdogRule(), insightTask('usageWatchdog', () => usageInsights.runWatchdog()));
    }
    if (usageConfig.errorSummary.enabled) {
      schedule.scheduleJob(usageInsights.errorSummaryRule(), insightTask('errorSummary', () => usageInsights.sendErrorSummary()));
    }
    // Chart self-test: shortly after startup (a restart is when the environment changes under the
    // bot, e.g. a Node upgrade) and then every few hours, so a broken chart pipeline is found
    // without waiting for a user to hit it.
    if (!chartSelfTestScheduled) {
      chartSelfTestScheduled = true;
      setTimeout(runChartSelfTest, CHART_SELF_TEST_FIRST_MS);
      setInterval(runChartSelfTest, CHART_SELF_TEST_EVERY_MS);
    }
  }

  // Load CG cache from file first for instant availability
  const cacheLoaded = !devMode && loadCGCacheFromFile();
  cacheUpdateRunning = !cacheLoaded;
  if (cacheLoaded) {
    console.log(pc.cyan('Starting background CoinGecko cache update...'));
  }

  // Then run the update in the background to get fresh data
  getCGData(cacheLoaded ? 'background' : 'firstrun').catch(logStartupFailure('getCGData'));

  // Staggered: getCGData already hits /coins/list, and firing both at once against the keyless
  // per-IP budget is a reliable way to start life rate limited.
  if (devMode) {
    if (process.env.TSUKIBOT_DEV_JOBS === 'true') {
      schedule.scheduleJob('* * * * *', async () => {
        if (!dbReady || !client.isReady()) return;
        await checkPriceAlerts().catch(logStartupFailure('test alerts'));
        await runDueScheduledPosts().catch(logStartupFailure('test posts'));
      });
    }
    return;
  }
  setTimeout(() => {
    updateCoins().catch(logStartupFailure('updateCoins'));
  }, 60000).unref();

  getCoin360Heatmap().catch(logStartupFailure('getCoin360Heatmap'));
});

async function postHelp(interaction) {
  const topic = interaction.options.getString('topic')?.toLowerCase().replace(/^\//,'');
  const all = require('./deploy-commands').commands;
  const found = all.find(c => c.name === topic && (topic !== 'usage' || isBotAdmin(interaction.user.id)));
  const examples = { alert: 'add coin:id:bitcoin price:120000', portfolio: 'set coin:id:ethereum amount:2 cost:2000',
    cg:'coins:btc eth',c:'query:ethusd 4h',convert:'amount:1 from:btc to:usd',watchlist:'',tag:'create name:docs link:https://discord.com' };
  const aiAvailable = Boolean(getAnthropicClient() && dbReady);
  const hmapPath = 'chartscreens/generated-charts/hmap.png';
  let hmapFresh;
  try {
    hmapFresh = fs.existsSync(hmapPath) && Date.now() - fs.statSync(hmapPath).mtimeMs <= maxQuoteAge;
  } catch { hmapFresh = false; }
  const guildOnly = new Set(['schedule', 'tag']);
  const provider = {
    stocks: keys.finnhub, gas: keys.etherscan, eth: keys.etherscan && hasKeccak, ls: keys.coinalyze,
    c: cluster, hmap: hmapFresh, cmc: Boolean(cmcArrayDict.BTC),
    brief: aiAvailable, why: aiAvailable, ask: aiAvailable, translate: aiAvailable,
    portfolio: dbReady, alert: dbReady, watchlist: dbReady, tbpa: dbReady, 'tbpa-add': dbReady,
    'tbpa-remove': dbReady, schedule: dbReady, tag: dbReady
  };
  const unavailable = name => Object.hasOwn(provider, name) && !provider[name];
  const commandStatus = name => {
    if (!interaction.guildId && guildOnly.has(name)) return ' (server only)';
    if (unavailable(name)) return ' (offline)';
    return '';
  };
  const guidance = [
    'Alerts, portfolios, watchlists, schedule controls, /privacy and /usage are private. Use /c private:true for private charts.',
    devMode ? 'Development uses simulated BTC and ETH prices.' : 'CoinGecko prices normally refresh every 30 minutes.',
    'AI commands send text or charts to Anthropic.',
    aiSettings.coinSuggestions ? 'Public coin suggestions can also use Anthropic.' : '',
    topic === 'alert' ? (fastAlertsEnabled ? 'Fast checks share a daily limit.' : 'Fast checks are disabled.') : '',
    keys.support || ''
  ].filter(Boolean).join(' ');
  const lines = (found ? [
    '**/' + topic + '** · ' + found.description + (!interaction.guildId && guildOnly.has(topic) ? ' (server only)' : unavailable(topic) ? ' (currently unavailable)' : ''),
    ...(found.options || []).map(o => o.name + ' — ' + o.description),
    examples[topic] ? 'Example · /' + topic + ' ' + examples[topic] : '',
    guidance
  ] : ['Choose a topic with /help topic or try /cg coins:btc eth.',
    all.filter(c => c.name !== 'usage' || isBotAdmin(interaction.user.id)).map(c =>
      '/' + c.name + commandStatus(c.name)).join(' · '), guidance]).filter(Boolean);
  return sendRows(makeResponder(interaction),'**' + (keys.brand || 'TsukiBot') + ' help**',lines);
}

// Runs the new-server join procedure when the bot is added to a guild
client.on('guildCreate', guild => {
  joinProcedure(guild);
});

// Log when a server removes the bot
client.on('guildDelete', guild => {
  if (guild && guild.name) {
    console.log(pc.redBright('A SERVER HAS LEFT THE FAMILY :(  Goodbye: ' + pc.cyan(guild.name)));
  }
});


// -------------------------------------------
//        SLASH COMMAND (INTERACTION) HANDLER
// -------------------------------------------

/*
  Adapter that lets the older command functions (which were written to call
  channel.send(...)) work seamlessly with slash command interactions.
  The first message is sent via reply/editReply, and any additional messages
  are sent via followUp, so multi-message commands work correctly.
*/
const { dispatch, makeResponder, resultOf, deferReply, describeReplyFailure } = require('./src/dispatcher');

/*
  Ticker autocomplete.

  Suggestions come straight out of the in-memory CoinGecko cache, which is already sorted by market
  cap rank, so the most relevant coins surface first with no extra API calls. Exact ticker matches
  are promoted above name matches, which is what disambiguates the many duplicated symbols.
*/
function getCoinSuggestions(rawInput) {
  const input = (rawInput || '').trim().toLowerCase();
  const exactTickerMatches = [];
  const tickerPrefixMatches = [];
  const nameMatches = [];

  for (const coin of cgArrayDictParsed) {
    if (!coin || !coin.symbol) continue;
    const symbol = coin.symbol.toLowerCase();
    const name = (coin.name || '').toLowerCase();

    if (input === '') {
      tickerPrefixMatches.push(coin);
    }
    else if (symbol === input) {
      exactTickerMatches.push(coin);
    }
    else if (symbol.startsWith(input)) {
      tickerPrefixMatches.push(coin);
    }
    else if (name.includes(input)) {
      nameMatches.push(coin);
    }

    // The cache is rank-sorted, so once we have comfortably more than a full page of results
    // from the highest-ranked coins there is nothing better further down the list.
    if (exactTickerMatches.length + tickerPrefixMatches.length >= 25) break;
  }

  let results = [...exactTickerMatches, ...tickerPrefixMatches, ...nameMatches];

  /* The market cache only pre-loads the top CG_MAX_PAGES pages, so on its own it would suggest
     nothing outside the top few hundred coins. cgCoinList carries {id, symbol, name} for every
     listed coin and costs no credits to search, so the tail of the suggestions comes from there.
     Whatever the user picks is resolved later by resolveCoin, which pays for one live lookup only
     if the coin really is outside the cache. */
  if (results.length < 25 && input !== '') {
    const seen = new Set(results.map(coin => coin.id));
    for (const coin of cgCoinList) {
      if (!coin || !coin.symbol) continue;
      const symbol = coin.symbol.toLowerCase();
      if (seen.has(coin.id)) continue;
      if (symbol.startsWith(input) || (coin.name || '').toLowerCase().includes(input)) {
        seen.add(coin.id);
        results.push(coin);
        if (results.length >= 25) break;
      }
    }
  }

  return results.filter(coin => coin.id && coin.id.length <= 97)
    .slice(0, 25)
    .map(coin => ({
      name: `${coin.symbol.toUpperCase()} — ${coin.name} · ${coin.id}`.slice(0,100),
      value: 'id:' + coin.id
    }));
}

async function handleAutocomplete(interaction) {
  try {
    const focused = interaction.options.getFocused(true);

    // /usage command completes command names, not coins. Handled first because the coin lookup
    // below would otherwise return tickers for a field that expects a command.
    if (interaction.commandName === 'usage') {
      const input = (focused.value || '').trim().toLowerCase();
      const matches = registeredCommandNames
        .filter(name => name.includes(input))
        .slice(0, 25)
        .map(name => ({ name: '/' + name, value: name }));
      await interaction.respond(matches);
      return;
    }

    if (interaction.commandName === 'help') {
      return await interaction.respond(registeredCommandNames.filter(n => (n !== 'usage' || isBotAdmin(interaction.user.id))
        && n.includes(focused.value.toLowerCase())).slice(0,25).map(name => ({name,value:name})));
    }
    if (interaction.commandName === 'portfolio' && interaction.options.getSubcommand() === 'remove') {
      if (!dbReady) return await interaction.respond([]);
      const { rows } = await dbPool.query('SELECT coin_id,symbol,coin_name FROM tsukibot.holdings WHERE user_id=$1',[interaction.user.id]);
      return await interaction.respond(rows.filter(r => (r.coin_name+' '+r.symbol).toLowerCase().includes(focused.value.toLowerCase()) && r.coin_id.length <= 97)
        .slice(0,25).map(r => ({name:(r.coin_name + ' · ' + r.coin_id).slice(0,100),value:'id:'+r.coin_id})));
    }
    if (interaction.commandName === 'cg' && focused.name === 'coins') {
      const raw = String(focused.value || '');
      const sepMatch = /^(.*[\s,])([^\s,]*)$/.exec(raw);
      if (sepMatch) {
        const prefix = sepMatch[1];
        const tail = sepMatch[2];
        const choices = getCoinSuggestions(tail)
          .filter(s => (prefix + s.value).length <= 100)
          .map(s => ({ name: (prefix + s.name).slice(0, 100), value: prefix + s.value }));
        return await interaction.respond(choices);
      }
    }
    let suggestions = getCoinSuggestions(focused.value);
    if (interaction.commandName === 'funding') suggestions = suggestions.map(s => ({
      name:s.name,value:s.name.split(' — ')[0].toLowerCase()
    }));

    // /convert accepts fiat on either side, so offer matching currencies alongside the coins.
    if (interaction.commandName === 'convert') {
      const input = (focused.value || '').trim().toUpperCase();
      const fiatMatches = Object.keys(forexRates)
        .filter(code => code.startsWith(input))
        .slice(0, 5)
        .map(code => ({ name: `${code} — fiat currency`, value: 'fiat:' + code.toLowerCase() }));
      suggestions = [...fiatMatches, ...suggestions].slice(0, 25);
    }

    await interaction.respond(suggestions);
  }
  catch {
    // Autocomplete responses expire after 3 seconds and cannot be retried. Failing quietly is
    // correct here: the user simply types the ticker themselves.
  }
}

/* --------------------------------------------

    Explain button under a chart.

    Sends the chart image Claude is explaining together with exact statistics computed from the
    same pair's candles on Binance (see src/ai-chart.js), when the pair trades there. The
    explanation is posted publicly as a reply under the chart, and the button is then greyed out.

    Explanations are kept per chart image, so a second click on the same chart costs nothing. A
    timeframe switch replaces the image, which gets a fresh Explain button.

  -------------------------------------------- */

const chartExplanations = new Map();

async function fetchChartImage(attachment) {
  const res = await fetch(attachment.url);
  if (!res.ok) throw new Error(`could not download the chart image (HTTP ${res.status})`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const mediaType = attachment.contentType && attachment.contentType.startsWith('image/')
    ? attachment.contentType.split(';')[0]
    : 'image/png';
  return { data: buffer.toString('base64'), mediaType };
}

/** Candle statistics for the chart's pair, or null when it does not trade on Binance spot. */
async function chartCandleStats(pairToken, interval, wide) {
  if (!interval.timeframe) return null;
  try {
    const symbol = chartAi.findMarketSymbol(await clientBinance.loadMarkets(), pairToken);
    if (!symbol || symbol.replace('/', '').toLowerCase() !== pairToken.toLowerCase()) return null;
    const ohlcv = await clientBinance.fetchOHLCV(symbol, interval.timeframe, undefined, chartAi.CANDLES_TO_FETCH);
    const text = chartAi.summarizeCandles(ohlcv, {
      symbol,
      exchange: 'Binance',
      timeframeLabel: interval.label,
      visible: wide ? chartAi.VISIBLE_CANDLES.wide : chartAi.VISIBLE_CANDLES.normal
    });
    return text ? { symbol, exchange: 'Binance', text } : null;
  }
  catch (err) {
    console.log(pc.yellow('Candles unavailable for a chart explanation: ') + pc.cyan(err.message));
    return null;
  }
}

// The chart message's buttons with Explain greyed out, so the channel doesn't fill with repeats.
function withExplainDisabled(rows) {
  return (rows || []).map(row => new ActionRowBuilder().addComponents(row.components.map(component => {
    const button = ButtonBuilder.from(component);
    if (component.customId && component.customId.startsWith(chartAi.EXPLAIN_PREFIX)) {
      button.setDisabled(true).setLabel('Explained below');
    }
    return button;
  })));
}

async function handleChartExplain(interaction) {
  const decoded = chartAi.decodeExplainId(interaction.customId);
  const attachment = interaction.message && interaction.message.attachments ? interaction.message.attachments.first() : null;
  if (!decoded || !attachment) {
    await interaction.reply({ content: 'This chart can no longer be explained. Make a new one with `/c`.', flags: MessageFlags.Ephemeral });
    return;
  }

  const existing = chartExplanations.get(attachment.id);
  if (existing) {
    await interaction.reply(existing.embed
      ? { content: 'This chart was already explained:', embeds: [existing.embed], flags: MessageFlags.Ephemeral }
      : { content: 'This chart is being explained right now. The explanation will appear under it in a moment.', flags: MessageFlags.Ephemeral });
    return;
  }

  if (!await aiCommandReady(interaction, { needsMarketData: false })) return;

  await deferReply(interaction, interaction.message.flags?.has(MessageFlags.Ephemeral) ? { flags: MessageFlags.Ephemeral } : {});
  chartExplanations.set(attachment.id, { pending: true });
  const startedAt = Date.now();
  try {
    const image = await fetchChartImage(attachment);
    const { pairToken, exchange, studies } = chartAi.parseChartQuery(decoded.baseQuery);
    const interval = chartAi.intervalInfo(decoded.intervalCode);
    const candles = exchange === 'binance' && !pairToken.includes('.') ?
      await chartCandleStats(pairToken, interval, decoded.baseQuery.split(' ').includes('wide')) : null;
    const label = (exchange ? exchange + ':' : '') + pairToken.toUpperCase();

    const result = await runAI(interaction, () => ai.explainChart(getAnthropicClient(), {
      image,
      label,
      interval: interval.label,
      studies,
      candleStats: candles ? candles.text : null
    }));
    recordAiCall('chart-explain', result.usage, aiContext(interaction, startedAt));

    const embed = new EmbedBuilder()
      .setTitle(`Chart explained: ${label} · ${interval.label}`)
      .setDescription(result.text.slice(0, 4000))
      .setColor(AI_EMBED_COLOR)
      .setFooter({ text: 'AI reading of the chart above' + (candles ? ` · figures from ${candles.exchange}` : '') + ' · not financial advice' });
    await interaction.editReply({ embeds: [embed] });
    cacheSet(chartExplanations, attachment.id, { embed });

    // Best effort: the bot may not be able to edit the original message, for example in a DM.
    await interaction.message.edit({ components: withExplainDisabled(interaction.message.components) }).catch(() => { });
  }
  catch (err) {
    chartExplanations.delete(attachment.id);
    interaction.failure = err;
    logAiFailure('chart-explain', err);
    await interaction.editReply(aiFailureMessage(err)).catch(() => { });
  }
}

// Re-render a chart at a different timeframe when one of the buttons under it is clicked.
async function handleChartButton(interaction) {
  // Split on the first two colons only: an exchange-qualified pair (e.g. "binance:btcusdt") contains
  // colons of its own, and a plain destructure would drop everything after the first one.
  const parts = interaction.customId.split(':');
  const timeframe = parts[1];
  const baseQuery = parts.slice(2).join(':');
  if (!timeframe || !baseQuery) return;

  if (!cluster) {
    await interaction.reply({ content: 'Chart rendering is unavailable right now.', flags: MessageFlags.Ephemeral });
    return;
  }

  // deferUpdate (rather than deferReply) means the existing chart message is edited in place,
  // so the timeframe swap happens on the original post instead of spawning a new one.
  await interaction.deferUpdate();

  await renderChart(interaction, baseQuery, timeframe);
}

// Timeframe buttons edit the same chart. Key by the original message so an old render
// that finishes late cannot overwrite the user's newest selection.
const renders = new Map();
function renderBusy() {
  return renders.size >= 12 || (cluster?.jobQueue?.size?.() || 0) >= 12;
}

async function renderChart(interaction, baseQuery, activeInterval) {
  const key = interaction.message?.id || interaction.id;
  const previous = renders.get(key);
  if (!previous && (renderBusy() || [...renders.values()].some(r => r.actor === interaction.user.id))) {
    if (!interaction.message) return interaction.editReply('Chart queue busy. Try again shortly.');
    return interaction.followUp({ content: 'Chart queue busy. Try again shortly.', flags: MessageFlags.Ephemeral });
  }
  // Publish the replacement before waiting for the previous job. A third click can now
  // supersede this one while it is still in the queue.
  const state = { actor: interaction.user.id };
  renders.set(key, state);
  const start = Date.now();
  state.done = (async () => {
    // Collapse rapid clicks while one render for this message is still running.
    if (previous) await previous.done.catch(() => {});
    if (renders.get(key) !== state) return;
    if (Date.now() - start > 90000) throw new Error('Chart expired in queue');
    const query = activeInterval ? swapChartInterval(baseQuery, activeInterval) : baseQuery;
    const isButton = Boolean(interaction.message);
    const data = { originalQuery: baseQuery, activeInterval, isButton, args: ['.tbc', ...query.trim().split(/\s+/)],
      chartID: ++chartTagID, requestedAt: start,
      interaction: {
        editReply: payload => renders.get(key) === state ? interaction.editReply(payload) : Promise.resolve(),
        followUp: payload => renders.get(key) === state && typeof interaction.followUp === 'function'
          ? interaction.followUp(payload) : Promise.resolve()
      } };
    await cluster.execute(data);
  })();
  try { await state.done; }
  finally { if (renders.get(key) === state) renders.delete(key); }
}

// This is triggered for every interaction that the bot receives
/**
 * Dispatches /usage. Kept as one function so the admin gate and the deferral
 * are applied in exactly one place rather than per subcommand.
 * @param {object} interaction
 */
async function handleUsageCommand(interaction) {
  if (!isBotAdmin(interaction.user.id)) {
    await interaction.reply({
      content: 'That command is restricted to the bot owner. Usage reports expose activity across every server the bot is in.',
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  const sub = interaction.options.getSubcommand();
  if (['dashboard','export','prune','revoke','command','funnel','users','error-summary'].includes(sub) &&
      !isDataAdmin(interaction.user.id)) {
    return interaction.reply({ content: 'Raw usage data requires owner or data admin access.', flags: MessageFlags.Ephemeral });
  }
  const state = usageStateFromOptions(interaction.options);
  const { days } = state;

  // Reports are read-only aggregate scans and are always private.
  await deferReply(interaction, { flags: MessageFlags.Ephemeral });

  if (!dbReady && !['health', 'revoke', 'dashboard'].includes(sub)) {
    await interaction.editReply('Storage is not ready yet. Retry shortly.');
    return;
  }

  // Flush first so a report run right after a command reflects it, instead of
  // missing the last few seconds still sitting in the write buffer.
  if (dbReady) await telemetry.flush();

  // Every report goes through one renderer, which is also what the window buttons and the report
  // menu call, so a report looks the same however it was reached.
  if (USAGE_REPORTS[sub]) {
    await interaction.editReply(await renderUsageReply(sub, state));
    return;
  }

  switch (sub) {
    case 'export': {
      // Capped well under Discord's attachment limit; a full dump belongs in psql, not here.
      const rows = await telemetryReports.getRecentEvents(days, Math.min(interaction.options.getInteger('rows') || 5000, 50000));
      if (rows.length === 0) {
        await interaction.editReply({ content: 'No events to export in that window.' });
        break;
      }
      let csv = render.renderCsv(rows);
      let exported = rows.length;

      // Discord rejects an oversized attachment outright, which would turn a large export into a
      // bare error. Trimming to the most recent rows that fit degrades it into a smaller export
      // instead, and says so rather than pretending the file is complete.
      const MAX_ATTACHMENT_BYTES = 7 * 1024 * 1024;
      if (Buffer.byteLength(csv, 'utf8') > MAX_ATTACHMENT_BYTES) {
        let lo = 0;
        let hi = rows.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          const candidate = render.renderCsv(rows.slice(0, mid));
          if (Buffer.byteLength(candidate, 'utf8') <= MAX_ATTACHMENT_BYTES) lo = mid;
          else hi = mid - 1;
        }
        csv = render.renderCsv(rows.slice(0, lo));
        exported = lo;
      }

      const file = new AttachmentBuilder(Buffer.from(csv, 'utf8'), { name: `tsukibot-usage-${days}d.csv` });
      await interaction.editReply({
        content: `Exported **${exported}** events from the last ${days} day(s).` +
          (exported < rows.length ? ` Trimmed from ${rows.length} to fit Discord's attachment limit.` : ''),
        files: [file]
      });
      break;
    }

    case 'prune': {
      const days = interaction.options.getInteger('keep_days');
      // Preview with a confirm button: the number on the button is the number that was counted,
      // so what gets confirmed is what was seen rather than a cutoff re-evaluated later.
      const snapshot = await telemetryReports.prunePreview(days);
      if (!snapshot.count) return interaction.editReply('Nothing to prune.');
      return interaction.editReply(personal.confirmation(interaction.user.id, 'Delete ' + snapshot.count + ' events',
        `Permanently delete ${snapshot.count} events before ${snapshot.cutoff}?`, async click => {
          if (!isDataAdmin(click.user.id)) return 'Permission denied.';
          const deleted = await telemetryReports.pruneOlderThan(days,snapshot);
          return deleted ? 'Deleted ' + deleted + ' events.' : 'Selection changed. Preview again.';
        }));
    }
    case 'revoke':
      usageDashboard.revokeTokens();
      return interaction.editReply('All dashboard links and sessions revoked.');
    case 'health': {
      let backlog;
      try {
        const result = await dbPool.query("SELECT COUNT(*) AS pending FROM tsukibot.deliveries WHERE state='pending'");
        backlog = result.rows[0].pending;
      } catch { backlog = 'database unavailable'; }
      return interaction.editReply(`Gateway: ${client.isReady()} · database: ${dbReady} · renderer: ${!!cluster}\nMarket cache: ${relativeTime(cacheUpdatedAt)} · last job scan: ${relativeTime(lastJobScan)} · owner DM: ${relativeTime(lastOwnerDM)} · telemetry flush: ${relativeTime(telemetry.getWriterStats().lastFlushAt)} · pending deliveries: ${backlog}`);
    }

    case 'dashboard': {
      if (!usageConfig.dashboard.enabled) {
        await interaction.editReply({
          content: 'The usage dashboard is disabled. Set `"usage": { "dashboard": { "enabled": true } }` in keys.api ' +
            '(or TSUKIBOT_DASHBOARD_ENABLED=true) and restart.'
        });
        break;
      }
      if (!usageDashboard.address()) {
        await interaction.editReply({ content: 'The usage dashboard is not listening. Check the startup log for a port clash.' });
        break;
      }
      const { token, expiresAt } = usageDashboard.mintToken(usageConfig.dashboard.tokenTtlHours * 3600000);
      const link = `${usageDashboardUrl()}/dash?token=${token}`;
      await interaction.editReply({
        flags: MessageFlags.SuppressEmbeds,
        content: `Single-use dashboard link (expires <t:${Math.floor(expiresAt / 1000)}:R>):\n<${link}>\nUse /usage revoke to end all sessions.`
      });
      break;
    }

    case 'digest': {
      if (!usageInsights) {
        await interaction.editReply({ content: 'The digest is not ready yet; try again in a moment.' });
        break;
      }
      const { embed, files } = await usageInsights.buildWeeklyDigest({ timezone: state.timezone });
      await interaction.editReply({ embeds: [embed], files });
      break;
    }

    case 'watchdog': {
      if (!usageInsights) {
        await interaction.editReply({ content: 'The watchdog is not ready yet; try again in a moment.' });
        break;
      }
      const alerts = await usageInsights.checkWatchdog({ force: true });
      if (alerts.length === 0) {
        await interaction.editReply({
          content: '✅ All clear: no error spike, latency regression, rate limiting, credit overrun or dropped telemetry batches ' +
            'in the current check windows.'
        });
        break;
      }
      await interaction.editReply({ embeds: [usageInsights.buildWatchdogEmbed(alerts)] });
      break;
    }

    case 'error-summary': {
      if (!usageInsights) {
        await interaction.editReply({ content: 'The error summary is not ready yet; try again in a moment.' });
        break;
      }
      const summary = await usageInsights.buildErrorSummary();
      await interaction.editReply(summary
        ? { embeds: [summary.embed] }
        : { content: '✅ Nothing failed in the last 24 hours, and the error log is clean.' });
      break;
    }

    default:
      await interaction.editReply({ content: 'Unknown usage report.' });
  }
}

/**
 * Reads the shared /usage options into a report state, falling back to the configured defaults
 * so the owner is not retyping their timezone on every invocation.
 * @param {object} options interaction.options
 * @returns {object}
 */
function usageStateFromOptions(options) {
  const defaults = usageConfig.defaults;
  return {
    days: options.getInteger('days') || defaults.days,
    limit: options.getInteger('limit') || defaults.limit,
    timezone: telemetryReports.normalizeTimezone(options.getString('timezone') || defaults.timezone),
    includeSearches: options.getBoolean('include_searches') || false,
    compare: options.getBoolean('compare') || false,
    name: options.getString('name') || '',
    image: usageImagesEnabled()
  };
}

/**
 * Builds the full reply for a /usage report: the embed, the chart image when there is one, and
 * the buttons and menus underneath. Used by the slash command and by every component click.
 * @param {string} report
 * @param {object} state
 * @returns {Promise<object>} an editReply payload
 */
async function renderUsageReply(report, state) {
  const result = await buildUsageReport(report, { ...state, image: state.image && usageImagesEnabled() });
  const files = [];
  if (result.chart) {
    const png = await telemetryCharts.renderPng(result.chart.svg);
    if (png) files.push(new AttachmentBuilder(png, { name: result.chart.name }));
    else result.embed.setImage(null); // the chart failed to render; the numbers still stand
  }
  return {
    content: '',
    embeds: [result.embed],
    files,
    // Without this an edit keeps the previous image as well as adding the new one.
    attachments: [],
    components: telemetryComponents.buildUsageComponents(report, state, { commandNames: result.commandNames || [] })
  };
}

/**
 * Handles every button and select menu under a /usage reply. Returns false for ids that are not
 * ours so the caller can log an unknown component.
 * @param {object} interaction
 * @returns {Promise<boolean>}
 */
async function handleUsageComponent(interaction) {
  const parsed = telemetryComponents.parseUsageCustomId(interaction.customId);
  if (!parsed) return false;

  // The reply these sit under is ephemeral to the admin who asked, but the gate is cheap and the
  // ids are guessable, so check again rather than trust the delivery.
  if (!isBotAdmin(interaction.user.id)) {
    await interaction.reply({ content: 'Those controls belong to the bot owner.', flags: MessageFlags.Ephemeral });
    return true;
  }

  switch (parsed.kind) {
    case 'report':
    case 'nav':
    case 'drill': {
      let report = parsed.report;
      const state = { ...parsed.state, image: usageImagesEnabled() };
      if (parsed.kind === 'nav') report = interaction.values && interaction.values[0];
      if (parsed.kind === 'drill') {
        report = 'command';
        state.name = interaction.values && interaction.values[0];
      }
      if (!USAGE_REPORTS[report]) return false;
      if (['command','users','funnel'].includes(report) && !isDataAdmin(interaction.user.id)) {
        return interaction.reply({ content: 'Only data admins can view this report.', flags: MessageFlags.Ephemeral });
      }
      // deferUpdate, so the existing message is edited in place rather than a new one posted.
      await interaction.deferUpdate();
      await telemetry.flush();
      await interaction.editReply(await renderUsageReply(report, state));
      return true;
    }

    case 'prune':
      return interaction.reply({ content: 'Preview expired. Use /usage prune again.', flags: MessageFlags.Ephemeral });

    case 'prune-cancel':
      await interaction.update({
        content: 'Prune cancelled. Nothing was deleted.',
        components: telemetryComponents.buildPruneResolvedComponents('Cancelled')
      });
      return true;

    default:
      return false;
  }
}

/**
 * DMs a digest or watchdog payload to the configured recipients, or to the application owners
 * when none are configured. Delivery failures are logged per recipient, never thrown.
 * @param {object} payload a message payload ({embeds, files, content})
 */
// One unreachable recipient shouldn't keep the others from getting the report.
// A run where nobody received it needs to show up as a failure in the watchdog.
async function sendUsageReport(payload) {
  const recipients = usageConfig.recipients.length > 0 ? usageConfig.recipients : [...applicationOwnerIds];
  const results = await Promise.allSettled(recipients.map(async id => {
    for (let attempt = 0; ; attempt++) {
      try {
        await (await client.users.fetch(id)).send(payload);
        lastOwnerDM = Date.now();
        return id;
      } catch (err) {
        if (attempt >= 2 || err.code === 50007) throw err;
        await sleep(1000 * 2 ** attempt);
      }
    }
  }));
  if (!results.some(r => r.status === 'fulfilled')) throw new Error('No owner report delivered');
  return results;
}

client.on('interactionCreate', async interaction => {
  // Autocomplete and component interactions arrive here too, and used to be dropped by the
  // chat-input-only guard below.
  if (interaction.isAutocomplete()) {
    // Recorded before the handler runs, because what the user typed is interesting even when the
    // lookup finds nothing. Keystrokes of one search are coalesced inside the telemetry module.
    telemetry.recordAutocomplete(interaction);
    await handleAutocomplete(interaction);
    return;
  }

  if (interaction.isButton() || interaction.isStringSelectMenu()) {
    const buttonStart = Date.now();
    try {
      if (interaction.customId.startsWith('confirm:')) await personal.confirm(interaction);
      else if (interaction.customId.startsWith('chart:')) await handleChartButton(interaction);
      else if (interaction.customId.startsWith(chartAi.EXPLAIN_PREFIX)) await handleChartExplain(interaction);
      else if (interaction.customId.startsWith('usage')) await handleUsageComponent(interaction);
      else if (interaction.customId.startsWith('stocks:')) await handleStockButton(interaction);
      telemetry.recordButton(interaction, { ...resultOf(interaction), durationMs: Date.now() - buttonStart });
    }
    catch (err) {
      console.warn('Component failure:', err.code || err.name);
      const method = interaction.replied || interaction.deferred ? 'followUp' : 'reply';
      await interaction[method]({content:'Action failed. Please try again.',flags:MessageFlags.Ephemeral}).catch(() => {});
      telemetry.recordButton(interaction, { outcome: 'error', error: err, durationMs: Date.now() - buttonStart });
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return; // only handle slash commands

  if (interaction.user.bot) return; // ignore bots

  await dispatch(interaction, { dbReady, telemetry, handle: async ({command,opts,author,reply}) => {
    switch (command) {
      // ---- TradingView charts ----
      case 'c':
        if (!cluster) await reply.fail('Chart renderer unavailable.');
        else await renderChart(interaction, opts.getString('query').trim().toLowerCase());
        break;

      // ---- CoinGecko prices ----
      case 'cg': {
        const coins = priceInputs(opts.getString('coins'));
        if (opts.getString('network') && (coins.length !== 1 || !isLikelyContractAddress(coins[0]))) {
          return interaction.editReply('The network option requires a single token contract address.');
        }
        if (coins.length === 1 && !coins[0].startsWith('id:') && isLikelyContractAddress(coins[0])) {
          await getPriceCGByContract(coins[0],interaction);
        } else await getPriceCG(coins,null,'-',interaction);
        break;
      }

      // ---- Exchange prices ----
      case 'price': {
        const venue = opts.getString('exchange');
        const exchange = { coinbase: clientCoinbase, bitfinex: clientBitfinex, kraken: clientKraken,
          binance: clientBinance, poloniex: clientPoloniex, bitmex }[venue];
        try {
          const result = await market.exchangeQuote(exchange,venue,opts.getString('coin'),opts.getString('vs'));
          if (result) await reply.send(result);
          else await reply.fail('No current price for this pair on ' + venue + '. Try another quote currency.', 'NO_PRICE');
        } catch (err) {
          if (err.userInput) await reply.reject(err.message, err.code);
          else await reply.fail('Could not get a price from ' + venue + ' right now. Try again shortly.', err.name);
        }
        break;
      }

      // ---- CoinMarketCap and CryptoCompare prices ----
      case 'cmc':
      case 'cc': {
        const coins = opts.getString('coins').trim().split(/\s+/);
        if (coins.length > 100 || coins.some(c => !/^[a-z0-9.-]{1,30}$/i.test(c))) await reply.fail('Use 1 to 100 space-separated tickers.');
        else await (command === 'cmc' ? getPriceCMC : getPriceCC)(coins, reply);
        break;
      }

      // ---- Stocks ----
      case 'stocks':
        await getStocks(opts.getString('symbol'), reply);
        break;

      // ---- Session stats ----
      case 'stats':
        await postSessionStats(null, interaction);
        break;

      // ---- Help ----
      case 'help':
        await postHelp(interaction);
        break;

      // ---- Fear/Greed index ----
      case 'fg':
        await getFearGreedIndex(reply);
        break;

      // ---- Perpetual swap funding rates ----
      case 'funding':
        await getFundingRates(opts.getString('coin') || 'BTC', null, interaction);
        break;

      // ---- Binance longs/shorts ----
      case 'ls':
        await getBinanceLongsShorts(null,author,interaction);
        break;

      // ---- Ethereum gas ----
      case 'gas':
        await getEtherGas(null,author,interaction);
        break;

      // ---- Coin360 heatmap ----
      case 'hmap':
        await reply.send(heatmapFile());
        break;

      // ---- Biggest movers ----
      case 'movers':
        await getBiggestMovers(reply,author);
        break;

      // ---- All-time high/low ----
      case 'ath':
        await getAllTimeHigh(opts.getString('coin'),null,interaction);
        break;

      // ---- Side-by-side coin comparison ----
      case 'compare':
        await compareCoins(opts.getString('coin1'),opts.getString('coin2'),null,interaction);
        break;

      // ---- CoinGecko trending ----
      case 'trending':
        await getTrendingCoins(null,interaction);
        break;

      // ---- AI market brief ----
      case 'brief':
        await getMarketBrief(interaction);
        break;

      // ---- AI: why did a coin move ----
      case 'why':
        if (!await aiCommandReady(interaction)) break;
        await deferReply(interaction);
        await explainCoinMove(interaction, opts.getString('coin'));
        break;

      // ---- AI: free-form market question ----
      case 'ask':
        if (!await aiCommandReady(interaction)) break;
        await deferReply(interaction);
        await answerAsk(interaction, opts.getString('question'));
        break;

      // ---- Recurring scheduled posts ----
      case 'schedule': {
        if (!interaction.guildId) {
          await interaction.editReply('Scheduled posts require a server.');
          break;
        }
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
          await interaction.editReply('Manage Server is required.');
          break;
        }
        const scheduleSub = opts.getSubcommand();
        if (scheduleSub === 'create') {
          await createSchedule(
            interaction,
            opts.getString('command'),
            opts.getChannel('channel'),
            opts.getString('every'),
            opts.getString('coins')
          );
        } else if (scheduleSub === 'list') {
          await listSchedules(interaction);
        } else if (scheduleSub === 'delete') {
          await deleteSchedule(interaction, opts.getInteger('id'));
        } else await manageSchedule(interaction,scheduleSub,opts.getInteger('id'));
        break;
      }

      // ---- Portfolio ----
      case 'portfolio': {
        // Holdings are private, so every response here is ephemeral.
        const portfolioSub = opts.getSubcommand();
        if (portfolioSub === 'set') {
          await setHolding(interaction, opts.getString('coin'), opts.getNumber('amount'));
        } else if (portfolioSub === 'remove') {
          await interaction.editReply(await personal.removeHolding(dbPool,author.id,opts.getString('coin')));
        } else if (['show','export'].includes(portfolioSub)) {
          await showPortfolio(interaction);
        } else if (portfolioSub === 'clear') {
          await clearPortfolio(interaction);
        }
        break;
      }

      // ---- Price alerts ----
      case 'alert': {
        // Alerts are personal, so keep the whole exchange private to the user who ran it.
        const alertSub = opts.getSubcommand();
        if (alertSub === 'add') {
          await addPriceAlert(interaction, opts.getString('coin'), opts.getNumber('price'));
        } else if (alertSub === 'list') {
          await listPriceAlerts(interaction);
        } else if (alertSub === 'remove') {
          await removePriceAlert(interaction, opts.getInteger('id'));
        } else await alertTools(interaction,alertSub);
        break;
      }

      // ---- Coin info/description ----
      case 'info':
        await getCoinDescription(opts.getString('coin'),reply);
        break;

      // ---- Market cap ----
      case 'mc':
        await getMarketCap(opts.getString('coin'),interaction);
        break;

      // ---- Conversion ----
      case 'convert':
        await priceConversionTool(opts.getString('from'),opts.getString('to'),opts.getNumber('amount'),interaction);
        break;

      // ---- Translation ----
      case 'translate': {
        const targetLanguage = ai.normalizeTargetLanguage(opts.getString('to'));
        if (!targetLanguage) {
          await interaction.reply({ content: 'Please give the language to translate into by name, e.g. `Spanish` or `Japanese`.', flags: MessageFlags.Ephemeral });
          break;
        }
        if (!await aiCommandReady(interaction, { needsMarketData: false })) break;
        await deferReply(interaction);
        await translateMessage(interaction, opts.getString('text'), targetLanguage);
        break;
      }

      // ---- Etherscan address/tx/ENS lookup ----
      case 'eth': {
        const responder = makeResponder(interaction);
        const queryEth = opts.getString('query').trim();
        // Dispatch on shape, not just length. This value is interpolated into outbound Etherscan
        // URLs and into a Discord markdown link, so characters like & # ? and ) must never reach it.
        // Awaited so a failure lands in the handler's catch rather than leaving the deferred
        // interaction hanging until Discord times it out.
        if (/^0x[0-9a-fA-F]{40}$/.test(queryEth)) {
          await getEtherBalance(author, queryEth, responder, 'b');
        } else if (/^0x[0-9a-fA-F]{64}$/.test(queryEth)) {
          await getEtherBalance(author, queryEth, responder, 'tx');
        } else if (/^[a-zA-Z0-9-]{1,63}(\.[a-zA-Z0-9-]{1,63})*\.eth$/.test(queryEth.toLowerCase())) {
          await getEtherBalance(author, queryEth.toLowerCase(), responder, 'ens');
        } else {
          await interaction.editReply('Please provide a valid ETH address (0x... 42 chars), transaction hash (0x... 66 chars), or ENS name (name.eth).');
        }
        break;
      }

      // ---- Top 10 popular coins ----
      case 'pop': {
        await getPriceCG(getTop10Symbols(),reply,'p');
        break;
      }

      // ---- Personal price array (tbpa) ----
      case 'watchlist':
      case 'tbpa':
      case 'tbpa-add':
      case 'tbpa-remove':
        await handleWatchlist(interaction,command === 'tbpa-add' ? 'add' : command === 'tbpa-remove' ? 'remove' : 'show',
          priceInputs(opts.getString('coins')));
        break;

      // ---- Tags ----
      case 'tag':
        await personal.tag(dbPool,interaction,Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)
          || interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)));
        break;

      // ---- Personal data and deletion ----
      case 'privacy':
        if (opts.getBoolean('erase')) {
          await interaction.editReply(personal.confirmation(author.id,'Delete personal data',
            'Remove watchlist, holdings, alerts, delivery history and stored usage? Server content and external logs are excluded.',
            async () => { await telemetry.forget(author.id); return personal.erase(dbPool,author.id); }));
        } else await interaction.editReply('Saved positions and alerts are private. Usage records contain IDs, commands and selected market tickers. AI commands send text or charts to Anthropic. Use /privacy erase:true to request deletion.');
        break;

      // ---- Invite link ----
      case 'invite':
        await interaction.editReply(`Invite this bot: <https://discord.com/oauth2/authorize?client_id=${client.user.id}&scope=bot%20applications.commands&permissions=52224>`);
        break;

      // ---- GitHub link ----
      case 'github':
        await interaction.editReply(keys.repository || 'https://github.com/EthyMoney/TsukiBot');
        break;

      // ---- Donation addresses ----
      case 'donate':
        await interaction.editReply(keys.donations || 'Donations are not configured for this instance.');
        break;

      // ---- Avatar ----
      case 'avatar': {
        const targetUser = opts.getUser('user') || author;
        await interaction.editReply(targetUser.displayAvatarURL({ size: 1024 }));
        break;
      }

      // ---- Usage telemetry (admin only) ----
      case 'usage':
        await handleUsageCommand(interaction);
        break;

      // ---- Discord ID ----
      case 'id':
        await interaction.editReply('Your ID is ' + author.id);
        break;

      default:
        await reply.fail('Unknown command. See /help.');
        break;
    }
  } });
});




// -------------------------------------------
// -------------------------------------------
//
//           SUPPORTING FUNCTIONS
//
// -------------------------------------------
// -------------------------------------------


// Capitalize names and titles

// TODO: Used in future for scheduled action stuff
// Validate HH:MM time and 00:05 minimum
// function validateTime(s) {
//   let t = s.split(':');
//   let formatTest = /^\d\d:\d\d$/.test(s) &&
//     t[0] >= 0 && t[0] < 25 &&
//     t[1] >= 0 && t[1] < 60;
//   // Verify minimum
//   if(formatTest && t[0] == 0){
//     if(t[1] >= 5){
//       return true;
//     }
//     else{
//       return false;
//     }
//   }
//   else{
//     return formatTest;
//   }
// }

// Split up large strings by length provided without breaking words or links within them

// Valid string checker

// Split a string by spaces while keeping strings within brackets intact as one chunk (this assists the chunkString function)

// Check if string is a valid URL

// Pauses execution when called within an async function for the given milliseconds

// Send the session stats of the bot
/* --------------------------------------------------------------------------
 *
 *  Throughput for /stats.
 *
 *  This used to be derived from an in-memory `messageCount` that nothing had incremented since
 *  prefix commands were removed, so the figure was permanently zero. It now comes from the usage
 *  telemetry table, which means it survives restarts instead of resetting to zero on every deploy.
 *
 *  /stats is public, so the numbers are cached rather than queried per invocation. The lifetime
 *  total is a full table scan: cheap today, and not something to run on every button press as the
 *  table grows. Five minutes of staleness is invisible in a per-minute average.
 *
 * -------------------------------------------------------------------------- */

const STATS_THROUGHPUT_CACHE_MS = 5 * 60 * 1000;
let statsThroughputCache = { at: 0, value: null };

/**
 * @returns {Promise<{rate: number, total: number, windowLabel: string}|null>} null when telemetry
 *          has nothing to report or is unavailable, in which case /stats omits the lines.
 */
async function getCommandThroughput() {
  if (statsThroughputCache.at && Date.now() - statsThroughputCache.at < STATS_THROUGHPUT_CACHE_MS) {
    return statsThroughputCache.value;
  }

  let value = null;
  try {
    const stats = await telemetryReports.getActivityRate();
    const rate = telemetryReports.perMinuteRate(stats);
    if (rate !== null) {
      value = {
        rate,
        total: Number(stats.events_total),
        // Name the window, because a bot with less than a day of history is measured over its
        // actual runtime rather than over 24 hours.
        windowLabel: Number(stats.tracked_minutes) >= 1440 ? 'last 24h' : 'since tracking began'
      };
    }
  }
  catch (err) {
    // /stats has to keep working with the database unreachable; the throughput lines drop out.
    console.log(pc.yellow('Could not read command throughput for /stats: ' + pc.cyan(err.message)));
  }

  statsThroughputCache = { at: Date.now(), value };
  return value;
}

async function postSessionStats(message, interaction) {
  let users = (client.guilds.cache.reduce(function (sum, guild) { return sum + guild.memberCount; }, 0));
  users = numberWithCommas(users);
  const guilds = numberWithCommas(client.guilds.cache.size);

  const throughput = await getCommandThroughput();
  const throughputLines = throughput
    ? '⇒ Average commands per minute: `' + render.formatRate(throughput.rate) + '` (' + throughput.windowLabel + ').\n' +
    '⇒ Commands served all time: `' + numberWithCommas(throughput.total) + '`.\n'
    : '';

  const messageHeader = ('Serving ' + users + ' memberships across ' + guilds + ' servers.\n' +
    '⇒ Current uptime: `' + Math.trunc(client.uptime / (3600000)) + 'hr`.\n' +
    throughputLines +
    (keys.support ? 'Support: ' + keys.support : 'Use /help for guidance.'));

  const embed = new EmbedBuilder()
    .addFields(
      { name: 'TsukiBot Stats', value: messageHeader }
    )
    .setColor('#007fff')
    .setThumbnail('https://i.imgur.com/r6yCs2T.png')
    .setFooter({ text: 'The original cryptobot since 2017', iconURL: 'https://imgur.com/OG77bXa.png' });

  if (interaction) {
    await interaction.editReply({ embeds: [embed] });
  } else {
    message.channel.send({ embeds: [embed] });
  }
}

// Launches a puppeteer cluster and defines the job for grabbing tradingview charts
/* --------------------------------------------

    Chart interval handling.

    These aliases are shared between the chart server (which maps them to TradingView interval
    codes) and the chart buttons (which swap one alias out for another in the original query).

  -------------------------------------------- */

const CHART_INTERVAL_KEYS = ['1m', '1', '3m', '3', '5m', '5', '15m', '15', '30m', '30', '1h', '60', '2h', '120', '3h', '180', '4h', '240', '1d', 'd',
  'day', 'daily', '1w', 'w', 'week', 'weekly', '1mo', 'm', 'mo', 'month', 'monthly'];

const CHART_INTERVAL_MAP = {
  '1m': '1', '1': '1', '3m': '3', '3': '3', '5m': '5', '5': '5', '15m': '15', '15': '15', '30m': '30', '30': '30', '1h': '60',
  '60': '60', '2h': '120', '120': '120', '3h': '180', '180': '180', '4h': '240', '240': '240', '1d': 'D', 'd': 'D', 'day': 'D', 'daily': 'D', '1w': 'W',
  'w': 'W', 'week': 'W', 'weekly': 'W', '1mo': 'M', 'm': 'M', 'mo': 'M', 'month': 'M', 'monthly': 'M'
};

// Timeframes offered as buttons under a rendered chart.
const CHART_TIMEFRAME_BUTTONS = ['15m', '1h', '4h', '1d', '1w'];

// Rebuild a /c query with a different interval: drop whatever interval alias is in there now and
// append the requested one, leaving the pair, exchange, and any indicators untouched.
function swapChartInterval(query, newInterval) {
  const tokens = query.split(' ').filter(token => token !== '' && !CHART_INTERVAL_KEYS.includes(token));
  tokens.push(newInterval);
  return tokens.join(' ');
}

// The TradingView interval code a chart was drawn at: the button's timeframe after a click,
// otherwise the interval named in the query, otherwise the chart server's 1h default.
function chartIntervalCode(originalQuery, activeInterval) {
  const key = activeInterval || (originalQuery || '').split(' ').find(token => CHART_INTERVAL_KEYS.includes(token));
  return (key && CHART_INTERVAL_MAP[key]) || CHART_INTERVAL_MAP['1h'];
}

// Build the timeframe button row shown under a chart, plus the Explain button when AI is
// configured. The original (pre-normalization) query is carried in each button's customId so a
// click can re-run the exact same request at a new interval, or explain this one.
function buildChartControls(originalQuery, activeInterval) {
  if (!originalQuery) return [];

  const baseQuery = swapChartInterval(originalQuery.trim(), '').trim();
  const buttons = [];
  for (const timeframe of CHART_TIMEFRAME_BUTTONS) {
    const customId = `chart:${timeframe}:${baseQuery}`;
    // Discord caps customId at 100 characters. Rather than truncate into a broken query, we just
    // skip the controls for unusually long requests; the chart itself still posts normally.
    if (Buffer.byteLength(customId) > 100) return [];
    buttons.push(
      new ButtonBuilder()
        .setCustomId(customId)
        .setLabel(timeframe.toUpperCase())
        .setStyle(timeframe === activeInterval ? ButtonStyle.Primary : ButtonStyle.Secondary)
    );
  }
  const rows = [new ActionRowBuilder().addComponents(buttons)];

  const explainId = getAnthropicClient() ? chartAi.encodeExplainId(chartIntervalCode(originalQuery, activeInterval), baseQuery) : null;
  if (explainId) {
    rows.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(explainId)
        .setLabel('Explain this chart')
        .setEmoji('🧠')
        .setStyle(ButtonStyle.Secondary)
    ));
  }
  return rows;
}

async function chartsProcessingCluster() {
  // Chromium location is configuration, not code: set CHROME_PATH to override. On Linux we default to
  // the distro package (which is what the production box uses); everywhere else we fall back to the
  // Chromium puppeteer downloaded itself, so this no longer needs editing per platform.
  const chromiumPath = process.env.CHROME_PATH ||
    (process.platform === 'linux' ? '/usr/bin/chromium' : undefined);

  // The sandbox is Chromium's main containment layer and these pages render user-influenced content
  // (the chart symbol comes from /c). It stays ON unless explicitly disabled. If your host genuinely
  // needs it off (running as root without user namespaces), set CHROME_NO_SANDBOX=true.
  const disableSandbox = String(process.env.CHROME_NO_SANDBOX).toLowerCase() === 'true';
  if (disableSandbox) {
    console.log(pc.yellow('WARNING: Chromium sandbox disabled via CHROME_NO_SANDBOX. Prefer running as a non-root user with user namespaces enabled.'));
  }

  const puppeteerOpts = {
    headless: true,
    executablePath: chromiumPath,
    args: disableSandbox ? ['--no-sandbox', '--disable-setuid-sandbox'] : []
  };

  // Start up a puppeteer cluster browser.
  // Chart demand is bursty rather than sustained, and each TradingView widget page peaks at a few
  // hundred MB, so a high concurrency ceiling mostly buys the chance to OOM Chrome mid-render.
  try {
    cluster = await Cluster.launch({
      concurrency: Cluster.CONCURRENCY_CONTEXT,
      maxConcurrency: 6,
      puppeteerOptions: puppeteerOpts,
      retryLimit: 3,
      retryDelay: 200,
      timeout: 85000,
      workerCreationDelay: 100
    });
  }
  catch (err) {
    // Without this the rejection surfaced only as an unhandled rejection and `cluster` stayed
    // undefined, so every chart command and the heatmap job threw "cluster.queue is not a function"
    // forever with no indication of why.
    cluster = null;
    console.error(pc.red(pc.bold('FAILED TO LAUNCH PUPPETEER CLUSTER. Chart and heatmap features will be unavailable.')));
    console.error(pc.red('Reason: ' + err.message));
    console.error(pc.cyan('Set CHROME_PATH to your Chromium/Chrome executable if it is installed somewhere else.'));
    return;
  }

  // Event handler to be called in case of problems
  cluster.on('taskerror', (err) => {
    console.log(pc.red(`Puppeteer cluster encountered error processing task: ${err.message}`));
  });

  // Setting the charts task on the cluster
  await cluster.task(async ({ page, data: data }) => {
    const start = performance.now();
    const args = [...data.args];
    const chartID = data.chartID;
    try {
      if (data.requestedAt && Date.now() - data.requestedAt > 90000) throw new Error('Expired chart request');
      const query = args.slice(2);

      // Load markets from a validation exchange to verify pairs and pick a sensible default exchange for the
      // TradingView chart. The chart image itself comes from TradingView, not this exchange's data. Binance is
      // used as the default reference (the global market leader). Its public endpoints are pointed at
      // data-api.binance.vision (see the client setup above) so this keeps working from geo-restricted servers.
      const chartExchangeName = 'binance';
      let chartMarkets = {};
      let chartMarketsAvailable = true;
      try {
        chartMarkets = await clientBinance.loadMarkets();
      } catch {
        chartMarketsAvailable = false;
        console.log(pc.blue(`(ID:${chartID})`) + pc.yellow(` Unable to load ${chartExchangeName} markets. Skipping pair validation; TradingView will resolve the symbol.`));
      }
      let exchangeProvided = false;
      const exchanges = ['binance', 'bitstamp', 'bitbay', 'bitfinex', 'bittrex', 'bybit', 'coinbase', 'ftx', 'gemini', 'hitbtc', 'kraken',
        'kucoin', 'okcoin', 'okex', 'poloniex'];

      // Check for missing pair and replace it with usd for any coin found in the CG cache if only a ticker is provided
      if (cgArrayDictParsed.some(c => c.symbol === args[1])) args[1] += 'usd';

      // If the user explicitly named an exchange, prefix it so TradingView uses that exchange.
      // (TradingView resolves the symbol; the pixel-diff check below catches invalid pairs.)
      exchanges.forEach(exchange => {
        if (args.includes(exchange) && !args[1].includes(exchange + ':')) {
          args[1] = exchange + ':' + args[1];
          exchangeProvided = true;
        }
      });

      // If no exchange was provided, match the pair on the validation exchange and default to it (for better
      // chart accuracy). ccxt unified symbols are used so this works regardless of the exchange's raw naming
      // (e.g. Kraken's XBT is normalized to BTC), and both USD and USDT quoting are accepted.
      if (!exchangeProvided && chartMarketsAvailable) {
        const wantedPair = args[1].toLowerCase();
        for (const key in chartMarkets) {
          const unifiedPair = chartMarkets[key].symbol.replace('/', '').toLowerCase();
          if (unifiedPair === wantedPair || unifiedPair === wantedPair + 't') {
            args[1] = chartExchangeName + ':' + unifiedPair;
            console.log(pc.blue(`(ID:${chartID})`) + ` matched pair to ${chartExchangeName}`);
            exchangeProvided = true;
            break;
          }
        }
      }

      const response = await page.goto(`http://127.0.0.1:${devMode ? 8086 : 8080}/${encodeURIComponent(args[1])}?query=${encodeURIComponent(query.join(','))}`, { timeout: 20000 });
      if (!response?.ok()) throw new Error('Chart unavailable');

      // Set the view area to be captured by the screenshot (done before validation so the price axis
      // lands where we expect it)
      const viewWidth = query.includes('wide') ? 1275 : 715;
      await page.setViewport({
        width: viewWidth,
        height: 557
      });

      // Reference-free chart validation + adaptive load wait (replaces the old fixed sleep and the
      // pixel-diff comparison against a reference image). A valid TradingView chart always renders a
      // price axis of light-colored labels down the right edge, while the "symbol doesn't exist"
      // failure page leaves that strip pure black. The volume study draws last (its bars span nearly
      // the full width along the bottom of the price pane), so we use it as the "fully loaded" signal.
      // We first wait for network idle (no screenshots, so the shared browser stays free for the other
      // concurrent chart workers), then take a small number of screenshots to confirm the axis and
      // volume. Only the two regions we care about are scanned, keeping each check cheap.
      const analyzeChart = (dataUrl) => page.evaluate(async (url) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        // Price-axis strip (right edge), excluding the top header and bottom attribution corner
        const sx0 = Math.floor(width * 0.90);
        const sx1 = width - 2;
        const sy0 = Math.floor(height * 0.10);
        const sy1 = Math.floor(height * 0.90);
        let lightCount = 0;
        const lightRows = new Set();
        for (let y = sy0; y < sy1; y++) {
          for (let x = sx0; x < sx1; x++) {
            const i = (y * width + x) * 4;
            const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            if (lum > 50) { lightCount++; lightRows.add(y); }
          }
        }
        // Volume band (just above the time axis, where the bottom-anchored volume bars sit, between the
        // side logos). Tuned so an empty band reads near zero and a loaded one reads ~0.7+.
        const vx0 = Math.floor(width * 0.12);
        const vx1 = Math.floor(width * 0.88);
        const vy0 = Math.floor(height * 0.90);
        const vy1 = Math.floor(height * 0.94);
        const volCols = new Uint8Array(width);
        for (let y = vy0; y < vy1; y++) {
          for (let x = vx0; x < vx1; x++) {
            const i = (y * width + x) * 4;
            const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            if (lum > 35) volCols[x] = 1;
          }
        }
        let coveredCols = 0;
        for (let x = vx0; x < vx1; x++) if (volCols[x]) coveredCols++;
        const volumeCoverage = (vx1 - vx0) > 0 ? coveredCols / (vx1 - vx0) : 0;
        return { lightCount, lightRows: lightRows.size, volumeCoverage };
      }, dataUrl);

      // Wait for the page's assets and initial data to finish loading without burning screenshots.
      await page.waitForNetworkIdle({ idleTime: 500, timeout: 8000 }).catch(() => { });

      // Then confirm the chart with a few cheap screenshots: capture as soon as the volume bars appear
      // (normal charts, within a poll or two), give volume a short grace window before proceeding
      // without it (symbols that have no volume data), or time out with no price axis (failed chart).
      let rendered = false; // have we ever seen a valid price axis (i.e. a real chart)?
      let axisSince = null; // when the price axis first appeared
      const renderDeadline = Date.now() + 4000; // hard cap on the post-idle confirmation wait
      while (Date.now() < renderDeadline) {
        const shot = await page.screenshot({ encoding: 'base64' });
        const stats = await analyzeChart('data:image/png;base64,' + shot);
        const axisOk = stats.lightRows >= 6 && stats.lightCount >= 40;
        if (axisOk) {
          rendered = true;
          if (axisSince === null) axisSince = Date.now();
        }
        const volumeOk = stats.volumeCoverage > 0.5; // volume bars span most of the width once loaded
        if (axisOk && volumeOk) break; // normal chart, volume loaded
        if (axisOk && (Date.now() - axisSince) >= 1500) break; // no-volume chart, gave volume time to appear
        await sleep(250);
      }

      if (!rendered) {
        // Chart never produced a price axis, treat as an invalid pair / failed chart
        console.log(pc.blue(`(ID:${chartID})`) + ` chart validation test ${pc.red('<FAILED>')}`);
        // Usually a pair that does not exist (soft), but a long run of these means TradingView itself broke.
        featureHealth.fail(CHART_FEATURE, {
          soft: !data.selfTest, selfTest: !!data.selfTest,
          detail: 'No chart price axis rendered.'
        });
        if (data.selfTest) throw new Error('No chart price axis rendered');
        const msg = 'Could not render a chart for that symbol. Check the ticker or specify an exchange (e.g. `binance:btcusdt`).';
        if (data.isButton) {
          await data.interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
        } else {
          await data.interaction.editReply(msg).catch(() => {});
        }
        return;
      }
      else {
        console.log(pc.blue(`(ID:${chartID})`) + ` chart validation test ${pc.greenBright('passed!')}`);

        // Apply optional log scale toggle now that the chart has rendered
        if (query.includes('log')) {
          await page.keyboard.down('Alt');
          await page.keyboard.press('KeyL');
          await page.keyboard.up('Alt');
        }

        // Clicking to remove focus dots on price line and the crosshair from cursor
        await page.click('#tsukilogo');

        // Capture the final chart from the browser window.
        // Uploaded straight from the buffer: writing every chart to disk left files that nothing ever
        // deleted, and a synchronous multi-hundred-KB write blocked the event loop on each render.
        // Buffer.from: newer Node makes Puppeteer return a plain Uint8Array, which discord.js rejects.
        const chartScreenshot = Buffer.from(await page.screenshot());

        const end = performance.now();
        console.log(pc.blue(`(ID:${chartID})`) + ' Execution time: ' + pc.green(`${((end - start) / 1000).toFixed(3)} seconds`));

        await data.interaction.editReply({
          content: 'TradingView · ' + args[1].toUpperCase() + ' · interval ' + chartIntervalCode(data.originalQuery,data.activeInterval) + ' · ' + relativeTime(Date.now()),
          files: [{ attachment: chartScreenshot, name: 'tsukibotchart.png', description: 'TradingView chart for ' + args[1].toUpperCase() }],
          attachments: [],
          components: buildChartControls(data.originalQuery, data.activeInterval)
        });
        featureHealth.ok(CHART_FEATURE);
      }
    } catch (err) {
      if (err.message !== 'No chart price axis rendered') featureHealth.fail(CHART_FEATURE, { detail: err.name, selfTest: !!data.selfTest });
      throw err;
    }
  });
}

const CHART_SELF_TEST_FIRST_MS = 5 * 60 * 1000;
let chartSelfTestScheduled = false;
const CHART_SELF_TEST_EVERY_MS = 3 * 60 * 60 * 1000;
const CHART_SELF_TEST_QUERY = 'binance:btcusdt 1h';

// discord.js's own attachment check, so the self-test rejects exactly what Discord uploads would.
// Not part of the package's public exports, hence the path; falls back to the Buffer test it makes.
let resolveDiscordFile = null;
try {
  resolveDiscordFile = require(path.join(path.dirname(require.resolve('discord.js')), 'util', 'DataResolver.js')).resolveFile;
}
catch {
  resolveDiscordFile = async (resource) => {
    if (!Buffer.isBuffer(resource)) throw new Error('The resource must be a string, Buffer or a valid file stream.');
    return { data: resource };
  };
}

/**
 * Renders a known-good chart through the same cluster task users hit, with a stand-in interaction
 * whose editReply checks the image the way a real upload would. The task itself reports the result
 * to featureHealth (as a self-test, so one failure is enough to alert).
 */
function runChartSelfTest() {
  if (!cluster) {
    featureHealth.fail(CHART_FEATURE, { selfTest: true, detail: 'The puppeteer cluster is not running.' });
    return;
  }
  if (chartTagID > 25) chartTagID = 1;
  const probe = {
    async editReply(payload) {
      if (typeof payload === 'string') return; // an error message; the task has already reported it
      const file = payload && payload.files && payload.files[0];
      if (!file) throw new Error('Self-test: the chart reply carried no image.');
      const { data } = await resolveDiscordFile(file.attachment);
      if (!data || data.length < 10000) throw new Error(`Self-test: the chart image is only ${data ? data.length : 0} bytes.`);
    }
  };
  console.log(pc.cyan('Running chart self-test (' + CHART_SELF_TEST_QUERY + ')'));
  cluster.queue({
    message: '',
    interaction: probe,
    args: ('.tbc ' + CHART_SELF_TEST_QUERY).split(' '),
    originalQuery: CHART_SELF_TEST_QUERY,
    chartMessage: '',
    attempt: 1,
    chartID: ++chartTagID,
    selfTest: true
  });
}

// Collect and save Coin360 heatmap to cache
async function getCoin360Heatmap() {

  const grabHmap = async ({ page, data: url }) => {
    // Open the page and wait for it to load up
    const response = await page.goto(url, {waitUntil:'domcontentloaded', timeout:20000});
    if (!response?.ok()) throw new Error('Heatmap unavailable');

    // Set the view area to be captured by the screenshot
    await page.setViewport({
      width: 2900,
      height: 2010
    });

    await page.waitForNetworkIdle({ idleTime: 1000, timeout: 10000 }).catch(() => {
      // Coin360 keeps websocket activity open; continue if network idle times out.
    });

    // Wait for a large visible rendering surface (canvas/svg) instead of brittle hashed classes.
    await page.waitForFunction(() => {
      const surfaces = document.querySelectorAll('canvas, svg');
      for (const surface of surfaces) {
        const rect = surface.getBoundingClientRect();
        if (rect.width > 1000 && rect.height > 600) {
          return true;
        }
      }
      return false;
    }, { timeout: 15000 });

    // Try to dismiss optional overlays/popups if present, but never fail the fetch over this.
    const popupCloseSelectors = [
      '.pr6pBR',
      'button[aria-label="Close"]',
      'button[title="Close"]',
      '[class*="close"][role="button"]'
    ];
    for (const selector of popupCloseSelectors) {
      const closeBtn = await page.$(selector);
      if (closeBtn) {
        await closeBtn.click().catch(() => { });
        break;
      }
    }

    await sleep(2000);

    // Remove these selectors from the image (top banner)
    const itemsToRemove = ['.d26ypj'];
    for (let i = 0; i < itemsToRemove.length; i++) {
      await page.evaluate((sel) => {
        const elements = document.querySelectorAll(sel);
        for (let i = 0; i < elements.length; i++) {
          elements[i].parentNode.removeChild(elements[i]);
        }
      }, itemsToRemove[i]);
    }

    // Hide the onetrust button (id uc-privacy-button) and the popup
    await page.evaluate(() => {
      const elements = document.querySelectorAll('#uc-privacy-button');
      const moreElements = document.querySelectorAll('#usercentrics-cmp-ui');
      const allElements = [...elements, ...moreElements];
      for (let i = 0; i < allElements.length; i++) {
        allElements[i].style.display = 'none';
      }
    });

    // Take screenshot to a temp file and rename atomically so /hmap never reads a half-written PNG.
    const finalPath = 'chartscreens/generated-charts/hmap.png';
    const tempPath = finalPath + '.tmp';
    await page.screenshot({ path: tempPath });
    await fs.promises.rename(tempPath, finalPath);
    // Free up resources without closing the cluster-owned page handle.
    await page.goto('about:blank');
    console.log(pc.green('Coin360 heatmap image saved to cache!'));
  };

  // Same guard as the chart command: the cluster is null when Chromium failed to launch, and this
  // runs on a 30 minute timer, so without it every cycle throws "cluster.queue is not a function".
  if (!cluster) {
    console.log(pc.yellow('Skipping heatmap capture: the puppeteer cluster is unavailable.'));
    return;
  }

  await cluster.execute('https://coin360.com/widget/map?utm_source=embed_map', grabHmap);
}

// Convert USD price to ETH value
function convertToETHPrice(priceUSD) {
  const ethPrice = findCachedCoinById('ethereum')?.current_price;
  if (!market.validPrice(priceUSD) || !market.validPrice(ethPrice)) return null;
  return priceUSD / ethPrice;
}

// Run through new server procedure when the bot joins
function joinProcedure(/*guild*/) {
  // bail out, not using this
  return;
  // let failGC = false;
  // if (guild) {
  //   console.log(chalk.yellowBright('NEW SERVER ADDED TO THE FAMILY!! Welcome: ' + chalk.cyan(guild.name) + ' with ' + chalk.cyan(guild.memberCount) + ' users!'));
  //   if (guild.systemChannel) {
  //     guild.systemChannel.send('Hello there, thanks for adding me! Get a list of commands and their usage with `.tb help`.\n' +
  //       'If you ever need help or have suggestions, please don\'t hesitate to join the support server and chat with us! ' +
  //       ' Use `.tb stat` for the link.').catch(function () {
  //         console.log(chalk.red('Failed to send introduction message, missing message send permissions'));
  //         failGC = true;
  //       });
  //   }
  //   else {
  //     console.log(chalk.red(chalk.cyan(guild.name) + ' does not have a valid system channel.' + chalk.yellow(' No intro will be sent!')));
  //     failGC = true;
  //   }
  // }
  // // Report join status
  // if (!failGC) {
  //   console.log(chalk.green('Full introduction and join procedure executed successfully!!!'));
  // }
  // else {
  //   console.log(chalk.green('Successfully sent introduction message!'));
  // }
}

// Function to add commas to long numbers

// Function to trim decimal place digits when number is bigger than 10 (for cleaner appearance)

// Convert a passed-in USD value to BTC value and return it
function convertToBTCPrice(priceUSD) {
  const BTCPrice = findCachedCoinById('bitcoin')?.current_price;
  if (!market.validPrice(priceUSD) || !market.validPrice(BTCPrice)) return null;
  return priceUSD / BTCPrice;
}

// I do a lot of CMC calls and I'm trying to keep the bot free to use, 
// so I alternate between keys to keep using free credits and still update frequently.
function updateCmcKey(override) {

  //Get the time
  const d = new Date();
  const hour = d.getUTCHours();

  if (override) {
    selectedKey = override;
  }

  if (auto) {
    //Key assignment by time
    switch (hour) {
      case 0: case 1: selectedKey = 1; break;
      case 2: case 3: selectedKey = 2; break;
      case 4: case 5: selectedKey = 3; break;
      case 6: case 7: selectedKey = 4; break;
      case 8: case 9: selectedKey = 5; break;
      case 10: case 11: selectedKey = 6; break;
      case 12: case 13: selectedKey = 7; break;
      case 14: case 15: selectedKey = 8; break;
      case 16: case 17: selectedKey = 9; break;
      case 18: case 19: selectedKey = 10; break;
      case 20: case 21: selectedKey = 11; break;
      case 22: case 23: selectedKey = 12;
    }
  }
  // There is no client object to rebuild any more: cmcGetTickers reads selectedKey when it runs,
  // so setting it here is the whole job.
  return selectedKey;
}

// Resolves which CMC key the current rotation slot points at. selectedKey is normally 1-12 (set by
// the hourly rotation above); a longer value is treated as a literal key name, which is how the
// override parameter was always meant to select a named failover key.
function getCurrentCmcKey() {
  if (selectedKey.toString().length <= 2) {
    return keys['coinmarketcap' + selectedKey] || keys.coinmarketcapfailover;
  }
  return keys[selectedKey] || keys.coinmarketcapfailover;
}


/* ---------------------------------

  getCMCData()

  Update the cmc data array every
  8 minutes (Endpoint update rate)

 ---------------------------------- */

async function getCMCData() {
  if (!getCurrentCmcKey()) return;

  //WARNING! This will pull ALL cmc coins and cost you up to 22 credits (limit/200) on your api account for each call. This is why I alternate keys!
  const limit = devMode ? 100 : 4400;

  const cmcJSON = await cmcGetTickers(limit).catch(err => {
    console.error(pc.red('CMC request failed: ' + (err && err.message ? err.message : err)));
    return null;
  });

  // Validate before touching the live cache. Building into a temp dict and swapping on success means
  // a failed refresh keeps serving the last good snapshot instead of emptying the cache and taking
  // /cmc and /cc down with it until the next successful poll.
  if (!cmcJSON || !Array.isArray(cmcJSON.data) || cmcJSON.data.length === 0) {
    fails++;
    console.error('CMC snapshot unavailable', fails);
    return;
  }

  const nextCmcArrayDict = {};
  for (const ticker of cmcJSON.data) {
    if (ticker && ticker.symbol && !nextCmcArrayDict[ticker.symbol]) {
      nextCmcArrayDict[ticker.symbol] = ticker;
    }
  }

  if (!market.validPrice(nextCmcArrayDict.BTC?.quote?.USD?.price)) throw new Error('Incomplete market snapshot');
  cmcArrayDict = nextCmcArrayDict;
  cmcUpdatedAt = Date.now();
  fails = 0;
}


/* ---------------------------------

  getCGData()

  Update the CoinGecko data array
  every 20 minutes (as per cron job at top of file)

  Caching process takes around 10-15 minutes
  and could end up taking longer depending on API
  limited and current availability

 ---------------------------------- */

/* --------------------------------------------

  Shared config for the standard CoinGecko v3 REST API.

  A pro or demo key raises the rate limit and makes it per-key rather than
  per-IP, which is what keeps the full market pass from taking half an hour.
  Note this is deliberately NOT the same as getApiConfig() in coingecko-onchain.js:
  that one falls back to GeckoTerminal, which does not serve these endpoints.

  -------------------------------------------- */

function getCGRestConfig() {
  const proApiKey = process.env.COINGECKO_PRO_API_KEY || keys.coingeckoPro;
  if (proApiKey) {
    return { baseUrl: 'https://pro-api.coingecko.com/api/v3', headers: { 'x-cg-pro-api-key': proApiKey } };
  }
  const demoApiKey = process.env.COINGECKO_API_KEY || keys.coingecko || keys.coingeckoDemo;
  if (demoApiKey) {
    return { baseUrl: 'https://api.coingecko.com/api/v3', headers: { 'x-cg-demo-api-key': demoApiKey } };
  }
  return { baseUrl: 'https://api.coingecko.com/api/v3', headers: {} };
}

function cgHasApiKey() {
  return Object.keys(getCGRestConfig().headers).length > 0;
}

// Minimum spacing between paged CoinGecko calls, based on which tier we're on.
function cgSleepFloor() {
  return cgHasApiKey() ? 2500 : 25000;
}

// CoinGecko rejects requests without a descriptive User-Agent (HTTP 403, "Please add a descriptive
// User-Agent to your request"). This is exactly what broke every call made through the old
// coingecko-api package, which sent none. Set it explicitly rather than relying on a runtime default.
const CG_USER_AGENT = 'TsukiBot/1.0 (+https://github.com/EthyMoney/TsukiBot)';

// fetch() wrapper that applies the CoinGecko base URL, auth headers and User-Agent.
/*
  Direct replacements for the coingecko-api npm package.

  That package is from 2019 and predates CoinGecko's API keys entirely, so every call made through
  it was sent unauthenticated no matter what key was configured — meaning /cg and /convert stayed on
  the public per-IP rate limit while the cache refresh enjoyed the demo tier.

  Note these return the API response directly. The old package wrapped everything in an extra
  { success, message, code, data } envelope, which is why the call sites used to read `data.data`.
*/

/**
 * Most CoinGecko requests come through here. The coin list and on-chain lookups
 * can supply their own URL, so they call trackedProvider directly. Count attempts
 * by endpoint to show where the quota went. Only the provider can say which of
 * those attempts were billed.
 *
 * Recording is fire-and-forget through the telemetry buffer, so it adds no latency to the request.
 *
 * @param {string} path endpoint path beginning with /
 * @param {object} [init] fetch options
 * @returns {Promise<Response>}
 */
async function cgFetch(path, init = {}) {
  const apiConfig = getCGRestConfig();
  // Group by endpoint, not full URL: the query string carries coin ids and page numbers, which
  // would make every request its own unique row and the report useless.
  return trackedProvider(path.split('?')[0])(apiConfig.baseUrl + path, {
    ...init, headers: { accept: 'application/json', 'user-agent': CG_USER_AGENT, ...apiConfig.headers, ...init.headers }
  });
}

function trackedProvider(label) {
  return async (url, options) => {
    const endpoint = label === 'list' ? '/coins/list' : label;
    const startedAt = Date.now();
    const keyed = cgHasApiKey() && !String(url).includes('geckoterminal.com');
    let status = 0;
    let error;
    try {
      const response = await fetch(url, options);
      status = response.status;
      return response;
    } catch (err) {
      error = err;
      throw err;
    } finally {
      // 429 still consumes the request even though it returns nothing useful, and separating it is
      // how a rate limit becomes visible in the report instead of looking like ordinary traffic.
      const ok = status >= 200 && status < 300;
      telemetry.recordSystemEvent('coingecko-call', {
        subcommand: endpoint,
        params: { endpoint, status, keyed },
        outcome: ok ? 'ok' : (status === 429 ? 'ratelimited' : 'error'),
        errorKind: ok || !status ? null : 'HTTP ' + status,
        error,
        durationMs: Date.now() - startedAt
      });
    }
  };
}

async function cgGlobal() {
  // Global market stats move slowly and this used to be fetched per /mc invocation, so a busy
  // server could spend more credits here than on the entire market cache.
  if (cgGlobalCache.data && Date.now() - cgGlobalCache.at < CG_GLOBAL_CACHE_MS) {
    return cgGlobalCache.data;
  }
  const res = await cgFetch('/global');
  if (!res.ok) {
    throw new Error(`CoinGecko /global returned HTTP ${res.status}`);
  }
  const data = await res.json();
  cgGlobalCache = { at: Date.now(), data };
  return data;
}

/*
  Direct replacements for the cryptocompare and coinmarketcap-api npm packages.

  Both were thin single-endpoint wrappers around one GET each, and both are long unmaintained.
  Calling the endpoints ourselves removes two dependencies, puts error handling under our control,
  and lets us send the API key in a header rather than the query string.
*/

// CryptoCompare full price data. Returns the RAW block, which is what the old package handed back
// and what getPriceCC indexes into as prices[SYMBOL][CURRENCY].PRICE.
async function ccPriceFull(fromSymbols, toSymbols) {
  const params = new URLSearchParams({
    fsyms: fromSymbols.join(','),
    tsyms: toSymbols.join(',')
  });

  // Key goes in a header rather than the query string the old package used, so it stays out of
  // URLs, logs and error messages.
  const headers = { accept: 'application/json' };
  if (keys.cryptocompare) {
    headers.authorization = 'Apikey ' + keys.cryptocompare;
  }

  const res = await fetch('https://min-api.cryptocompare.com/data/pricemultifull?' + params.toString(), { headers });
  if (!res.ok) {
    throw new Error(`CryptoCompare pricemultifull returned HTTP ${res.status}`);
  }

  const body = await res.json();
  // CryptoCompare signals errors in the body with a 200 status, so this has to be checked.
  if (body.Response === 'Error') {
    throw new Error('CryptoCompare error: ' + body.Message);
  }
  return body.RAW;
}

// CoinMarketCap latest listings. Returns the parsed response, so callers read .data as before.
async function cmcGetTickers(limit) {
  const apiKey = getCurrentCmcKey();
  const params = new URLSearchParams({ limit: String(limit) });

  const res = await fetch('https://pro-api.coinmarketcap.com/v1/cryptocurrency/listings/latest?' + params.toString(), {
    headers: { accept: 'application/json', 'X-CMC_PRO_API_KEY': apiKey }
  });

  // CMC returns its error detail in the body, which is more useful than the bare status.
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = body && body.status && body.status.error_message ? body.status.error_message : res.statusText;
    throw new Error(`CoinMarketCap listings returned HTTP ${res.status}: ${detail}`);
  }
  return body;
}

// Load CG cache from file if it exists (for instant startup)
function loadCGCacheFromFile() {
  try {
    if (fs.existsSync('./common/cgCache.json')) {
      const cacheData = JSON.parse(fs.readFileSync('./common/cgCache.json', 'utf8'));
      if (!Array.isArray(cacheData?.data) || !cacheData.data.length) throw new SyntaxError('Malformed snapshot');
      {
        if (!cacheData.timestamp || cacheData.timestamp > Date.now() || Date.now()-cacheData.timestamp > maxQuoteAge) return false;
        market.validateSnapshot(cacheData.data, 0, CG_MAX_PAGES, maxQuoteAge, Date.now(), cacheData.timestamp);
        cacheUpdatedAt = cacheData.timestamp;
        refreshIndex();
        cgArrayDictParsed = [...cacheData.data];
        console.log(pc.greenBright('Loaded CoinGecko cache from file (' + cacheData.data.length + ' coins). Commands are available immediately!'));
        console.log(pc.cyan('Cache last updated: ' + new Date(cacheData.timestamp).toLocaleString()));
        return true;
      }
    }
  } catch (err) {
    if (err instanceof SyntaxError) {
      try { fs.renameSync('./common/cgCache.json', './common/cgCache.json.bad-' + Date.now()); }
      catch { /* A read-only cache can still be rebuilt in memory. */ }
    }
    console.warn('Could not load market snapshot', err.name);
  }
  return false;
}

// Save CG cache to file for next startup.
// Written to a temp file and renamed, because rename is atomic on the same volume: a crash
// mid-write can then never leave a truncated cgCache.json that fails to parse on next boot.
async function saveCGCacheToFile() {
  const finalPath = './common/cgCache.json';
  const tempPath = finalPath + '.tmp';
  try {
    const cacheData = {
      timestamp: Date.now(),
      data: cgArrayDictParsed
    };
    await fs.promises.writeFile(tempPath, JSON.stringify(cacheData));
    await fs.promises.rename(tempPath, finalPath);
    console.log(pc.greenBright('CoinGecko cache saved to file for next startup.'));
  } catch (err) {
    console.log(pc.red('Error saving CG cache to file: ' + err.message));
    try {
      await fs.promises.unlink(tempPath);
    } catch {
      // no temp file to clean up, nothing to do
    }
  }
}

async function getCGData(status) {

  // if in dev mode, pre-fill the cache with a few coins and fake prices
  if (devMode) {
    cgArrayDictParsed = [];
    cgArrayDictParsed.push({
      'id': 'bitcoin',
      'symbol': 'btc',
      'name': 'Bitcoin',
      'image': 'https://assets.coingecko.com/coins/images/1/large/bitcoin.png?1547033579',
      'current_price': 10000,
      'market_cap': 100000000,
      'market_cap_rank': 1,
      'total_volume': 100000000,
      'high_24h': 10000,
      'low_24h': 10000,
      'price_change_24h': 0,
      'price_change_percentage_24h': 0,
      'market_cap_change_24h': 0,
      'market_cap_change_percentage_24h': 0,
      'circulating_supply': 10000000,
      'total_supply': 10000000,
      'ath': 10000,
      'ath_change_percentage': 0,
      'ath_date': '2021-01-01T00:00:00.000Z',
      'roi': null,
      'last_updated': '2021-01-01T00:00:00.000Z'
    });
    cgArrayDictParsed.push({
      'id': 'ethereum',
      'symbol': 'eth',
      'name': 'Ethereum',
      'image': 'https://assets.coingecko.com/coins/images/279/large/ethereum.png?1595348880',
      'current_price': 1000,
      'market_cap': 100000000,
      'market_cap_rank': 2,
      'total_volume': 100000000,
      'high_24h': 1000,
      'low_24h': 1000,
      'price_change_24h': 0,
      'price_change_percentage_24h': 0,
      'market_cap_change_24h': 0,
      'market_cap_change_percentage_24h': 0,
      'circulating_supply': 10000000,
      'total_supply': 10000000,
      'ath': 1000,
      'ath_change_percentage': 0,
      'ath_date': '2021-01-01T00:00:00.000Z',
      'roi': null,
      'last_updated': '2021-01-01T00:00:00.000Z'
    });
    cacheUpdatedAt = Date.now();
    cgArrayDictParsed.forEach(c => { c.last_updated = new Date().toISOString(); });
    refreshIndex();
    cacheUpdateRunning = false;
    return;
  }

  // Only one pass may be in flight at a time. A full keyless pass can run longer than the 30 minute
  // cron interval, so without this the next tick would start a second concurrent crawl against the
  // same rate-limit budget. This is deliberately separate from cacheUpdateRunning (the startup gate
  // that makes commands reply "still starting up"): conflating the two is what used to wedge the bot
  // permanently when a pass failed.
  if (cgUpdateInProgress) {
    console.log(pc.yellow('CoinGecko cache update already in progress, skipping this run.'));
    return;
  }
  cgUpdateInProgress = true;
  try {
    await runCGDataPass(status);
  }
  catch (err) {
    console.error(pc.red('CoinGecko cache update failed: ' + (err && err.message ? err.message : err)));
    scheduleCGRetry();
  }
  finally {
    cgUpdateInProgress = false;
  }
}

// Retry a failed pass on its own timer rather than waiting out the full cron interval. Without this,
// a first-run failure would leave every CG-backed command gated until the next scheduled tick.
function scheduleCGRetry() {
  if (cgRetryScheduled || devMode) return;
  cgRetryScheduled = true;
  const retryDelay = 60000;
  console.log(pc.yellow(`Retrying CoinGecko cache update in ${retryDelay / 1000}s.`));
  setTimeout(() => {
    cgRetryScheduled = false;
    getCGData(cacheUpdateRunning ? 'firstrun' : 'background').catch(err => {
      console.error(pc.red('CoinGecko retry failed: ' + err.message));
    });
  }, retryDelay).unref();
}

async function runCGDataPass(status) {

  if (status == 'firstrun' || cgArrayDictParsed.length == 0) {
    console.log(pc.yellowBright('Initializing CoinGecko data cache...\n' +
      pc.cyan(' ▶ This could take up to several minutes, hang in there. CoinGecko commands will be unavailable until this is complete.')));
  }
  else if (status == 'background') {
    console.log(pc.cyan('Updating CoinGecko cache in background...'));
  }

  let page = 1;
  let lastResSize;
  let coinDataJsonArr = [];
  let progressPercentage = 0;
  const startTime = Date.now();

  const isFirstRun = (status == 'firstrun' || cgArrayDictParsed.length == 0);

  // Progress is measured against the page cap. This used to call /coins/list purely to compute a
  // percentage, which cost a credit on every pass for a cosmetic number.

  // query for sets of 250 until we got them all
  do {
    // Retry the current page rather than discarding every page fetched so far. Aborting the whole
    // pass on one bad response is what used to make the cache silently go stale for hours.
    let data = null;
    for (let attempt = 1; attempt <= CG_PAGE_ATTEMPTS && data == null; attempt++) {
      let res;
      try {
        res = await cgFetch(`/coins/markets?vs_currency=usd&per_page=250&page=${page}&order=market_cap_desc&price_change_percentage=1h,24h,7d,14d,30d,1y`);
        if (res.ok) {
          data = await res.json();
          break;
        }
      }
      catch (err) {
        console.log(pc.red(`CG network/parse error on page ${page} (attempt ${attempt}/${CG_PAGE_ATTEMPTS}): ${err.message}`));
        await sleep(globalCGSleepTimeout);
        continue;
      }

      console.log(pc.red('CG update error at page: ' + page + ', status: ') + res.status + pc.red(` (attempt ${attempt}/${CG_PAGE_ATTEMPTS})`));
      if (res.status == 429) {
        // Honor Retry-After when the API sends it, and ratchet the between-page sleep up a little so
        // the rest of this pass is gentler. The ratchet is capped and decays again after a clean pass.
        const retryAfterSeconds = Number(res.headers.get('retry-after'));
        const backoff = (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0)
          ? retryAfterSeconds * 1000
          : globalCGSleepTimeout;
        globalCGSleepTimeout = Math.min(globalCGSleepTimeout + 1000, CG_SLEEP_CAP);
        console.log(pc.yellow(`Rate limited. Waiting ${Math.round(backoff / 1000)}s then retrying page ${page}. Page spacing is now ${globalCGSleepTimeout}ms.`));
        await sleep(backoff);
        continue;
      }
      await sleep(globalCGSleepTimeout);
    }

    if (data == null) {
      throw new Error(`CoinGecko did not return page ${page} after ${CG_PAGE_ATTEMPTS} attempts.`);
    }

    if (!Array.isArray(data) || (!data.length && page === 1)) throw new Error('No valid market data');
    for (const coin of data) {
      coinDataJsonArr.push({ ...coin, fetchedAt: Date.now() });
    }
    page++;
    lastResSize = data.length;

    // progress report for first run (only show if no cache was loaded)
    if (isFirstRun) {
      progressPercentage = Math.min(100, Math.round(((page - 1) / CG_MAX_PAGES) * 100));
      console.log(pc.blueBright(` ▶ ${progressPercentage}%`));
      startupProgress = Math.round(progressPercentage); // update global
    }

    if (progressPercentage < 100 && page <= CG_MAX_PAGES) {
      await sleep(globalCGSleepTimeout); //wait to make next query (CoinGecko is touchy with rate limits)
    }
    // Stop at the page cap rather than walking all ~16,000 listed coins. A full sweep was 65 pages
    // every 30 minutes, which is roughly ten times a demo key's entire monthly allowance. Coins
    // past the cap are still reachable: resolveCoinLive fetches one on demand for a single credit.
  } while (lastResSize == 250 && page <= CG_MAX_PAGES);

  // A clean pass earns back some of the ratchet, so one rate-limited day doesn't slow the bot forever.
  globalCGSleepTimeout = Math.max(cgSleepFloor(), globalCGSleepTimeout - 1000);


  // sort by MC rank ascending order with nulls placed at the end
  // Validate all the pages before publishing any of them. A partial refresh must not
  // replace the last good set of quotes that the portfolio and alert code depend on.
  market.validateSnapshot(coinDataJsonArr,cgArrayDictParsed.length,CG_MAX_PAGES,maxQuoteAge);
  let marketDataFiltered = coinDataJsonArr.sort(function (a, b) {
    return (b.market_cap_rank != null) - (a.market_cap_rank != null) || a.market_cap_rank - b.market_cap_rank;
  });

  // update global
  cacheUpdatedAt = Date.now();
  refreshIndex();
  cgArrayDictParsed = [...marketDataFiltered];

  if (cacheUpdateRunning) {
    console.log(pc.greenBright(' ▶ 100%\n' + 'CoinGecko data cache initialization complete. Commands are now active.'));
    cacheUpdateRunning = false;
    startupProgress = null;
  }

  const runTime = Date.now() - startTime;
  let milliseconds = parseInt((runTime % 1000));
  let seconds = parseInt((runTime / 1000) % 60);
  let minutes = parseInt((runTime / (1000 * 60)) % 60);
  let hours = parseInt((runTime / (1000 * 60 * 60)) % 24);
  hours = (hours < 10) ? '0' + hours : hours;
  minutes = (minutes < 10) ? '0' + minutes : minutes;
  seconds = (seconds < 10) ? '0' + seconds : seconds;

  console.log('Update completed in', hours + ':' + minutes + ':' + seconds + '.' + milliseconds);

  // Save the cache to file for next startup
  await saveCGCacheToFile();
}


// This function queries and updates the local cache of fiat exchange rates (for the convert command)
async function updateExchangeRates() {
  if (!keys['openexchangerates.org']) return;
  const res = await fetch(`https://openexchangerates.org/api/latest.json?app_id=${keys['openexchangerates.org']}&base=USD`);
  if (res.ok) {
    const apiRes = await res.json();
    forexRates = { ...apiRes.rates, USD: 1 };
    if (Object.keys(forexRates).length > 0) {
      console.log(pc.green(Object.keys(forexRates).length + ' fiat exchange rates updated!'));
    }
  }
  else {
    console.log(pc.red('Issue fetching exchange rates: ' + res.status));
    return;
  }
}


/* ---------------------------------

  updateCoins()

  Update known existing CMC/CG coins

 ---------------------------------- */

async function updateCoins() {
  // Await the refresh before rebuilding the index. Reading the file first meant the bot
  // used the previous run's contents and newly listed coins stayed unknown for an extra cycle.
  // Pass the key config through so this call gets the same rate limit as the rest of the refresh.
  const updated = await reloaderCG.update(getCGRestConfig(), trackedProvider('list'), './common/coinsCG.json');
  if (!updated) {
    console.log(pc.yellow('Coin list refresh failed, keeping the previously known coins.'));
    return;
  }
  // Re-read the new set of coins
  try {
    cgCoinList = JSON.parse(await fs.promises.readFile('./common/coinsCG.json', 'utf8'));
    refreshIndex();
  } catch (err) {
    console.log(pc.yellow('Could not reload the full coin list: ' + err.message));
  }
  console.log(pc.green(pc.bold('Reloaded known coins')));
}


/* ---------------------------------

  initializeFiles()

  Reads and checks all files needed for operation

 ---------------------------------- */

function initializeFiles() {

  // Output directory for the cached heatmap image. It is gitignored, so a fresh clone does not
  // have it and every heatmap capture failed with ENOENT until someone created it by hand.
  fs.mkdirSync('./chartscreens/generated-charts', { recursive: true });
  fs.mkdirSync('./common', { recursive:true });
  function json(file, fallback, derived = false) {
    if (!fs.existsSync(file)) return fallback;
    try { return JSON.parse(fs.readFileSync(file,'utf8')); }
    catch (err) {
      if (derived && err instanceof SyntaxError) {
        try { fs.renameSync(file,file+'.bad-'+Date.now()); }
        catch { console.warn('Could not quarantine a damaged cache file.'); }
        return fallback;
      }
      if (err instanceof SyntaxError) throw new Error('Invalid JSON: ' + file, { cause: err });
      throw new Error('Could not read ' + file + ': ' + (err?.code || err?.message || err), { cause: err });
    }
  }
  // Full coin list, for resolving anything the market cache does not pre-load.
  cgCoinList = json('./common/coinsCG.json', [], true);
  cgCoinList = Array.isArray(cgCoinList) ? cgCoinList.filter(c => c?.id && c.symbol && c.name) : [];
  // server tags from the old JSON file, imported once by prepareStorage
  tagsJSON = devMode ? {tags:[]} : json('tags.json',{tags:[]});
  //api keys
  const keysPath = process.env.TSUKIBOT_KEYS_FILE || './common/keys.api';
  if (process.env.TSUKIBOT_KEYS_FILE && !fs.existsSync(keysPath)) {
    console.warn(pc.yellow('Warning: TSUKIBOT_KEYS_FILE points to a missing file: ' + keysPath));
  }
  keys = json(keysPath, {});

  applyEnvironmentOverrides();
  validateRequiredKeys();
}

/* ---------------------------------

  Configuration overrides and validation.

  Environment variables win over keys.api, which is what makes the bot deployable in Docker or CI
  without baking a secrets file into an image. Validation happens once at startup so a missing key
  is a clear fatal message rather than a confusing failure deep inside a command hours later.

 ---------------------------------- */

// Note: these tables live inside their functions rather than at module scope because
// initializeFiles() is called near the top of this file, long before a module-level `const`
// down here would be initialized.

function applyEnvironmentOverrides() {
  const envKeyOverrides = {
    TSUKIBOT_TOKEN: 'token',
    TSUKIBOT_DEV_TOKEN: 'devToken',
    TSUKIBOT_DB_PASSWORD: 'tsukibot',
    TSUKIBOT_DB_ADDRESS: 'dbAddress',
    ETHERSCAN_API_KEY: 'etherscan',
    INFURA_API_KEY: 'infura',
    FINNHUB_API_KEY: 'finnhub',
    CRYPTOCOMPARE_API_KEY: 'cryptocompare',
    COINALYZE_API_KEY: 'coinalyze',
    OPENEXCHANGERATES_APP_ID: 'openexchangerates.org',
    COINGECKO_API_KEY: 'coingecko',
    COINGECKO_PRO_API_KEY: 'coingeckoPro'
  };

  for (const [envName, keyName] of Object.entries(envKeyOverrides)) {
    if (process.env[envName]) {
      keys[keyName] = process.env[envName];
    }
  }
}

function validateRequiredKeys() {
  // Only keys without which the bot cannot start at all. Feature-specific keys (translate,
  // coinalyze, top.gg) are deliberately not required: those commands degrade gracefully.
  const requiredKeys = [devMode ? 'devToken' : 'token', 'tsukibot', 'dbAddress'];
  const missing = requiredKeys.filter(keyName => !keys[keyName]);
  if (missing.length > 0) {
    console.log(pc.red(pc.bold('FATAL: required configuration is missing: ' + missing.join(', '))));
    console.log(pc.blue('Set these in common/keys.api, or supply them as environment variables (see applyEnvironmentOverrides in main.js).'));
    process.exit(1);
  }
}

/* ---------------------------------

  chartServer()

  Starts a server to show TradingView chart widgets
  at http://localhost:${port}

    e.g. http://localhost:8080/ethbtc?query=sma,ema,macd,log,wide

    ---------------------------------- */

/* --------------------------------------------

    Portfolio chart rendering.

    The page is served from the same loopback-only express server the TradingView charts use, and
    screenshotted by the same puppeteer cluster. Payloads are held in memory and referenced by a
    random id rather than passed through the URL: portfolio data is both too large for a query
    string and not something to put in a URL at all.

  -------------------------------------------- */

const portfolioChartPayloads = new Map();
const PORTFOLIO_CHART_TTL_MS = 60000;

function stashPortfolioChart(payload) {
  const id = crypto.randomBytes(16).toString('hex');
  portfolioChartPayloads.set(id, { payload, expiresAt: Date.now() + PORTFOLIO_CHART_TTL_MS });

  // Opportunistic sweep, so a render that never happens can't leak the entry.
  for (const [key, entry] of portfolioChartPayloads) {
    if (entry.expiresAt < Date.now()) portfolioChartPayloads.delete(key);
  }
  return id;
}

// Slice colours, reused between the donut and its legend.
const PORTFOLIO_SLICE_COLORS = ['#9d8dff', '#2ee08a', '#ffb638', '#ff5a76', '#5ad1ff', '#c78dff', '#8dffd1', '#ff9d5a'];

function buildPortfolioChartHtml(data) {
  const { slices, timeframes, totalLabel } = data;

  // Discord displays an embed image inside roughly a 400x300 box, constrained on BOTH axes.
  // A portrait card is therefore limited by height, and its displayed width shrinks — which is
  // why the earlier taller layouts all ended up scaled to about 0.44x however wide they were.
  // A 4:3 card fills the box exactly, and keeping the source small means less downscaling:
  // 520x390 displays at 400x300, a scale of 0.77x.
  const CARD_WIDTH = 520;
  const CARD_HEIGHT = 390;

  const radius = 46;
  const strokeWidth = 22;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const donutSegments = slices.map((slice, index) => {
    const length = (slice.share / 100) * circumference;
    const seg = `<circle cx="70" cy="70" r="${radius}" fill="none" stroke="${PORTFOLIO_SLICE_COLORS[index % PORTFOLIO_SLICE_COLORS.length]}" ` +
      `stroke-width="${strokeWidth}" stroke-dasharray="${length.toFixed(2)} ${(circumference - length).toFixed(2)}" ` +
      `stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 70 70)" />`;
    offset += length;
    return seg;
  }).join('');

  // The card has a fixed height, so the legend is capped and the remainder summarised rather
  // than allowed to overflow the panel.
  const LEGEND_ROWS = 5;
  const visible = slices.slice(0, LEGEND_ROWS);
  const remainder = slices.slice(LEGEND_ROWS);
  const legendRows = visible.map((slice, index) => `
    <div class="legend-row">
      <span class="dot" style="background:${PORTFOLIO_SLICE_COLORS[index % PORTFOLIO_SLICE_COLORS.length]}"></span>
      <span class="sym">${slice.symbol.replace(/[<>&"']/g, '')}</span>
      <span class="share">${slice.share.toFixed(1)}%</span>
    </div>`).join('') + (remainder.length
    ? `<div class="legend-row more">+${remainder.length} more (${remainder.reduce((sum, s) => sum + s.share, 0).toFixed(1)}%)</div>`
    : '');

  // The 24h move is the headline: it is what someone glancing at the card wants to know.
  const headline = timeframes.find(t => t.label === '24h') || timeframes[0];
  const headlinePositive = !headline || headline.percent >= 0;
  const headlineHtml = headline
    ? `<div class="delta ${headlinePositive ? 'pos' : 'neg'}">` +
      `${headlinePositive ? '▲' : '▼'} ${headlinePositive ? '+' : ''}${headline.percent.toFixed(2)}%` +
      `<span class="delta-amt">${headline.amount >= 0 ? '+' : '-'}${headline.amountLabel}</span>` +
      `<span class="delta-tf">${headline.label}</span></div>`
    : '';

  const maxMagnitude = Math.max(1, ...timeframes.map(t => Math.abs(t.percent)));
  const barRows = timeframes.map(t => {
    const width = Math.max(2, (Math.abs(t.percent) / maxMagnitude) * 47);
    const positive = t.percent >= 0;
    return `
      <div class="bar-row">
        <span class="bar-label">${t.label}</span>
        <div class="bar-track">
          <div class="bar-centre"></div>
          <div class="bar-fill ${positive ? 'pos' : 'neg'}" style="width:${width.toFixed(2)}%; ${positive ? 'left:50%' : 'right:50%'}"></div>
        </div>
        <span class="bar-val ${positive ? 'pos' : 'neg'}">${positive ? '+' : ''}${t.percent.toFixed(2)}%</span>
      </div>`;
  }).join('');

  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: ${CARD_WIDTH}px; height: ${CARD_HEIGHT}px; overflow: hidden; background: #1a1c22;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif; color: #e9ecf7;
    padding: 16px 18px 18px; display: flex; flex-direction: column;
  }
  .hero { text-align: center; flex: 0 0 auto; }
  .hero .cap { font-size: 12px; letter-spacing: .18em; text-transform: uppercase; color: #8b93ab; font-weight: 600; }
  .hero .total { font-size: 46px; font-weight: 800; letter-spacing: -0.03em; line-height: 1.05; margin-top: 3px; }
  .delta {
    display: inline-flex; align-items: baseline; gap: 9px; margin-top: 8px;
    font-size: 21px; font-weight: 700; padding: 5px 14px; border-radius: 999px;
  }
  .delta.pos { background: rgba(46,224,138,.13); }
  .delta.neg { background: rgba(255,90,118,.13); }
  .delta-amt { font-size: 17px; font-weight: 600; opacity: .85; }
  .delta-tf { font-size: 12px; font-weight: 600; color: #8b93ab; letter-spacing: .1em; text-transform: uppercase; }
  .panels { display: flex; gap: 14px; margin-top: 14px; flex: 1; min-height: 0; }
  .panel {
    background: #22252e; border: 1px solid #30343f; border-radius: 13px; padding: 13px 15px;
    flex: 1; min-width: 0; display: flex; flex-direction: column;
  }
  h2 { font-size: 11px; letter-spacing: .16em; text-transform: uppercase; color: #8b93ab; font-weight: 600; margin-bottom: 10px; }
  .alloc { display: flex; align-items: center; gap: 10px; flex: 1; min-height: 0; }
  .donut-wrap { width: 98px; height: 98px; flex: 0 0 auto; }
  .legend { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
  .legend-row { display: flex; align-items: center; gap: 6px; font-size: 13px; white-space: nowrap; }
  .legend-row.more { color: #8b93ab; font-size: 12px; padding-left: 1px; }
  .dot { width: 9px; height: 9px; border-radius: 2px; flex: 0 0 auto; }
  .sym { font-weight: 650; flex: 0 0 auto; }
  .share { color: #8b93ab; margin-left: auto; font-variant-numeric: tabular-nums; }
  .bars { flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 12px; }
  .bar-row { display: flex; align-items: center; gap: 10px; }
  .bar-label { width: 30px; font-size: 15px; color: #8b93ab; font-weight: 650; flex: 0 0 auto; }
  .bar-track { flex: 1; height: 20px; background: #1a1c22; border-radius: 6px; position: relative; overflow: hidden; min-width: 0; }
  .bar-centre { position: absolute; left: 50%; top: 0; bottom: 0; width: 1px; background: #3a3f4d; }
  .bar-fill { position: absolute; top: 4px; bottom: 4px; border-radius: 4px; }
  .bar-fill.pos { background: linear-gradient(90deg, #2ee08a88, #2ee08a); }
  .bar-fill.neg { background: linear-gradient(270deg, #ff5a7688, #ff5a76); }
  .bar-val { width: 66px; text-align: right; font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; flex: 0 0 auto; }
  .pos { color: #2ee08a; } .neg { color: #ff5a76; }
</style></head><body>
  <div class="hero">
    <div class="cap">${data.valueLabel || 'Portfolio value'}</div>
    <div class="total">${totalLabel}</div>
    ${headlineHtml}
  </div>
  <div class="panels">
    <div class="panel">
      <h2>Allocation</h2>
      <div class="alloc">
        <div class="donut-wrap"><svg width="98" height="98" viewBox="0 0 140 140">${donutSegments}</svg></div>
        <div class="legend">${legendRows}</div>
      </div>
    </div>
    <div class="panel">
      <h2>Performance</h2>
      <div class="bars">${barRows}</div>
    </div>
  </div>
</body></html>`;
}

function chartServer() {
  const port = devMode ? 8086 : 8080;
  app.use(express.static(dir));

  // Registered before the single-segment /:ticker route for clarity. Only serves ids that are
  // already in memory, so there is nothing user-controlled reaching the page.
  app.get('/portfolio/:id', function (req, res) {
    const entry = portfolioChartPayloads.get(req.params.id);
    if (!entry || entry.expiresAt < Date.now()) {
      portfolioChartPayloads.delete(req.params.id);
      res.status(404).type('text/plain').send('Chart data expired.');
      return;
    }
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    res.type('text/html').send(buildPortfolioChartHtml(entry.payload));
  });

  app.get('/:ticker', function (req, res) {
    // The ticker lands inside an inline <script> below, and it originates from user input to /c.
    // Anything outside this character set is rejected outright rather than escaped, because a
    // TradingView symbol never needs more than this (e.g. "BINANCE:BTCUSDT", "BTC_USD.P").
    const ticker = req.params.ticker;
    if (!/^[A-Za-z0-9:._-]{1,32}$/.test(ticker)) {
      res.status(400).type('text/plain').send('Invalid ticker symbol.');
      return;
    }

    let query = [];
    if (req.query.query) {
      const rawQuery = Array.isArray(req.query.query) ? req.query.query.join(',') : String(req.query.query);
      query = rawQuery.split(',');
    }

    const intervalKeys = CHART_INTERVAL_KEYS;
    const intervalMap = CHART_INTERVAL_MAP;
    const studiesKeys = ['bb', 'bbr', 'bbw', 'crsi', 'ichi', 'ichimoku', 'macd', 'ma', 'ema', 'dema', 'tema', 'moonphase', 'pphl',
      'pivotshl', 'rsi', 'stoch', 'stochrsi', 'williamr'];
    const studiesMap = {
      'bb': 'BB@tv-basicstudies',
      'bbr': 'BollingerBandsR@tv-basicstudies',
      'bbw': 'BollingerBandsWidth@tv-basicstudies',
      'crsi': 'CRSI@tv-basicstudies',
      'ichi': 'IchimokuCloud@tv-basicstudies',
      'ichimoku': 'IchimokuCloud@tv-basicstudies',
      'macd': 'MACD@tv-basicstudies',
      'ma': 'MASimple@tv-basicstudies',
      'ema': 'MAExp@tv-basicstudies',
      'dema': 'DoubleEMA@tv-basicstudies',
      'tema': 'TripleEMA@tv-basicstudies',
      'moonphase': 'MoonPhases@tv-basicstudies',
      'pphl': 'PivotPointsHighLow@tv-basicstudies',
      'pivotshl': 'PivotPointsHighLow@tv-basicstudies',
      'rsi': 'RSI@tv-basicstudies',
      'stoch': 'Stochastic@tv-basicstudies',
      'stochrsi': 'StochasticRSI@tv-basicstudies',
      'williamr': 'WilliamR@tv-basicstudies'
    };

    let intervalKey = '1h';
    let selectedStudies = [];

    // Tokens that are studies or display flags, never intervals. The suffix-trimming fallbacks
    // below would otherwise match some of them by accident: "ma" (moving average) trims to "m"
    // and "moro" (light theme) trims to "mo", both of which are the monthly interval, so those
    // two options silently rendered a monthly chart.
    const nonIntervalKeys = new Set([...studiesKeys, 'wide', 'moro', 'light', 'bera', 'blul', 'crab', 'mmsoy', 'log']);

    query.forEach(i => {
      if (intervalKeys.indexOf(i) >= 0) {
        intervalKey = i;
      }
      else if (!nonIntervalKeys.has(i)) {
        // checking if the user put something like "4hr" instead of just "4h"
        if (intervalKeys.indexOf(i.substring(0, i.length - 1)) >= 0) {
          intervalKey = i.substring(0, i.length - 1);
        }
        // checking if the user put something like "5min" instead of just "5m" or "5"
        else if (intervalKeys.indexOf(i.substring(0, i.length - 2)) >= 0) {
          intervalKey = i.substring(0, i.length - 2);
        }
      }
      if (studiesKeys.indexOf(i) >= 0) {
        selectedStudies.push('"' + studiesMap[i] + '"');
      }
    });

    res.type('text/html');
    res.write(`<!doctype html><html><head><meta charset="utf-8"></head><body>
    <div id="ccchart-container" style="width:${query.includes('wide') ? '1280' : '720'}px; height: 600px; position:relative; top:-50px; left:-10px;">
      <!-- TradingView Widget BEGIN -->
      <div class="tradingview-widget-container">
        <div id="tradingview_bc0b0"></div>
        <script type="text/javascript" src="https://s3.tradingview.com/tv.js"></script>
        <script type="text/javascript">
          new TradingView.widget(
          {
            "width": ${query.includes('wide') ? '1280' : '720'},
          "height": 600,
          "symbol": ${JSON.stringify(ticker)},
          "interval": "${intervalMap[intervalKey]}",
          "timezone": "Etc/UTC",
          "theme": "${query.includes('moro') || query.includes('light') ? 'light' : 'dark'}",
          "style": "1",
          "locale": "en",
          "toolbar_bg": "#f1f3f6",
          "enable_publishing": false,
          "allow_symbol_change": true,
          "studies": [
          ${selectedStudies.join(',')}
          ],
          "container_id": "tradingview_bc0b0"
      }
          );
        </script>
      </div>
      <!-- TradingView Widget END -->
      <div id="tsukilogo" style="background: url('tsukilogo.png'); background-size:35px; height:35px; width:35px; position:absolute; bottom:44px; left:50px;"></div>
      <div id="bera1" style="background: url('bera1.png'); background-size:144px; height:235px; width:144px; position:absolute; bottom:0px; left:0px; display:${query.includes('bera') ? 'block' : 'none'};"></div>
      <div id="bera2" style="background: url('bera2.png'); background-size:107px; height:267px; width:107px; position:absolute; bottom:0px; right:0px; display:${query.includes('bera') ? 'block' : 'none'};"></div>
      <div id="blul1" style="background: url('blul1.png'); background-size:144px; height:235px; width:144px; position:absolute; bottom:0px; left:0px; display:${query.includes('blul') ? 'block' : 'none'};"></div>
      <div id="blul2" style="background: url('blul2.png'); background-size:107px; height:267px; width:107px; position:absolute; bottom:0px; right:0px; display:${query.includes('blul') ? 'block' : 'none'};"></div>
      <div id="crab0" style="background: url('crab0.png'); background-size:${query.includes('wide') ? '1280' : '720'}px 600px; height:100%; width:100%; position:absolute; bottom:0px; opacity:30%; display:${query.includes('crab') ? 'block' : 'none'};"></div>
      <div id="crab1" style="background: url('crab1.png'); background-size:125px; height:117px; width:126px; position:absolute; bottom:0px; left:30%; display:${query.includes('crab') ? 'block' : 'none'};"></div>
      <div id="crab2" style="background: url('crab2.png'); background-size:346px; height:206px; width:345px; position:absolute; bottom:15%; left:50%; transform:translate(-50%, -50%); display:${query.includes('crab') ? 'block' : 'none'};"></div>
      <div id="crab3" style="background: url('crab3.png'); background-size:95px; height:109px; width:93px; position:absolute; bottom:0px; right:30%; display:${query.includes('crab') ? 'block' : 'none'};"></div>
      <div id="cryptosoy1" style="background: url('cryptosoy1.png'); background-size:160px; height:263px; width:160px; position:absolute; bottom:0px; left:0px; display:${query.includes('mmsoy') ? 'block' : 'none'};"></div>
      <div id="cryptosoy2" style="background: url('cryptosoy2.png'); background-size:130px; height:318px; width:130px; position:absolute; bottom:-5px; right:0px; display:${query.includes('mmsoy') ? 'block' : 'none'};"></div>
    </div></body></html>`);
    res.end();
  });
  // Bound to loopback on purpose: this server exists only so the bot's own Puppeteer pages can load
  // the TradingView widget. Omitting the host makes Node listen on 0.0.0.0, which exposed it to
  // anyone who could reach the box.
  chartServerInstance = app.listen(port, '127.0.0.1', () => {
    console.log(`Chart server listening at http://127.0.0.1:${port}`);
  });
  chartServerInstance?.on?.('error', (err) => {
    console.error(pc.red('Chart server failed: ' + (err?.message || err)));
  });
}

// Error event logging
client.on('error', (err) => {
  console.log(pc.red(pc.bold('General bot client Error. ' + pc.cyan('(Likely a connection interruption, check network connection) Here is the details:'))));
  console.error(redactSecrets(err?.stack || err?.message || String(err), secretValues()));
});

// Telemetry lives in a memory buffer between flushes, so a restart would otherwise lose the last
// few seconds of activity. pm2 sends SIGINT on restart and SIGTERM on stop; both drain the buffer
// and close open handles before exiting. The timeout is the point: a database that is refusing
// writes must not turn a restart into a hang, so shutdown gets a bounded window and exits anyway.
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (shuttingDown) return; // a second Ctrl-C should not start a second drain
    shuttingDown = true;
    console.log(pc.yellow(`\nReceived ${signal}, shutting down cleanly...`));
    try {
      await Promise.race([
        (async () => {
          await schedule.gracefulShutdown?.().catch(() => {});
          await usageDashboard.stop().catch(() => {});
          chartServerInstance?.close?.();
          apiServerInstance?.close?.();
          await cluster?.close?.().catch(() => {});
          client.destroy?.();
          const written = await telemetry.shutdown().catch(() => 0);
          console.log(pc.green(`Telemetry flushed (${written} events written).`));
          await dbPool.end().catch(() => {});
        })(),
        new Promise(resolve => setTimeout(() => {
          console.log(pc.yellow('Shutdown timed out, exiting anyway.'));
          resolve();
        }, 4000).unref())
      ]);
    }
    catch (err) {
      console.log(pc.red('Shutdown failed: ' + pc.cyan(err && err.message)));
    }
    process.exit(0);
  });
}

process.on('unhandledRejection', err => {
  // If the error is a chromium restart failure from within puppeteer, we will restart the whole bot process because puppeteer will stop working if we don't.
  // This is really rare to happen, but if it does, this will keep the bot working normally without manual intervention.
  // String(err) rather than err.toString(): a rejection with a null/undefined reason would
  // otherwise throw inside the handler that is meant to be the last line of defence.
  if (String(err).includes('Unable to restart chrome.')) {
    console.log(pc.yellowBright('CHROMIUM RESTART FAILURE DETECTED!  RESTARTING BOT PROCESS TO FIX...'));
    process.kill(process.pid, 'SIGTERM'); //graceful exit, then pm2 will detect this and restart again
    return; // without this we asked the process to exit and then carried on logging as if it were survivable
  }
  // A reply Discord refused (outage, expired interaction) is not a bot bug. One line is enough.
  const replyFailure = describeReplyFailure(err);
  if (replyFailure) {
    console.error(pc.yellow('Discord did not accept an interaction reply: ' + redactSecrets(replyFailure, secretValues())));
    return;
  }
  console.error(pc.redBright('----------------------------------UNHANDLED REJECTION DETECTED----------------------------------'));
  console.error(redactSecrets(err?.stack || err?.message || String(err), secretValues()));
  console.error(pc.redBright('------------------------------------------------------------------------------------------------'));
});

apiApp.get('/coin/:ticker', (req, res) => {
  const { ticker } = req.params;
  const coin = cgArrayDictParsed.find(coin => coin.symbol.toUpperCase() === ticker.toUpperCase());
  if (coin) {
    res.json(coin);
  } else {
    res.status(404).send('Coin not found');
  }
});

const ip = '127.0.0.1';
if (!devMode) {
  // Loopback only. This API has no authentication, so it must not be reachable off the host.
  apiServerInstance = apiApp.listen(apiAppPort, ip, () => {
    console.log(`Prices API server running at http://${ip}:${apiAppPort}`);
  });
  apiServerInstance?.on?.('error', (err) => {
    console.error(pc.red('Prices API server failed: ' + (err?.message || err)));
  });
}


// Jack in, Megaman. Execute.
//
// Losing the gateway has to be fatal. On 2026-09-22 the WAN blipped while the bot was starting,
// client.login() rejected, the rejection was swallowed by the unhandledRejection handler above, and
// the process then ran for twelve hours doing background work without ever having authenticated.
// pm2 reported it "online" the whole time because the process was alive, so nothing restarted it and
// no process-liveness check could see the failure. Every scheduled job failed with
// "Expected token to be set for this request, but none was present".
//
// The rule now: if we cannot reach a ready gateway, exit non-zero and let pm2 restart us.

const LOGIN_BACKOFF_MS = [5000, 15000, 30000, 60000, 120000]; // one entry per retry after the first attempt
const READY_TIMEOUT_MS = 120000;

let isReady = false;
let readyWatchdog = null;

// login() resolving only means the handshake got far enough to accept the token. The gateway can
// still fail to finish becoming ready, which is its own silent-failure mode, so it gets its own
// deadline. Arm it before the handshake to cover a stalled login too. Each failed attempt
// clears its timer so it won't interrupt the backoff before the next attempt.
function armReadyWatchdog() {
  if (isReady || readyWatchdog) return;
  readyWatchdog = setTimeout(() => {
    console.error(pc.redBright('Discord client never became ready within ' + (READY_TIMEOUT_MS / 1000) + 's. Exiting so pm2 restarts the process.'));
    process.exit(1);
  }, READY_TIMEOUT_MS);
}

function clearReadyWatchdog() {
  isReady = true;
  if (readyWatchdog) { clearTimeout(readyWatchdog); readyWatchdog = null; }
}

client.once('clientReady', () => {
  if (isReady) return;
  clearReadyWatchdog();
  console.log(pc.green(pc.bold('Connected to Discord as ' + ((client.user && client.user.tag) || 'unknown') + '.')));
});

// An invalidated session cannot be resumed. A fresh process is the only recovery.
client.on('invalidated', () => {
  console.error(pc.redBright('Discord session was invalidated and cannot be resumed. Exiting so pm2 restarts the process.'));
  process.exit(1);
});

// Retrying only helps a transient network fault. A rejected token or disallowed intents fails
// identically every time, so those exit straight away instead of burning the retry budget and
// delaying the signal that something is genuinely misconfigured.
function isUnrecoverableLoginError(err) {
  const text = String((err && err.code) || '') + ' ' + String((err && err.message) || err || '');
  return /TokenInvalid|DisallowedIntents|Unauthorized|4004|4014/i.test(text);
}

async function loginWithRetry(token) {
  const attempts = LOGIN_BACKOFF_MS.length + 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      armReadyWatchdog();
      await client.login(token);
      if (attempt > 1) console.log(pc.green('Discord login succeeded on attempt ' + attempt + '.'));
      armReadyWatchdog();
      return;
    }
    catch (err) {
      clearTimeout(readyWatchdog);
      readyWatchdog = null;
      console.error('Discord login failed', attempt, err.code || err.name);
      if (isUnrecoverableLoginError(err)) {
        console.error(pc.redBright('That is a credential or intents problem, which retrying will not fix. Exiting.'));
        process.exit(1);
      }
      if (attempt === attempts) {
        console.error(pc.redBright('Could not reach Discord after ' + attempts + ' attempts. Exiting so pm2 restarts the process.'));
        process.exit(1);
      }
      const wait = LOGIN_BACKOFF_MS[attempt - 1];
      console.log(pc.yellow('Retrying Discord login in ' + (wait / 1000) + 's...'));
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
}

if (devMode) {
  console.log(pc.cyan('Logging in with dev token...'));
}
loginWithRetry(devMode ? keys.devToken : keys.token);



// Wow, you made it to the bottom! Here's a big yeet.

// -------------------------------------------
// -------------------------------------------
// -------------------------------------------
//
//            YEEEEEEEEEEEEEEEET
//
// -------------------------------------------
// -------------------------------------------
// -------------------------------------------
