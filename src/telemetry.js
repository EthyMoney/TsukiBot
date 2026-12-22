/* ------------------------------------------------------------------------
 *
 *                        TsukiBot - src/telemetry.js
 *
 * Usage telemetry: what commands people run, how they run them, when, and
 * whether it worked.
 *
 * Design constraints that shaped this file:
 *
 *   1. Telemetry must never break a command. Every write path swallows its
 *      own errors and recording is fire-and-forget. If the database is down
 *      the bot keeps serving prices; it just stops counting.
 *
 *   2. Telemetry must never slow a command down. Events go into an in-memory
 *      buffer and are flushed on a timer as one multi-row INSERT, so a user's
 *      interaction never waits on a database round trip.
 *
 *   3. Autocomplete fires once per keystroke. Logging all of those would bury
 *      the real signal under partial words ("b", "bi", "bit", "bitc"...) and
 *      inflate the table by an order of magnitude, so successive keystrokes of
 *      one search are coalesced into a single row naming the command and option.
 *      See recordAutocomplete.
 *
 * The pool is injected via init() rather than imported, which keeps this
 * module free of main.js's globals and lets the pure helpers be unit tested
 * without a database.
 *
 * ------------------------------------------------------------------------ */

'use strict';

const MAX_BUFFER = 200;              // flush early once this many events are queued
const FLUSH_INTERVAL_MS = 5000;      // otherwise flush on this cadence
const AUTOCOMPLETE_SETTLE_MS = 3000; // how long a search must be idle before it counts as finished
const MAX_PARAM_CHARS = 300;         // free-text options (translate, tag) get truncated to this

let pool = null;
let symbolForId;
let log = () => { };
let logError = () => { };
let buffer = [];
let flushTimer = null;
const pendingAutocomplete = new Map();
let droppedEvents = 0;
let warnedAboutFailure = false;

/**
 * Wires the module to a database pool and logger. Until this is called every
 * record* function is a no-op, which is what makes the bot safe to run with
 * telemetry unconfigured.
 * @param {object} options
 * @param {object} options.dbPool a pg.Pool
 * @param {(id: string) => string|undefined} [options.symbolForId] local asset index lookup
 * @param {(msg: string) => void} [options.info]
 * @param {(msg: string) => void} [options.error]
 */
function init({ dbPool, symbolForId: lookup, info, error } = {}) {
  pool = dbPool || null;
  symbolForId = lookup;
  log = info || (() => { });
  logError = error || (() => { });

  // Attaching a pool is a fresh start, so every piece of transient state is cleared with it.
  // In production init runs exactly once at boot and this is a no-op; it matters for tests, where
  // a leftover buffer would ride along in the next test's first INSERT and shift every positional
  // assertion by a row, and a sticky warnedAboutFailure would suppress the next outage's warning.
  for (const pending of pendingAutocomplete.values()) clearTimeout(pending.timer);
  pendingAutocomplete.clear();
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  buffer = [];
  droppedEvents = 0;
  warnedAboutFailure = false;
  lastFlushAt = 0;
  writes.clear();
}

/* --------------------------------------------------------------------------
 *  Schema
 * -------------------------------------------------------------------------- */

/**
 * Creates the event table and its indexes if absent, so a fresh deployment
 * needs no manual migration step.
 */
async function ensureTelemetryTable() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tsukibot.usage_events (
      event_id     BIGSERIAL PRIMARY KEY,
      occurred_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      event_type   VARCHAR(16)  NOT NULL,
      command      VARCHAR(64)  NOT NULL,
      subcommand   VARCHAR(96),
      user_id      VARCHAR(45)  NOT NULL,
      username     VARCHAR(64),
      guild_id     VARCHAR(45),
      guild_name   VARCHAR(120),
      channel_id   VARCHAR(45),
      params       JSONB,
      coins        TEXT[],
      outcome      VARCHAR(16)  NOT NULL DEFAULT 'ok',
      error_kind   VARCHAR(160),
      duration_ms  INTEGER
    );
  `);

  // Every report filters by a time window first, so occurred_at leads each index.
  const indexes = [
    'usage_events_occurred_idx ON tsukibot.usage_events (occurred_at DESC)',
    'usage_events_command_idx  ON tsukibot.usage_events (command, occurred_at DESC)',
    'usage_events_user_idx     ON tsukibot.usage_events (user_id, occurred_at DESC)',
    'usage_events_guild_idx    ON tsukibot.usage_events (guild_id, occurred_at DESC)',
    'usage_events_type_idx     ON tsukibot.usage_events (event_type, occurred_at DESC)',
    'usage_events_coins_idx    ON tsukibot.usage_events USING GIN (coins)',
    'usage_events_params_idx   ON tsukibot.usage_events USING GIN (params)'
  ];
  for (const index of indexes) {
    await pool.query(`CREATE INDEX IF NOT EXISTS ${index};`);
  }
  log('Usage telemetry table ready.');
}

/* --------------------------------------------------------------------------
 *  Extraction helpers (pure - unit tested)
 * -------------------------------------------------------------------------- */

// Options whose value names a coin. /convert's from and to are included because
// a conversion is a genuine expression of interest in both sides.
const COIN_OPTION_NAMES = new Set(['coin', 'coins', 'coin1', 'coin2', 'from', 'to']);
const ASSET_COMMANDS = new Set(['ath', 'mc', 'info', 'compare', 'why', 'cg']);
const SYMBOL = /^[a-z0-9.]{1,20}$/i;

// Quote currencies stripped off a trading pair so "BTCUSDT" counts as BTC.
const QUOTE_SUFFIXES = ['USDT', 'USDC', 'BUSD', 'TUSD', 'PERP', 'USD', 'BTC', 'ETH', 'EUR', 'GBP'];

// Single-asset tickers whose names naturally end in a quote currency (WBTC, WETH, STETH, FDUSD...)
// and must not be stripped down to "W", "ST", or "FD".
const PROTECTED_TICKERS = new Set([
  'WBTC', 'WETH', 'STETH', 'WSTETH', 'CBETH', 'RETH', 'WEETH', 'EZETH', 'METH', 'RSETH',
  'TBTC', 'CBBTC', 'LBTC', 'FBTC', 'SBTC',
  'PYUSD', 'FDUSD', 'CRVUSD', 'GUSD', 'LUSD', 'TUSD', 'BUSD', 'SUSD', 'USDE', 'USDD', 'RLUSD',
  'USDT', 'USDC', 'EURC', 'EURT', 'EURS', 'PAXG'
]);

const PUBLIC_COIN_COMMANDS = new Set([
  'price', 'funding', 'ath', 'mc', 'info', 'compare', 'why', 'cg', 'cmc', 'cc', 'convert', 'c'
]);

const MAX_INFLIGHT_WRITES = 4;

/**
 * Flattens an interaction's options into a plain object, walking into
 * subcommands and subcommand groups.
 *
 * Discord models a subcommand as an option of type 1 whose own options carry
 * the real values, so a naive one-level read yields {show: undefined} rather
 * than the arguments the user actually typed.
 *
 * @param {Array<object>} options interaction.options.data
 * @returns {{params: object, subcommand: string|null}}
 */
function flattenOptions(options) {
  const params = {};
  const trail = [];

  const walk = (list) => {
    for (const option of list || []) {
      // 1 = Subcommand, 2 = SubcommandGroup. Both carry nested options.
      if (option.type === 1 || option.type === 2) {
        trail.push(option.name);
        walk(option.options);
        continue;
      }
      if (option.value === undefined || option.value === null) continue;
      let value = option.value;
      if (typeof value === 'string' && value.length > MAX_PARAM_CHARS) {
        value = value.slice(0, MAX_PARAM_CHARS);
      }
      params[option.name] = value;
    }
  };
  walk(options);

  return { params, subcommand: trail.length ? trail.join(' ') : null };
}

/**
 * Reduces a raw pair or ticker to its base asset: strips an exchange prefix
 * ("binance:btcusdt"), a separator ("btc/usd", "btc-usd"), and a known quote
 * suffix ("btcusdt"). Returns null for anything that is not ticker-shaped.
 * @param {string} raw
 * @returns {string|null}
 */
function normalizeCoinToken(raw) {
  if (typeof raw !== 'string') return null;
  let token = raw.trim().toUpperCase();
  if (!token) return null;

  // Autocomplete emits exact CoinGecko IDs ("id:wrapped-bitcoin") or fiat codes ("fiat:eur").
  // Preserve multi-part IDs verbatim rather than splitting on hyphens or stripping quote suffixes.
  if (token.startsWith('ID:')) {
    const id = token.slice(3);
    return /^[A-Z0-9._-]{1,64}$/.test(id) ? id : null;
  }
  if (token.startsWith('FIAT:')) {
    const code = token.slice(5);
    return /^[A-Z]{2,6}$/.test(code) ? code : null;
  }

  // "binance:btcusdt" -> "btcusdt"
  if (token.includes(':')) token = token.slice(token.lastIndexOf(':') + 1);
  // "btc/usd" or "btc-usd" -> "btc"
  const separator = token.search(/[/-]/);
  if (separator > 0) token = token.slice(0, separator);

  // Contract addresses are not tickers; each one would otherwise be its own "coin".
  if (/^0X[0-9A-F]{20,}$/.test(token)) return null;
  if (!/^[A-Z0-9.]{1,20}$/.test(token)) return null;
  if (PROTECTED_TICKERS.has(token)) return token;

  // "btcusdt" -> "btc", but never reduce a ticker to nothing.
  for (const suffix of QUOTE_SUFFIXES) {
    if (token.length > suffix.length && token.endsWith(suffix)) {
      return token.slice(0, -suffix.length);
    }
  }
  return token;
}

/**
 * Pulls every coin referenced by an invocation, so "top coins" can be answered
 * without reparsing raw params at query time.
 * @param {string} command the slash command name
 * @param {object} params flattened option values
 * @returns {string[]} unique uppercase tickers, possibly empty
 */
function extractCoins(command, params) {
  const found = [];

  for (const [name, value] of Object.entries(params || {})) {
    if (typeof value !== 'string') continue;

    if (COIN_OPTION_NAMES.has(name)) {
      // "btc eth,ada" is a valid multi-coin value on /cg and friends.
      for (const piece of value.split(/[\s,]+/)) {
        // These commands take individual assets. Treating WBTC or WETH as a pair
        // would strip the quote suffix and report both as the same coin, "W".
        const coin = ASSET_COMMANDS.has(command) && SYMBOL.test(piece) ? piece.toUpperCase() : normalizeCoinToken(piece);
        if (coin) found.push(coin);
      }
      continue;
    }

    // /c is a chart query like "btcusd rsi" or "binance:btcusdt macd", where the
    // first token is the pair. /eth's query is a wallet address, not a coin, so
    // it is deliberately excluded.
    if (name === 'query' && command === 'c') {
      const coin = normalizeCoinToken(value.split(/\s+/)[0]);
      if (coin) found.push(coin);
    }
  }

  return [...new Set(found)];
}

/**
 * Classifies a thrown error into a short, groupable label. Raw messages carry
 * ids and coin names, which would make every error its own unique "kind".
 * @param {any} err
 * @returns {string}
 */
function classifyError(err) {
  if (!err) return 'unknown';
  if (err.code) return String(err.code).slice(0, 160);
  const name = err.name || 'Error';
  const message = (err.message || '').split('\n')[0]
    .replace(/\b\d{5,}\b/g, '#')          // ids
    .replace(/0x[0-9a-fA-F]{6,}/g, '0x#') // addresses
    .slice(0, 120);
  return `${name}: ${message}`.slice(0, 160);
}

/* --------------------------------------------------------------------------
 *  Buffered writer
 * -------------------------------------------------------------------------- */

const COLUMNS = ['occurred_at', 'event_type', 'command', 'subcommand', 'user_id', 'username',
  'guild_id', 'guild_name', 'channel_id', 'params', 'coins', 'outcome', 'error_kind', 'duration_ms'];

/**
 * Builds the multi-row INSERT for a batch. Split out from flush() so the
 * placeholder arithmetic can be tested without a database.
 * @param {Array<object>} events
 * @returns {{text: string, values: Array<any>}}
 */
function buildInsert(events) {
  const values = [];
  const tuples = events.map((event, row) => {
    const placeholders = COLUMNS.map((_, column) => '$' + (row * COLUMNS.length + column + 1));
    values.push(
      event.occurredAt, event.eventType, event.command, event.subcommand,
      event.userId, event.username, event.guildId, event.guildName, event.channelId,
      event.params ? JSON.stringify(event.params) : null,
      event.coins && event.coins.length ? event.coins : null,
      event.outcome, event.errorKind, event.durationMs
    );
    return '(' + placeholders.join(', ') + ')';
  });

  return {
    text: `INSERT INTO tsukibot.usage_events (${COLUMNS.join(', ')}) VALUES ${tuples.join(', ')}`,
    values
  };
}

function scheduleFlush() {
  if (flushTimer || !pool) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flush();
  }, FLUSH_INTERVAL_MS);
  // Never hold the process open just to write telemetry.
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}

let lastFlushAt = 0;
const writes = new Set();

/**
 * Writes everything currently buffered and waits for any already-in-flight
 * batches so callers (like /usage reports and shutdown) see committed rows.
 * @returns {Promise<number>} rows written by this flush call
 */
async function flush() {
  const inflight = [...writes];
  const work = writeBatch();
  writes.add(work);
  work.finally(() => writes.delete(work));
  const [written] = await Promise.all([work, ...inflight]);
  return written;
}

// Remove pending keystrokes and buffered events before /privacy deletes the saved rows.
// A batch that has already left the buffer can still be writing to PostgreSQL. Wait for
// those inserts too, or an old event can reappear immediately after the deletion.
async function forget(user) {
  for (const [key, pending] of pendingAutocomplete) {
    if (pending.event.userId === user) {
      clearTimeout(pending.timer);
      pendingAutocomplete.delete(key);
    }
  }
  buffer = buffer.filter(event => event.userId !== user);
  await Promise.all([...writes]);
}

async function writeBatch() {
  if (!pool || buffer.length === 0) return 0;
  const batch = buffer;
  buffer = [];

  // A scheduled flush is redundant once the buffer has been drained by hand (the MAX_BUFFER
  // threshold, an admin running /usage, shutdown). Cancelling it avoids a pointless wake-up, and
  // the next record() schedules a fresh one.
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  try {
    const { text, values } = buildInsert(batch);
    await pool.query(text, values);
    lastFlushAt = Date.now();
    if (warnedAboutFailure) {
      log('Telemetry writes have recovered.');
      warnedAboutFailure = false;
    }
    return batch.length;
  }
  catch (err) {
    // Losing telemetry is strictly better than surfacing an error into a
    // command, so the batch is dropped. Warn once per outage, not per batch.
    droppedEvents += batch.length;
    if (!warnedAboutFailure) {
      warnedAboutFailure = true;
      logError('Telemetry write failed, events are being dropped: ' + (err && err.message));
    }
    return 0;
  }
}

function clampText(value, max) {
  if (value === null || value === undefined) return null;
  const s = String(value);
  return s.length > max ? s.slice(0, max) : s;
}

function clampDuration(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(2147483647, Math.round(value)));
}

/**
 * Queues one event. Fire and forget: never awaited by a command handler.
 * @param {object} event
 */
function record(event) {
  if (!pool) return;
  buffer.push({
    occurredAt: event.occurredAt || new Date(),
    eventType: clampText(event.eventType || 'command', 16),
    command: clampText(event.command || 'unknown', 64),
    subcommand: clampText(event.subcommand, 96),
    userId: clampText(event.userId || 'unknown', 45),
    username: clampText(event.username, 64),
    guildId: clampText(event.guildId, 45),
    guildName: clampText(event.guildName, 120),
    channelId: clampText(event.channelId, 45),
    params: event.params && Object.keys(event.params).length ? event.params : null,
    coins: event.coins && event.coins.length ? event.coins : null,
    outcome: clampText(event.outcome || 'ok', 16),
    errorKind: clampText(event.errorKind, 160),
    durationMs: clampDuration(event.durationMs)
  });

  if (buffer.length >= MAX_BUFFER) {
    if (writes.size < MAX_INFLIGHT_WRITES) {
      void flush();
    } else {
      // Pool is saturated by stalled inserts; shed oldest buffered rows rather than OOMing.
      const overflow = buffer.splice(0, buffer.length - MAX_BUFFER);
      droppedEvents += overflow.length;
    }
  } else {
    scheduleFlush();
  }
}

/* --------------------------------------------------------------------------
 *  Interaction recording
 * -------------------------------------------------------------------------- */

/**
 * Pulls the identity fields off any interaction. Guild fields stay null in a
 * DM, which is what makes "how much use comes from DMs" answerable.
 * @param {object} interaction
 */
function describeActor(interaction) {
  return {
    userId: interaction.user ? interaction.user.id : 'unknown',
    username: interaction.user ? interaction.user.username : null,
    guildId: interaction.guildId || null,
    guildName: interaction.guild ? interaction.guild.name : null,
    channelId: interaction.channelId || null
  };
}

// Provider error messages can echo a private command argument or a URL containing an API
// key. Keep a Discord/system error code or the error type for grouping failures in /usage.
function safeError(err) {
  if (!err) return 'unknown';
  if (typeof err.code === 'number') return classifyError(err);
  if (typeof err.code === 'string' && /^[A-Z0-9_]{2,32}$/i.test(err.code)) return err.code;
  return String(err.name || 'Error').slice(0, 64);
}

const SYMBOL_LOOKUP_COMMANDS = new Set([...ASSET_COMMANDS, 'cmc', 'cc', 'convert']);
const SAFE_PAIR_RE = /^[a-z0-9]{1,10}(?:[/:.-][a-z0-9]{1,12})?$/i;

/**
 * Records a completed slash command.
 * @param {object} interaction
 * @param {object} [result]
 * @param {string} [result.outcome] ok | error | expired | rejected (the user asked for something that doesn't exist)
 * @param {any} [result.error]
 * @param {number} [result.durationMs]
 */
function recordCommand(interaction, result = {}) {
  if (!pool) return;
  try {
    const command = interaction.commandName;
    const { params: raw, subcommand } = flattenOptions(interaction.options && interaction.options.data);
    // Never persist free text or the contents of a private command.
    const params = {};
    if (command === 'price' && raw.exchange) params.exchange = raw.exchange;
    if (PUBLIC_COIN_COMMANDS.has(command)) {
      for (const key of ['coin', 'coin1', 'coin2', 'coins', 'vs', 'from', 'to']) {
        if (typeof raw[key] !== 'string' || !raw[key].trim()) continue;
        const value = raw[key].trim();
        const inputs = key === 'coins' ? value.split(/[\s,]+/) : [value];
        const symbols = [];
        for (const input of inputs) {
          // Only a known ID can contribute a symbol. Never save the raw ID or fall back
          // to treating part of an unknown ID as a user-supplied ticker.
          if (/^id:/i.test(input)) {
            if (SYMBOL_LOOKUP_COMMANDS.has(command)) {
              const symbol = symbolForId?.(input.slice(3).toLowerCase());
              if (typeof symbol === 'string' && SYMBOL.test(symbol)) symbols.push(symbol);
            }
          } else if (command === 'convert' && /^fiat:[a-z]{2,6}$/i.test(input)) {
            symbols.push(input.slice(5).toLowerCase());
          } else if (SAFE_PAIR_RE.test(input)) {
            symbols.push(input);
          }
          if (symbols.length === 25) break;
        }
        if (symbols.length) params[key] = symbols.join(' ');
      }
    }
    const coinSource = PUBLIC_COIN_COMMANDS.has(command)
      ? (command === 'c' ? { ...params, query: raw.query } : params)
      : {};
    record({
      eventType: 'command',
      command,
      subcommand,
      ...describeActor(interaction),
      params,
      coins: extractCoins(command, coinSource),
      outcome: result.outcome || 'ok',
      errorKind: result.error ? safeError(result.error) : null,
      durationMs: result.durationMs
    });
  }
  catch (err) {
    logError('Telemetry could not record a command: ' + (err && err.message));
  }
}

/**
 * Records a button press. The customId carries the meaning (which chart, which
 * timeframe), so it is stored as a param rather than discarded.
 * @param {object} interaction
 * @param {object} [result]
 */
function recordButton(interaction, result = {}) {
  if (!pool) return;
  try {
    const customId = interaction.customId || '';
    const [kind, ...rest] = customId.split(':');
    if (kind === 'confirm') return;
    record({
      eventType: 'button',
      command: kind || 'button',
      subcommand: kind === 'chart' ? rest[0] : null,
      ...describeActor(interaction),
      params: null,
      outcome: result.outcome || 'ok',
      errorKind: result.error ? safeError(result.error) : null,
      durationMs: result.durationMs
    });
  }
  catch (err) {
    logError('Telemetry could not record a button: ' + (err && err.message));
  }
}

/**
 * Records an autocomplete search, coalescing the keystrokes of one search into
 * a single row.
 *
 * Typing "bitcoin" fires seven interactions. Each is a prefix of the next, so
 * rather than writing seven rows the pending row for that user and option is
 * overwritten and its settle timer reset. Only when the user stops typing for
 * AUTOCOMPLETE_SETTLE_MS does the search event get queued. Backspacing is the
 * same relationship in reverse and is treated the same way. The query itself
 * stays in memory for this comparison. Only the option name goes into params.
 *
 * A query that is unrelated to the pending one means a new search began, so the
 * pending row is committed before the new one starts.
 *
 * @param {object} interaction
 */
function recordAutocomplete(interaction) {
  if (!pool) return;
  try {
    const focused = interaction.options.getFocused(true);
    const query = String(focused.value || '');
    const command = interaction.commandName;
    const userId = interaction.user ? interaction.user.id : 'unknown';
    const key = `${userId}|${command}|${focused.name}`;

    const previous = pendingAutocomplete.get(key);
    if (previous) {
      clearTimeout(previous.timer);
      const older = previous.query;
      const continuation = query && (query.startsWith(older) || older.startsWith(query));
      // An unrelated query (or clearing a non-empty search) means the earlier search finished.
      if (!continuation && older) record(previous.event);
    }

    const event = {
      eventType: 'autocomplete',
      command,
      subcommand: focused.name,
      ...describeActor(interaction),
      params: { option: focused.name },
      outcome: 'ok'
    };

    const timer = setTimeout(() => {
      pendingAutocomplete.delete(key);
      // An empty search is the user opening the picker, not looking for anything.
      if (query) record(event);
    }, AUTOCOMPLETE_SETTLE_MS);
    if (typeof timer.unref === 'function') timer.unref();

    pendingAutocomplete.set(key, { event, timer, query });
  }
  catch (err) {
    logError('Telemetry could not record an autocomplete: ' + (err && err.message));
  }
}

// List the fields each report actually uses. Adding a detail to a background job
// shouldn't automatically make it part of the usage history or a dashboard export.
const SYSTEM_PARAMS = {
  'ai-call': ['model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
    'web_searches', 'requests', 'fell_back', 'est_cost_usd'],
  'coingecko-call': ['endpoint', 'status', 'keyed'],
  'scheduled-post': ['job_id', 'state'],
  'alert-fired': ['delivery_id'],
  'alert-delivery': ['delivery_id', 'delivery', 'state'],
  'usage-digest': ['days', 'timezone'],
  'usage-watchdog': ['conditions'],
  'error-summary': ['telemetry_errors', 'log_lines'],
  'coin-not-found': ['suggested']
};

/**
 * Records something the bot did on its own behalf, with no interaction behind
 * it: a fired price alert, a scheduled post, a cache refresh. The user id is
 * whoever the action was for. Reports exclude these events from active user counts.
 * @param {string} command
 * @param {object} details
 */
function recordSystemEvent(command, details = {}) {
  if (!pool) return;
  const allowed = Object.hasOwn(SYSTEM_PARAMS, command) ? SYSTEM_PARAMS[command] : [];
  record({
    eventType: 'system',
    command,
    subcommand: details.subcommand || null,
    userId: details.userId || 'system',
    username: details.username || null,
    guildId: details.guildId || null,
    guildName: details.guildName || null,
    channelId: details.channelId || null,
    params: details.params ? Object.fromEntries(Object.entries(details.params)
      .filter(([key]) => allowed.includes(key))) : null,
    coins: null,
    outcome: details.outcome || 'ok',
    // An explicit kind wins over a thrown error, so a caller that already knows the failure
    // (an HTTP status, say) can group by that instead of a generic message.
    errorKind: details.errorKind || (details.error ? safeError(details.error) : null),
    durationMs: details.durationMs
  });
}

/**
 * Drains pending autocomplete searches and writes everything buffered. Call on
 * shutdown so the last few seconds of activity are not lost.
 * @returns {Promise<number>} rows written
 */
async function shutdown() {
  for (const [key, pending] of pendingAutocomplete) {
    clearTimeout(pending.timer);
    if (pending.query) {
      buffer.push({
        occurredAt: pending.event.occurredAt || new Date(),
        eventType: clampText(pending.event.eventType || 'autocomplete', 16),
        command: clampText(pending.event.command || 'unknown', 64),
        subcommand: clampText(pending.event.subcommand, 96),
        userId: clampText(pending.event.userId || 'unknown', 45),
        username: clampText(pending.event.username, 64),
        guildId: clampText(pending.event.guildId, 45),
        guildName: clampText(pending.event.guildName, 120),
        channelId: clampText(pending.event.channelId, 45),
        params: pending.event.params && Object.keys(pending.event.params).length ? pending.event.params : null,
        coins: null,
        outcome: clampText(pending.event.outcome || 'ok', 16),
        errorKind: null,
        durationMs: null
      });
    }
    pendingAutocomplete.delete(key);
  }
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  let total = 0;
  // Drain any in-flight batches as well as the remaining buffer so nothing is lost on exit.
  const inflight = [...writes];
  if (buffer.length > 0) total += await flush();
  const settled = await Promise.all(inflight);
  for (const n of settled) total += Number(n) || 0;
  return total;
}

/**
 * Current buffer state, for the diagnostics line in /usage overview.
 */
function getWriterStats() {
  return {
    lastFlushAt,
    buffered: buffer.length,
    pendingAutocomplete: pendingAutocomplete.size,
    dropped: droppedEvents
  };
}

module.exports = {
  init,
  ensureTelemetryTable,
  record,
  recordCommand,
  recordButton,
  recordAutocomplete,
  recordSystemEvent,
  flush,
  forget,
  shutdown,
  getWriterStats,
  // pure helpers, exported for tests
  flattenOptions,
  normalizeCoinToken,
  extractCoins,
  classifyError,
  buildInsert,
  COLUMNS,
  MAX_PARAM_CHARS,
  AUTOCOMPLETE_SETTLE_MS,
  FLUSH_INTERVAL_MS,
  MAX_BUFFER
};
