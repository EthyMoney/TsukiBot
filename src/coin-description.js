'use strict';

/* --------------------------------------------

    Coin descriptions for /info, fetched from CoinGecko when someone asks.

    These used to come from common/metadata.json, a 23 MB file produced by a crawler that walked
    every listed coin at one request per 15 seconds (about 70 hours a pass). The file went stale
    between passes and new coins had no entry at all. One request per lookup, kept for a day, costs
    far fewer credits and is always current.

  -------------------------------------------- */

const CACHE_MS = 24 * 60 * 60 * 1000;
// A coin CoinGecko could not serve is not asked for again straight away.
const FAILURE_CACHE_MS = 5 * 60 * 1000;
const CACHE_LIMIT = 500;

// Squashes every run of whitespace (non-breaking spaces included) down to a single space and trims the ends.
function collapseWhitespace(str) {
  return String(str || '').replace(/[\s\xa0]+/g, ' ').trim();
}

/**
 * CoinGecko descriptions are HTML. Links become Markdown and all other markup is dropped.
 * @param {string} description
 * @returns {string}
 */
function formatDescription(description) {
  if (typeof description !== 'string' || !description.trim()) return '';
  let dom;
  try {
    // Loaded on first use: jsdom is large and most processes never render a description.
    const { JSDOM } = require('jsdom');
    dom = new JSDOM(description);
    const doc = dom.window.document;
    for (const anchor of Array.from(doc.getElementsByTagName('a'))) {
      const href = anchor.getAttribute('href') || anchor.href || '';
      const label = collapseWhitespace(anchor.textContent || '') || href;
      const replacement = /^https?:\/\//i.test(href) ? `[${label}](${href})` : label;
      anchor.replaceWith(doc.createTextNode(replacement));
    }
    return collapseWhitespace(doc.body.textContent || '');
  } catch {
    return '';
  } finally {
    if (dom && dom.window) dom.window.close();
  }
}

/**
 * @param {{ cgFetch: (path: string) => Promise<Response>, now?: () => number }} deps
 * @returns {{ get: (coinId: string) => Promise<string> }} get resolves to '' when there is no description
 */
function createCoinDescriptions({ cgFetch, now = Date.now }) {
  const cache = new Map();
  const inflight = new Map();

  function remember(id, text, ttl) {
    cache.delete(id);
    cache.set(id, { text, expires: now() + ttl });
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  }

  async function load(id) {
    // Everything except the description is switched off, which keeps the response small.
    const res = await cgFetch('/coins/' + encodeURIComponent(id) +
      '?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false');
    if (res.status === 404) return '';
    if (!res.ok) throw new Error('CoinGecko /coins/{id} returned HTTP ' + res.status);
    const data = await res.json();
    return formatDescription(data?.description?.en);
  }

  async function get(coinId) {
    const id = String(coinId);
    const cached = cache.get(id);
    if (cached && cached.expires > now()) return cached.text;
    // Several people asking about the same coin at once share one request.
    if (inflight.has(id)) return inflight.get(id);
    const work = load(id)
      .then(text => { remember(id, text, CACHE_MS); return text; })
      .catch(() => { remember(id, '', FAILURE_CACHE_MS); return ''; })
      .finally(() => inflight.delete(id));
    inflight.set(id, work);
    return work;
  }

  return { get };
}

module.exports = { createCoinDescriptions, formatDescription, collapseWhitespace };
