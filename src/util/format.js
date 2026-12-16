/* ------------------------------------------------------------------------
 *
 *                        TsukiBot - src/util/format.js
 *
 * Pure formatting and string helpers, extracted from main.js.
 *
 * This is the first step of breaking main.js apart, and it starts here on
 * purpose: these functions close over nothing and touch no global state, so
 * moving them carries no behavioral risk and they become unit-testable
 * immediately. Everything else in main.js still reads shared cache globals,
 * which is what makes the rest of the split the harder job.
 *
 * Nothing in this file may import Discord, the caches, or the API clients.
 * If a helper needs any of those, it does not belong here.
 *
 * ------------------------------------------------------------------------ */

'use strict';

/**
 * Shortens a number to 2 decimal places, but only once it is large enough that
 * the extra precision stops being meaningful. Small values (sub-10) keep their
 * full precision, which is what makes low-priced tokens readable.
 * @param {number|string} x
 * @returns {number|string} the value with at most 2 decimals, or unchanged
 */
function trimDecimalPlaces(x) {
  const n = Number(x);
  if (Number.isFinite(n) && Math.abs(n) > 10 && String(x).indexOf('.') !== -1) {
    return n.toFixed(2); // shorten the decimal places
  }
  return x;
}

/**
 * Adds thousands separators, trimming decimals first.
 * @param {number|string} x
 * @returns {string}
 */
function numberWithCommas(x) {
  x = trimDecimalPlaces(x);
  let parts = x.toString().split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return parts.join('.');
}

/**
 * Compacts a large number to a k/m/b/t suffixed string, e.g. 1234567 -> "1.2m".
 * @param {number|null} num
 * @param {number} [fixed] extra decimal places to keep
 * @returns {string|null} null only when num is null
 */
function abbreviateNumber(num, fixed) {
  if (num == null || typeof num === 'boolean' || num === '' || !Number.isFinite(Number(num))) { return null; }
  const value = Number(num);
  if (value === 0) { return '0'; } // terminate early
  fixed = (!fixed || fixed < 0) ? 0 : Math.floor(fixed); // number of decimal places to show
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  const b = abs.toPrecision(2).split('e'); // get power from positive magnitude
  const exp = b.length === 1 ? 0 : parseInt(b[1], 10);
  const k = exp < 3 ? 0 : Math.floor(Math.min(exp, 14) / 3); // floor at <1k, ceiling at trillions
  const c = k < 1 ? abs.toFixed(fixed) : (abs / Math.pow(10, k * 3)).toFixed(1 + fixed);
  // Normalize '-0' to '0' and trim redundant trailing zeros for positive/negative consistently.
  const d = Number(c) === 0 ? '0' : String(Number(c));
  return (d === '0' ? '' : sign) + d + ['', 'k', 'm', 'b', 't'][k];
}

/**
 * Formats a plain decimal string without scientific notation for tiny positive values.
 * @param {number} abs positive finite number
 * @param {number} sigDigits
 * @returns {string}
 */
function formatSmallDecimal(abs, sigDigits = 6) {
  const str = abs.toPrecision(sigDigits);
  if (!/[eE]/.test(str)) return str.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  const [mantissa, expStr] = str.split(/[eE]/);
  const exp = parseInt(expStr, 10);
  const digits = mantissa.replace('.', '');
  if (exp < 0) {
    return ('0.' + '0'.repeat(-exp - 1) + digits).replace(/0+$/, '');
  }
  return Number(str).toString();
}

/**
 * Formats a USD amount for display, keeping more precision below $1 so that
 * sub-cent tokens do not all render as "$0.00".
 * @param {number|null|undefined} value
 * @returns {string}
 */
function formatUsd(value) {
  if (value == null || value === '' || typeof value === 'boolean') return 'n/a';
  const n = Number(value);
  if (!Number.isFinite(n)) return 'n/a';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs !== 0 && abs < 1e-8) return sign + '$' + formatSmallDecimal(abs, 6);
  if (abs >= 1) return sign + '$' + numberWithCommas(abs.toFixed(2));
  return sign + '$' + trimDecimalPlaces(abs.toFixed(8));
}

/**
 * Formats a plain money amount, always to two decimals.
 *
 * Distinct from formatUsd on purpose: that one keeps up to eight decimals below a dollar so
 * sub-cent coin *prices* stay readable, which is wrong for a portfolio total or a 24h change
 * (a 25 cent move should read "$0.25", not "$0.25032095").
 *
 * @param {number|null|undefined} value
 * @returns {string}
 */
function formatUsdAmount(value) {
  if (value == null || value === '' || typeof value === 'boolean') return 'n/a';
  const n = Number(value);
  if (!Number.isFinite(n)) return 'n/a';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return sign + '$' + numberWithCommas(abs.toFixed(2));
}

/**
 * Splits a string on spaces, except inside square brackets.
 * @param {string} input
 * @returns {string[]}
 */
function respectBracketsSpaceSplit(input) {
  let i = 0, stack = [], parts = [], part = '';
  while (i < input.length) {
    const c = input[i]; i++;
    if (c === ' ' && stack.length === 0) {
      if (part.length > 0) parts.push(part);
      part = '';
      continue;
    }
    if (c === '[') stack.push(c);
    else if (c === ']' && stack[stack.length - 1] === '[') stack.pop();
    part += c;
  }
  if (part.length > 0) {
    if (stack.length > 0) parts.push(...part.split(' ').filter(Boolean));
    else parts.push(part);
  }
  return parts;
}

/**
 * Breaks a string into chunks of at most `len` characters without splitting a
 * word where possible, hard-splitting any single token that exceeds `len`.
 * @param {string} str
 * @param {number} len
 * @returns {string[]}
 */
function chunkString(str, len) {
  const maxLen = Math.max(1, Math.floor(Number(len) || 1));
  const trimmed = String(str || '').trim();
  if (!trimmed) return [''];
  const tokens = respectBracketsSpaceSplit(trimmed);
  const output = [];
  let current = '';

  const pushOversized = (word) => {
    for (let i = 0; i < word.length; i += maxLen) {
      output.push(word.slice(i, i + maxLen));
    }
  };

  for (const word of tokens) {
    if (!word) continue;
    if (!current) {
      if (word.length <= maxLen) current = word;
      else pushOversized(word);
      continue;
    }
    const candidate = current + ' ' + word;
    if (candidate.length <= maxLen) {
      current = candidate;
    } else {
      output.push(current);
      if (word.length <= maxLen) {
        current = word;
      } else {
        current = '';
        pushOversized(word);
      }
    }
  }
  if (current) output.push(current);
  return output.length ? output : [''];
}

/**
 * Sanitizes untrusted text for safe display in Discord messages/embeds: strips
 * line breaks, markdown formatting, and link brackets so untrusted coin names
 * or user inputs cannot inject masked phishing links or break layouts.
 * @param {any} value
 * @param {number} [maxLen]
 * @returns {string}
 */
function sanitizeDiscordText(value, maxLen = 160) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[[\]()*_~|`<>\\@#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Validates that an image URL is an absolute HTTP(S) URL suitable for Discord
 * embed thumbnails and author icons (CoinGecko sometimes returns "missing_large.png").
 * @param {any} url
 * @returns {string|null}
 */
function safeImageUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host === '::1' ||
      /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Safe HTTP(S) URL check using the WHATWG URL parser (replaces the old regex
 * that suffered from exponential backtracking).
 * @param {string} str
 * @returns {boolean}
 */
function validURL(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return false;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed;
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return url.hostname.includes('.') && !url.hostname.startsWith('.') && !url.hostname.endsWith('.');
  } catch {
    return false;
  }
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

module.exports = {
  abbreviateNumber,
  chunkString,
  formatSmallDecimal,
  formatUsd,
  formatUsdAmount,
  numberWithCommas,
  respectBracketsSpaceSplit,
  safeImageUrl,
  sanitizeDiscordText,
  sleep,
  trimDecimalPlaces,
  validURL
};
