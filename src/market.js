/* ------------------------------------------------------------------------
 *
 *                       TsukiBot - src/market.js
 *
 * Shared by the price commands, portfolios and alerts. A coin can be in
 * the full CoinGecko listing without having a price in the market cache.
 * Finding the right coin and deciding whether to use its price are two
 * separate steps.
 *
 * ------------------------------------------------------------------------ */

'use strict';

const { formatUsd, numberWithCommas, sanitizeDiscordText } = require('./util/format');

function validPrice(value) {
  return Number.isFinite(value) && value > 0;
}

// Reading an old quote from disk or fetching it again doesn't make it any newer.
// Use our fetch time only if the provider left its timestamp out altogether.
function observed(coin, fallback = 0) {
  if (coin?.last_updated != null) {
    const reported = Date.parse(coin.last_updated);
    return Number.isFinite(reported) ? reported : 0;
  }
  return coin?.fetchedAt ?? fallback;
}

function fresh(coin, fallback, age, now = Date.now()) {
  const time = observed(coin, fallback);
  return validPrice(coin?.current_price) && time > 0 && time <= now + 60000 && now - time <= age;
}

// A successful HTTP response can still leave us with half the market. Check BTC and ETH
// on the first load too. Cap the old size at the configured page count so deliberately
// lowering CG_MAX_PAGES doesn't cause every subsequent refresh to be rejected.
function validateSnapshot(rows, previousSize, maxPages, age, now = Date.now(), fallbackTime = now) {
  const floor = previousSize > 0 ? Math.min(previousSize, maxPages * 250) * 0.7 : 2;
  if (
    !Array.isArray(rows) ||
    rows.length < floor ||
    rows.some((c) => ![c?.id, c?.symbol, c?.name].every((v) => typeof v === 'string' && v.trim())) ||
    ['bitcoin', 'ethereum'].some(
      (id) =>
        !fresh(
          rows.find((c) => c.id === id),
          fallbackTime,
          age,
          now
        )
    )
  ) {
    throw new Error('Incomplete or stale market snapshot. Keeping previous quotes.');
  }
}

/**
 * Finds a coin's CoinGecko id in the full listing, without spending a credit.
 *
 * The market cache comes first so a row with a price wins over the bare listing for
 * the same id. Keep all the matches for a ticker though, since someone setting an
 * alert needs to be able to pick which one they meant.
 */
function indexAssets(markets, listing) {
  const byId = new Map(),
    symbols = new Map(),
    names = new Map(),
    ranks = new Map();
  function add(map, key, coin) {
    if (!key) return;
    key = key.trim().toLowerCase();
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(coin);
  }
  for (const coin of [...markets, ...listing]) {
    if (![coin?.id, coin?.symbol, coin?.name].every((v) => typeof v === 'string' && v.trim())) continue;
    const idKey = coin.id.trim().toLowerCase();
    if (byId.has(idKey)) continue;
    byId.set(idKey, coin);
    add(symbols, coin.symbol, coin);
    add(names, coin.name, coin);
    if (coin.market_cap_rank) ranks.set(String(coin.market_cap_rank), coin);
  }
  function matches(input) {
    const q = String(input || '')
      .toLowerCase()
      .trim();
    if (!q) return [];
    // Autocomplete gives us an exact id. For typed input, an exact symbol wins over a
    // name or rank (even numbers can be tickers). A substring match here would send
    // "bit" to some random token.
    if (q.startsWith('id:')) return [byId.get(q.slice(3).trim())].filter(Boolean);
    const list = symbols.get(q) || names.get(q);
    if (list) return [...list];
    return [byId.get(q) || ranks.get(q)].filter(Boolean);
  }
  return { byId, matches };
}

// Keep the coin, its price and its timestamp together when a list overflows Discord's
// message limit. Repeat the header so each follow-up still says which currency it uses.
function quotePages(header, rows, limit = 2000) {
  const pages = [];
  let page = header;
  for (const row of rows) {
    if (header.length + row.length + 1 > limit) throw new Error('Quote exceeds page size');
    if (page.length + row.length + 1 > limit) {
      pages.push(page);
      page = header;
    }
    page += '\n' + row;
  }
  if (page !== header) pages.push(page);
  return pages;
}

// Fixed decimal places can make a perfectly good price look like zero on tiny coins.
function money(n) {
  if (!Number.isFinite(n)) return 'n/a';
  if (n === 0) return '$0';
  if (Math.abs(n) < 0.01) {
    const sign = n < 0 ? '-' : '';
    return sign + '$' + Number(Math.abs(n).toPrecision(6));
  }
  return formatUsd(n);
}

function row(symbol, price, change) {
  const percent = Number.isFinite(change) ? change.toFixed(2) + '%' : 'n/a';
  return '• **' + sanitizeDiscordText(symbol, 160) + '**  ' + money(price) + '  (' + percent + ')';
}

const VENUE_NAMES = { coinbase: 'Coinbase', bitfinex: 'Bitfinex', kraken: 'Kraken', binance: 'Binance',
  poloniex: 'Poloniex', bitmex: 'BitMEX' };
const RELIST_CHECK_MS = 60 * 60 * 1000;
const relistChecks = new WeakMap(); // exchange client -> when we last refreshed its listings on a miss

// Thrown when the request itself can't be answered, as opposed to the exchange failing to answer it.
function badRequest(code, message) {
  return Object.assign(new Error(message), { code, userInput: true });
}

// ccxt keeps the listings it loaded first for as long as the process runs. Before telling someone a
// pair doesn't exist, look again (at most hourly per exchange) in case it was listed since.
async function findListed(client, matches) {
  let found = Object.values(await client.loadMarkets()).filter(matches);
  if (!found.length && Date.now() - (relistChecks.get(client) ?? 0) > RELIST_CHECK_MS) {
    relistChecks.set(client, Date.now());
    found = Object.values(await client.loadMarkets(true)).filter(matches);
  }
  return found;
}

async function unlistedPair(client, venue, base, quote, tradable) {
  const name = VENUE_NAMES[venue] || venue;
  const quotes = [...new Set(Object.values(await client.loadMarkets())
    .filter((m) => m.base === base && m.active !== false && tradable(m)).map((m) => m.quote))];
  if (!quotes.length) return badRequest('NOT_LISTED', `${name} doesn't list **${base}**. Try another exchange, or /cg.`);
  const shown = quotes.slice(0, 8).map((q) => base + '/' + q).join(', ') + (quotes.length > 8 ? ' and more' : '');
  return badRequest('PAIR_NOT_LISTED', `${name} doesn't have **${base}/${quote}**. Available there: ${shown}.`);
}

// /price uses the same ccxt ticker shape across all six exchanges. Pick a default only
// when the caller left the quote currency blank. A USD pair and a USDT pair can trade
// at different prices, so quietly retrying with the other one gives the wrong answer.
// Throws a badRequest() error when the exchange simply doesn't have the pair.
async function exchangeQuote(client, venue, base, vs) {
  base = String(base ?? '').trim().toUpperCase();
  const quote =
    (typeof vs === 'string' ? vs.trim().toUpperCase() : '') ||
    (base === 'BTC' || venue === 'bitmex' ? (['binance', 'poloniex'].includes(venue) ? 'USDT' : 'USD') : 'BTC');
  if (![base, quote].every((c) => /^[A-Z0-9]{1,24}$/.test(c))) {
    throw badRequest('BAD_TICKER', 'Use tickers with letters and numbers only, such as BTC and USD.');
  }
  let symbol = base + '/' + quote;
  if (venue === 'bitmex') {
    // Figure out the current contract code from the listed markets. The quarterly codes
    // change every three months. Prefer the perpetual, then the nearest unexpired future.
    const tradable = (m) => m.swap || (m.future && m.expiry > Date.now());
    const markets = await findListed(client, (m) =>
      m.base === base && m.quote === quote && m.active !== false && tradable(m));
    markets.sort((a, b) => (a.expiry || 0) - (b.expiry || 0));
    if (!markets.length) throw await unlistedPair(client, venue, base, quote, tradable);
    symbol = markets[0].symbol;
  } else if (!(await findListed(client, (m) => m.symbol === symbol)).length) {
    throw await unlistedPair(client, venue, base, quote, (m) => m.spot);
  }
  const ticker = await client.fetchTicker(symbol);
  if (!ticker || !validPrice(ticker.last) || (ticker.symbol && ticker.symbol !== symbol)) return null;
  const change = Number.isFinite(ticker.percentage) ? ' (' + ticker.percentage.toFixed(2) + '%)' : '';
  const ts = Number.isFinite(ticker.timestamp) && ticker.timestamp > 0 ? ticker.timestamp : Date.now();
  return (
    '**' +
    venue +
    ' · ' +
    symbol +
    '**  ' +
    numberWithCommas(Number(ticker.last.toPrecision(10))) +
    ' ' +
    quote +
    change +
    ' · <t:' +
    Math.floor(ts / 1000) +
    ':R>'
  );
}

module.exports = {
  validPrice,
  observed,
  fresh,
  validateSnapshot,
  indexAssets,
  quotePages,
  money,
  row,
  exchangeQuote
};
