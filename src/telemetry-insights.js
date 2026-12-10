/* ------------------------------------------------------------------------
 *
 *                   TsukiBot - src/telemetry-insights.js
 *
 * Proactive insights: the bot reports to its owner instead of waiting to be
 * asked. /usage answers questions; this module raises them.
 *
 * Three outputs, built on the comparison and watchdog queries in
 * telemetry-reports.js:
 *
 *   1. The weekly digest. One embed of week-over-week deltas - volume, reach,
 *      reliability, latency, credits, which commands and coins moved, AI spend
 *      and coin lookups that found nothing - plus a this-week-vs-last-week
 *      chart. Deltas rather than totals because a total needs a memory of last
 *      week's total to mean anything, and the owner does not have one. When a
 *      summarizer is injected, a short AI-written "What changed" leads it.
 *
 *   2. The watchdog. Threshold checks run every half hour: error-rate spike,
 *      latency regression, CoinGecko rate limiting, credit budget overrun, and
 *      telemetry batches being dropped. Every check has an absolute floor as
 *      well as a multiplier, because hobby-scale traffic makes short baselines
 *      noise: three errors out of five events is a 60% error rate and also
 *      nothing. Alerts are debounced in memory to once per condition per UTC
 *      day, so a condition that stays tripped produces one DM, not forty-eight.
 *
 *   3. The daily error summary. Failed commands from telemetry and the bot's
 *      own error log, collapsed, with an AI read of what each failure is and
 *      what to fix first. Sent only when something failed.
 *
 * The dropped-batch check runs first and without SQL, because the likeliest
 * cause of dropped batches is the database being down - in which case every
 * other check fails, and each is wrapped so that failure is logged and skipped
 * rather than taking the one check that could explain it down with it.
 *
 * Everything is injected (reports, telemetry, charts, send, clock) so the
 * whole module can be driven in tests without a database, a Discord client or
 * a real calendar. Delivery is the caller's concern: `send` is whatever DMs the
 * owners, and this file never touches a client.
 *
 * ------------------------------------------------------------------------ */

'use strict';

const { EmbedBuilder, AttachmentBuilder } = require('discord.js');

const DIGEST_IMAGE_NAME = 'usage-digest.png';
const COLOR_CRITICAL = '#ff5a76';
const COLOR_WARNING = '#ffb638';

/**
 * Defaults for both jobs. Every number is a floor or a multiplier chosen for a
 * bot that sees tens to hundreds of commands a day; a busier deployment can
 * raise the floors through the config passed to createInsights.
 */
const DEFAULT_CONFIG = {
  digest: {
    enabled: true,
    dayOfWeek: 1,      // Monday, 0 = Sunday
    hour: 9,           // in `timezone`
    timezone: 'UTC',
    days: 7
  },
  watchdog: {
    enabled: true,
    intervalMinutes: 30,
    errorWindowHours: 6,
    minEvents: 20,           // recent events needed before an error rate means anything
    minErrors: 5,            // and at least this many actual failures
    errorRateMultiplier: 3,  // recent rate must be this many times the 7-day baseline...
    errorRateFloor: 0.05,    // ...and at least this, so a 0.1% -> 0.4% blip is not a spike
    latencyWindowHours: 6,
    latencyMinSamples: 20,
    latencyMultiplier: 2,
    latencyFloorMs: 2000,
    rateLimitWindowHours: 24
  },
  errorSummary: {
    enabled: true,
    hour: 8,           // daily, in `timezone`
    timezone: 'UTC',
    hours: 24
  }
};

/** Discord rejects an embed whose title, description, fields and footer exceed 6000 characters. */
const EMBED_TOTAL_LIMIT = 6000;

function embedLength(embed) {
  const data = embed.toJSON ? embed.toJSON() : embed;
  return (data.title || '').length + (data.description || '').length +
    ((data.footer && data.footer.text) || '').length + ((data.author && data.author.name) || '').length +
    (data.fields || []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
}

/**
 * Drops optional fields, in the order given, until the embed fits Discord's total length limit.
 * A digest a few characters over the limit would otherwise not be delivered at all.
 * @param {object} embed EmbedBuilder
 * @param {Array<string>} droppable field-name prefixes, least important first
 */
function fitEmbed(embed, droppable) {
  for (const prefix of droppable) {
    if (embedLength(embed) <= EMBED_TOTAL_LIMIT - 50) return;
    const index = (embed.data.fields || []).findIndex(field => field.name.startsWith(prefix));
    if (index >= 0) embed.spliceFields(index, 1);
  }
}

/** The embed as plain text, which is what the AI summary is written from. */
function embedText(embed) {
  const data = embed.toJSON ? embed.toJSON() : embed;
  const strip = (value) => String(value || '').replace(/```\n?/g, '');
  return [strip(data.description), ...(data.fields || []).map(field => `${field.name}\n${strip(field.value)}`)]
    .filter(Boolean)
    .join('\n\n');
}

/* --------------------------------------------------------------------------
 *  Pure helpers
 * -------------------------------------------------------------------------- */

/** node-postgres hands back COUNT() and numerics as strings; null means zero here. */
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function clamp(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * Signed change marker for a week-over-week comparison.
 *
 *   deltaText(112, 100) -> '▲ +12%'
 *   deltaText(92, 100)  -> '▼ 8%'
 *   deltaText(5, 0)     -> '▲ new'     (nothing to compare against, but it exists now)
 *   deltaText(100, 100) -> '= 0%'
 *   deltaText(0, 0)     -> '–'         (nothing either week; also for null/undefined)
 *
 * Accepts the strings node-postgres returns. The suffix (' vs last week') is
 * appended to every form except the empty dash.
 *
 * @param {number|string|null} current
 * @param {number|string|null} prior
 * @param {{suffix?: string}} [options]
 * @returns {string}
 */
function deltaText(current, prior, { suffix = '' } = {}) {
  const c = num(current);
  const p = num(prior);
  if (c === 0 && p === 0) return '–';
  let text;
  if (p === 0) text = '▲ new';
  else {
    const pct = Math.round((c - p) / p * 100);
    if (pct > 0) text = '▲ +' + pct + '%';
    else if (pct < 0) text = '▼ ' + Math.abs(pct) + '%';
    else text = '= 0%';
  }
  return text + (suffix || '');
}

/**
 * Whole UTC days left in the month after today, so a projection lands on the
 * quota's own reset boundary. Computed entirely in UTC: CoinGecko's month and
 * the calls_month count both are.
 * @param {Date} date
 * @returns {number}
 */
function utcDaysRemaining(date) {
  const daysInMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  return Math.max(0, daysInMonth - date.getUTCDate());
}

/** Same linear projection the /usage credits report draws: today's rate for every remaining day. */
function projectCredits(monthToDate, perDay, date) {
  return num(monthToDate) + num(perDay) * utcDaysRemaining(date);
}

/** Two-level merge of plain objects, so a caller can override one threshold without restating the rest. */
function mergeConfig(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const nested = value && typeof value === 'object' && !Array.isArray(value) &&
      Object.hasOwn(base, key) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key]);
    if (nested) out[key] = mergeConfig(base[key], value);
    else if (value !== undefined) out[key] = value;
  }
  return out;
}

/* --------------------------------------------------------------------------
 *  Factory
 * -------------------------------------------------------------------------- */

/**
 * Builds the digest and watchdog against injected dependencies.
 *
 * @param {object} deps
 * @param {object} deps.reports telemetry-reports (or a fake with the same async functions)
 * @param {object} deps.telemetry telemetry (getWriterStats, recordSystemEvent)
 * @param {(payload: {content?: string, embeds: object[], files?: object[]}) => Promise<void>} deps.send
 *   delivers a message to the owner(s); the only thing here that knows about Discord delivery
 * @param {object} [deps.charts] telemetry-charts; injectable so tests can stub renderPng
 * @param {object} [deps.embeds] telemetry-embeds; only usageEmbed and DEMO_MONTHLY_CREDITS are used
 * @param {object} [deps.render] telemetry-render
 * @param {() => number} [deps.getBudget] monthly CoinGecko credit budget
 * @param {(kind: 'digest'|'errors', facts: string) => Promise<string|null>} [deps.summarize]
 *   writes the AI section of the digest or the error summary from the report's figures; absent
 *   when AI is not configured, and the reports go out without it
 * @param {(sinceMs: number) => Promise<{text: string, distinct: number, total: number}|null>} [deps.readErrorLog]
 *   the bot's own error log since a time, collapsed and redacted (src/error-log.js)
 * @param {object} [deps.config] deep-merged over DEFAULT_CONFIG
 * @param {(msg: string) => void} [deps.log]
 * @param {(msg: string) => void} [deps.logError]
 * @param {() => Date} [deps.now] clock, for tests
 */
function createInsights({
  reports,
  telemetry,
  charts,
  embeds,
  render,
  send,
  getBudget,
  summarize,
  readErrorLog,
  config,
  log,
  logError,
  now
} = {}) {
  // Lazy requires keep the module free of load-order concerns and let every
  // dependency be swapped out in tests.
  reports = reports || require('./telemetry-reports');
  telemetry = telemetry || require('./telemetry');
  charts = charts || require('./telemetry-charts');
  embeds = embeds || require('./telemetry-embeds');
  render = render || require('./telemetry-render');
  send = typeof send === 'function' ? send : async () => { };
  getBudget = typeof getBudget === 'function'
    ? getBudget
    : () => num(embeds.DEMO_MONTHLY_CREDITS) || 10000;
  log = typeof log === 'function' ? log : () => { };
  logError = typeof logError === 'function' ? logError : () => { };
  now = typeof now === 'function' ? now : () => new Date();
  summarize = typeof summarize === 'function' ? summarize : null;
  readErrorLog = typeof readErrorLog === 'function' ? readErrorLog : null;

  const resolved = mergeConfig(DEFAULT_CONFIG, config);

  const compact = (v) => render.compactNumber(num(v));
  const budget = () => {
    const b = num(getBudget());
    return b > 0 ? b : 10000;
  };

  /* ------------------------------------------------------------------------
   *  Weekly digest
   * ---------------------------------------------------------------------- */

  /**
   * Runs one optional query of the digest. A section that fails is logged and
   * rendered as unavailable rather than taking the whole digest with it: the
   * headline still goes out, and the missing section is itself a signal.
   */
  async function section(name, fn, fallback) {
    try {
      const value = await fn();
      return value === undefined || value === null ? fallback : value;
    }
    catch (err) {
      logError(`Usage digest: ${name} failed: ` + (err && err.message ? err.message : err));
      return fallback;
    }
  }

  /** Command | Uses | Δ | Rank rows for the top-commands table. */
  function rankCommands(current, prior) {
    const priorRank = new Map();
    (prior || []).forEach((row, index) => {
      if (row && row.name && !priorRank.has(row.name)) priorRank.set(row.name, { index, uses: row.uses });
    });

    return (current || []).slice(0, 5).map((row, index) => {
      const before = priorRank.get(row.name);
      let rank = 'new';
      if (before) {
        const moved = before.index - index;
        rank = moved > 0 ? '↑' + moved : moved < 0 ? '↓' + Math.abs(moved) : '=';
      }
      return {
        name: row.name || '-',
        uses: num(row.uses),
        delta: deltaText(row.uses, before ? before.uses : 0),
        rank
      };
    });
  }

  /** The three coin lines: new entrants to the top 10, biggest risers, first-ever coins. */
  function coinLines({ topNow, topPrior, momentum, newCoins }) {
    const lines = [];

    const priorSet = new Set((topPrior || []).map(row => row.coin));
    const entrants = (topNow || []).map(row => row.coin).filter(coin => coin && !priorSet.has(coin));
    if (entrants.length) lines.push('**Entered the top 10:** ' + entrants.join(', '));

    const risers = (momentum || [])
      .map(row => ({
        coin: row.coin,
        current: num(row.current_requests),
        prior: num(row.prior_requests),
        users: num(row.current_users)
      }))
      // A coin going 1 -> 4 is +300% and also noise; demand has to exist on at least one side.
      .filter(row => row.coin && (row.prior >= 3 || (row.prior === 0 && row.current >= 3)))
      .filter(row => row.current > row.prior)
      .sort((a, b) => (b.current - b.prior) - (a.current - a.prior))
      .slice(0, 3);
    if (risers.length) {
      lines.push('**Rising:** ' + risers
        .map(row => `${row.coin} ${row.prior}→${row.current} (${deltaText(row.current, row.prior)})`)
        .join(' · '));
    }

    const fresh = (newCoins || []).filter(row => row && row.coin);
    if (fresh.length) {
      lines.push('**New to the bot:** ' + fresh
        .map(row => `${row.coin} ×${num(row.requests)}`)
        .join(' · '));
    }

    return lines;
  }

  /**
   * Builds the weekly digest embed (and its chart attachment, when one can be
   * rendered). The overview comparison is the one query that must succeed;
   * every other section degrades on its own.
   * @param {{days?: number, timezone?: string}} [options]
   * @returns {Promise<{embed: EmbedBuilder, files: AttachmentBuilder[]}>}
   */
  async function buildWeeklyDigest({ days = resolved.digest.days, timezone = resolved.digest.timezone } = {}) {
    days = clamp(days, 1, 365, 7);
    timezone = timezone || 'UTC';
    const at = now();

    const overview = (await reports.getOverviewComparison(days)) || {};

    const optional = (name, ...args) => (typeof reports[name] === 'function' ? reports[name](...args) : null);
    const [topNow, topPrior, coinsNow, coinsPrior, momentum, newCoins, creditTotals, creditMonth,
      rateLimits, churn, series, featureDelta, aiNow, aiPrior, misses] = await Promise.all([
      section('top commands', () => reports.getTopCommands(days, 10, false), []),
      section('prior top commands', () => reports.getTopCommands(days, 50, false, { priorWindow: true }), []),
      section('top coins', () => reports.getTopCoins(days, 10), []),
      section('prior top coins', () => reports.getTopCoins(days, 10, { priorWindow: true }), []),
      section('coin momentum', () => reports.getCoinMomentum(days, 100), []),
      section('new coins', () => reports.getNewCoins(days, 5), []),
      section('credit totals', () => reports.getApiCreditTotals(), null),
      section('credit month comparison', () => reports.getApiCreditsMonthComparison(), null),
      section('rate limits', () => reports.getRecentRateLimits(days * 24), null),
      section('churn', () => reports.getChurn(days), null),
      section('daily series', () => reports.getDailySeries(days * 2, timezone), []),
      // What users have set up (alerts, portfolios, schedules, watchlists) against the snapshot
      // taken `days` ago. Optional: the snapshot table fills in daily, so a fresh install has none.
      section('feature snapshots', () => (typeof reports.getFeatureSnapshotDelta === 'function'
        ? reports.getFeatureSnapshotDelta(days) : null), null),
      section('ai usage', () => optional('getAiUsage', days), []),
      section('prior ai usage', () => optional('getAiUsage', days, { priorWindow: true }), []),
      section('lookup misses', () => optional('getLookupMisses', days, 5), [])
    ]);

    const isWeekly = days === 7;
    const embed = embeds.usageEmbed(isWeekly ? 'Weekly usage digest' : `${days}-day usage digest`, days, timezone);

    // Headline ------------------------------------------------------------
    const periodLabel = isWeekly ? 'this week' : `in the last ${days} days`;
    const priorLabel = isWeekly ? ' vs last week' : ' vs the period before';
    const headline = [
      `**${compact(overview.events)}** events ${periodLabel} ` +
        `(${deltaText(overview.events, overview.prior_events, { suffix: priorLabel })})`,
      `**${compact(overview.users)}** active users (${deltaText(overview.users, overview.prior_users)})`,
      `**${compact(overview.errors)}** errors`,
      `**${compact(overview.credits)}** credits`
    ].join(' · ');

    const descriptionLines = [headline];
    let writer;
    try {
      writer = telemetry.getWriterStats ? telemetry.getWriterStats() : null;
    }
    catch {
      writer = null;
    }
    if (writer && num(writer.dropped) > 0) {
      descriptionLines.push(
        `⚠️ **Telemetry writer** has dropped **${compact(writer.dropped)}** events since the last restart, ` +
        'so the numbers here may run low.');
    }
    embed.setDescription(render.truncate(descriptionLines.join('\n'), 4000));

    // This week vs last -----------------------------------------------------
    embed.addFields({
      name: isWeekly ? 'This week vs last' : `Last ${days} days vs prior ${days}`,
      value: render.codeBlock(render.renderKeyValue([
        ['Events', `${compact(overview.events)} (${deltaText(overview.events, overview.prior_events)})`],
        ['Commands', `${compact(overview.command_events)} (${deltaText(overview.command_events, overview.prior_command_events)})`],
        ['Active users', `${compact(overview.users)} (${deltaText(overview.users, overview.prior_users)})`],
        ['Servers', `${compact(overview.guilds)} (${deltaText(overview.guilds, overview.prior_guilds)})`],
        ['Errors', `${compact(overview.errors)} (${deltaText(overview.errors, overview.prior_errors)})`],
        ['Error rate', `${render.percent(overview.errors, overview.events)} (was ${render.percent(overview.prior_errors, overview.prior_events)})`],
        ['p95 latency', `${render.formatDuration(overview.p95_ms)} (${deltaText(overview.p95_ms, overview.prior_p95_ms)})`],
        ['CoinGecko credits', `${compact(overview.credits)} (${deltaText(overview.credits, overview.prior_credits)})`]
      ]))
    });

    // Top commands ----------------------------------------------------------
    const ranked = rankCommands(topNow, topPrior);
    embed.addFields({
      name: 'Top commands',
      value: render.codeBlock(render.renderTable(ranked, [
        { key: 'name', label: 'Command', width: 18 },
        { key: 'uses', label: 'Uses', width: 6, align: 'right', format: compact },
        { key: 'delta', label: 'Δ', width: 8 },
        { key: 'rank', label: 'Rank', width: 4 }
      ]))
    });

    // Coins -----------------------------------------------------------------
    const coins = coinLines({ topNow: coinsNow, topPrior: coinsPrior, momentum, newCoins });
    if (coins.length) {
      embed.addFields({ name: 'Coins', value: render.truncate(coins.join('\n'), 1000) });
    }

    // CoinGecko credits -----------------------------------------------------
    if (creditTotals) {
      const monthToDate = num(creditTotals.calls_month);
      const perDay = num(creditTotals.calls_24h);
      const projected = projectCredits(monthToDate, perDay, at);
      const cap = budget();
      const ratelimitedThisWeek = rateLimits ? num(rateLimits.ratelimited) : 0;
      const flagged = projected > cap || ratelimitedThisWeek > 0;

      const pairs = [
        ['Month to date', `${compact(monthToDate)} / ${compact(cap)} (${render.percent(monthToDate, cap, 0)})`],
        ['Projected', `${compact(projected)}${projected > cap ? ' over budget' : ''}`],
        ['Last 24h', `${compact(perDay)}/day`]
      ];
      if (creditMonth) {
        pairs.push(['vs last month here', deltaText(monthToDate, creditMonth.prior_month_same_point)]);
        pairs.push(['Last month total', compact(creditMonth.prior_month_total)]);
      }
      if (ratelimitedThisWeek > 0) pairs.push(['Rate limited', compact(ratelimitedThisWeek) + (isWeekly ? ' this week' : ` in ${days}d`)]);

      embed.addFields({
        name: flagged ? 'CoinGecko credits ⚠️' : 'CoinGecko credits',
        value: render.codeBlock(render.renderKeyValue(pairs))
      });
    }

    // Retention -------------------------------------------------------------
    if (churn) {
      embed.addFields({
        name: 'Retention',
        value: `**${compact(churn.retained)}** of **${compact(churn.active)}** active users were also here last ` +
          `period · **${compact(churn.churned)}** churned · **${compact(churn.resurrected)}** came back`
      });
    }

    // What users have set up ------------------------------------------------
    if (featureDelta && featureDelta.latest) {
      const latest = featureDelta.latest;
      const prior = featureDelta.prior;
      const line = (label, current, before) =>
        `${label} **${compact(current)}**` + (prior ? ` (${deltaText(current, before)})` : '');
      embed.addFields({
        name: 'Set up' + (prior ? ` · vs ${days} day${days === 1 ? '' : 's'} ago` : ''),
        value: [
          line('Price alerts', latest.alerts, prior && prior.alerts),
          line('Portfolios', latest.portfolio_users, prior && prior.portfolio_users),
          line('Scheduled posts', latest.schedules, prior && prior.schedules),
          line('Watchlists', latest.watchlists, prior && prior.watchlists)
        ].join(' · ')
      });
    }

    // AI features -----------------------------------------------------------
    if (aiNow.length || aiPrior.length) {
      const calls = rows => rows.reduce((sum, row) => sum + num(row.calls), 0);
      const cost = rows => rows.reduce((sum, row) => sum + num(row.cost_usd), 0);
      const usd = value => '$' + value.toFixed(2);
      const perFeature = aiNow.slice(0, 6).map(row => `${row.feature} ${compact(row.calls)} (~${usd(num(row.cost_usd))})`);
      embed.addFields({
        name: 'AI features',
        value: render.truncate(
          `**${compact(calls(aiNow))}** calls · about **${usd(cost(aiNow))}** (${deltaText(cost(aiNow), cost(aiPrior))})` +
          (perFeature.length ? '\n' + perFeature.join(' · ') : ''), 1000)
      });
    }

    // Lookups that found nothing ----------------------------------------------
    if (misses.length) {
      const top = misses.map(row => `\`${render.truncate(String(row.query || '').replace(/`/g, ''), 30)}\` ×${compact(row.misses)}` +
        (row.suggested && row.suggested !== 'none' ? ` → ${row.suggested}` : ''));
      embed.addFields({
        name: 'Coin lookups that found nothing',
        value: render.truncate(`**${compact(misses[0].total_misses)}** misses · ${top.join(' · ')}`, 1000)
      });
    }

    // What changed (AI) -------------------------------------------------------
    if (summarize) {
      const summary = await section('ai summary', () => summarize('digest', embedText(embed)), null);
      if (summary) embed.spliceFields(0, 0, { name: 'What changed', value: render.truncate(summary, 1000) });
    }
    fitEmbed(embed, ['Coin lookups that found nothing', 'AI features', 'Retention', 'Coins']);

    // Chart -----------------------------------------------------------------
    let files = [];
    try {
      if (charts && charts.isAvailable() && Array.isArray(series) && series.length >= 2) {
        const svg = charts.weekOverWeekChart({
          series,
          title: isWeekly ? 'This week vs last week' : `Last ${days}d vs prior ${days}d`,
          metricLabel: 'events'
        });
        const png = await charts.renderPng(svg);
        if (png) {
          files = [new AttachmentBuilder(png, { name: DIGEST_IMAGE_NAME })];
          embed.setImage('attachment://' + DIGEST_IMAGE_NAME);
        }
      }
    }
    catch (err) {
      // The chart is a bonus on top of the numbers; the digest goes out without it.
      logError('Usage digest: chart failed: ' + (err && err.message ? err.message : err));
      files = [];
    }

    return { embed, files };
  }

  /**
   * Builds and delivers the digest, recording the attempt as a system event.
   * Never throws.
   * @returns {Promise<boolean>} whether it was sent
   */
  async function sendWeeklyDigest() {
    const params = { days: resolved.digest.days, timezone: resolved.digest.timezone };
    try {
      const { embed, files } = await buildWeeklyDigest(params);
      await send({ embeds: [embed], files });
      telemetry.recordSystemEvent('usage-digest', { params, outcome: 'ok' });
      log('Sent the weekly usage digest.');
      return true;
    }
    catch (err) {
      logError('Weekly usage digest failed: ' + (err && err.message ? err.message : err));
      try {
        telemetry.recordSystemEvent('usage-digest', { params, outcome: 'error', error: err });
      }
      catch {
        // telemetry is fire-and-forget by contract; nothing more to do
      }
      return false;
    }
  }

  /* ------------------------------------------------------------------------
   *  Daily error summary
   * ---------------------------------------------------------------------- */

  /**
   * The last day's failures: failed commands from telemetry, the bot's own error log collapsed,
   * and an AI read of both when AI is configured. The watchdog catches a spike as it happens;
   * this is the calmer look at everything that went wrong, including what never spiked.
   * @param {{hours?: number}} [options]
   * @returns {Promise<{embed: object, telemetryErrors: number, logLines: number}|null>} null when
   *          nothing failed and the log is clean
   */
  async function buildErrorSummary({ hours = resolved.errorSummary.hours } = {}) {
    hours = clamp(hours, 1, 24 * 7, 24);
    const sinceMs = now().getTime() - hours * 3600e3;
    const [errors, logTail] = await Promise.all([
      section('errors', () => reports.getErrors(hours / 24, 15, { hours }), []),
      section('error log', () => (readErrorLog ? readErrorLog(sinceMs) : null), null)
    ]);
    const telemetryErrors = num(errors[0]?.total_occurrences) || errors.reduce((sum, row) => sum + num(row.occurrences), 0);
    const logLines = logTail ? num(logTail.total) : 0;
    if (telemetryErrors === 0 && logLines === 0) return null;

    const title = hours === 24 ? 'Daily error summary' : `Error summary (${hours}h)`;
    const embed = embeds.usageEmbed(title, Math.max(1, Math.round(hours / 24)), resolved.errorSummary.timezone);
    if (hours !== 24) {
      embed.setFooter({ text: `Last ${hours} hour${hours === 1 ? '' : 's'} · ${resolved.errorSummary.timezone || 'UTC'} · TsukiBot telemetry` });
    }
    embed.setColor(COLOR_WARNING);

    const errorRows = errors.slice(0, 10).map(row => ({ command: row.command, kind: row.error_kind, count: row.occurrences }));
    embed.addFields({
      name: `Failed commands and jobs · ${compact(telemetryErrors)}`,
      value: errorRows.length
        ? render.codeBlock(render.renderTable(errorRows, [
          { key: 'command', label: 'Where', width: 16 },
          { key: 'kind', label: 'Error', width: 34 },
          { key: 'count', label: 'Count', width: 5, align: 'right', format: compact }
        ]))
        : 'None recorded.'
    });
    if (logTail && logLines > 0) {
      embed.addFields({
        name: `Error log · ${compact(logLines)} lines, ${compact(logTail.distinct)} distinct`,
        value: render.codeBlock(logTail.text.split('\n').filter(line => !line.startsWith('    ')).slice(0, 8).join('\n'))
      });
    }

    let summary = null;
    if (summarize) {
      const facts = [
        `Failed commands and jobs in the last ${hours} hours (where | error kind | count | users affected):`,
        errors.length ? errors.map(row => `${row.command} | ${row.error_kind} | ${num(row.occurrences)} | ${num(row.users_affected)}`).join('\n') : 'none',
        '',
        `Error log, last ${hours} hours (count x line, first stack frame indented):`,
        logTail && logTail.text ? logTail.text : 'empty'
      ].join('\n');
      summary = await section('ai error summary', () => summarize('errors', facts), null);
    }
    embed.setDescription(summary
      ? render.truncate(summary, 3000)
      : (summarize ? 'The AI summary is unavailable right now; the raw counts are below.' : 'The raw counts are below.'));
    fitEmbed(embed, ['Error log']);
    return { embed, telemetryErrors, logLines };
  }

  /**
   * Builds and delivers the error summary when there is anything to report. Never throws.
   * @returns {Promise<boolean>} whether it was sent
   */
  async function sendErrorSummary() {
    try {
      const summary = await buildErrorSummary();
      if (!summary) {
        log('Daily error summary: nothing failed, so nothing was sent.');
        return false;
      }
      await send({ embeds: [summary.embed] });
      telemetry.recordSystemEvent('error-summary', {
        params: { telemetry_errors: summary.telemetryErrors, log_lines: summary.logLines },
        outcome: 'ok'
      });
      log('Sent the daily error summary.');
      return true;
    }
    catch (err) {
      logError('Daily error summary failed: ' + (err && err.message ? err.message : err));
      try {
        telemetry.recordSystemEvent('error-summary', { outcome: 'error', error: err });
      }
      catch {
        // telemetry is fire-and-forget by contract
      }
      return false;
    }
  }

  /* ------------------------------------------------------------------------
   *  Watchdog
   * ---------------------------------------------------------------------- */

  const w = resolved.watchdog;
  let lastDropped = null;          // writer drop count at the previous check; null until the first
  // condition key -> ISO time it last fired. A rolling 24 h cooldown, not a calendar day: the
  // checks look back 24 h, so a per-day reset (UTC midnight is 18:00 in Central time) re-reported
  // the same single 429 an hour after the first alert.
  const fired = new Map();
  const COOLDOWN_MS = 24 * 60 * 60 * 1000;

  /**
   * Evaluates every condition and returns the ones that are tripped and have not
   * fired in the last 24 hours. Marking happens here, not on send, so two callers in
   * the same minute cannot both get the same alert.
   *
   * With force, every tripped condition is returned regardless of the debounce
   * and nothing is marked or baselined: that is the on-demand /usage watchdog,
   * which must neither hide a condition the scheduler already reported today
   * nor suppress the scheduler's next report.
   * @param {{force?: boolean}} [options]
   * @returns {Promise<Array<{key: string, severity: 'warning'|'critical', title: string, detail: string}>>}
   */
  async function checkWatchdog({ force = false } = {}) {
    const at = now();
    const alerts = [];

    const cooling = (key) => fired.has(key) && at.getTime() - Date.parse(fired.get(key)) < COOLDOWN_MS;

    // Expired entries are spent; drop them so the map never grows past the key count.
    if (!force) for (const key of [...fired.keys()]) if (!cooling(key)) fired.delete(key);

    const raise = (key, severity, title, detail) => {
      if (!force) {
        if (cooling(key)) return;
        fired.set(key, at.toISOString());
      }
      alerts.push({ key, severity, title, detail });
    };

    const check = async (name, fn) => {
      try {
        await fn();
      }
      catch (err) {
        logError(`Usage watchdog: ${name} check failed: ` + (err && err.message ? err.message : err));
      }
    };

    // 1. Dropped batches - in memory, no SQL, and first, because when the
    //    database is down this is the only check that can still speak.
    try {
      const stats = telemetry.getWriterStats ? telemetry.getWriterStats() : null;
      const dropped = stats ? num(stats.dropped) : 0;
      if (force) {
        // A manual run reports the total since restart and leaves the scheduler's baseline alone.
        if (dropped > 0) {
          raise('dropped-batches', 'critical', 'Telemetry batches dropped',
            `**${compact(dropped)}** events have been dropped since the last restart. The usual cause ` +
            'is the database being unreachable, in which case every report is stale too.');
        }
      }
      else {
        if (lastDropped === null) lastDropped = dropped;
        else if (dropped > lastDropped) {
          raise('dropped-batches', 'critical', 'Telemetry batches dropped',
            `**${compact(dropped - lastDropped)}** events were dropped since the last check ` +
            `(${compact(dropped)} since the last restart). The usual cause is the database being ` +
            'unreachable, in which case every report and the other checks here are stale too.');
        }
        lastDropped = dropped;
      }
    }
    catch (err) {
      logError('Usage watchdog: writer stats unavailable: ' + (err && err.message ? err.message : err));
    }

    // 2. Error-rate spike.
    await check('error-spike', async () => {
      const r = (await reports.getErrorRateWindows(w.errorWindowHours)) || {};
      const recentEvents = num(r.recent_events);
      const recentErrors = num(r.recent_errors);
      const baselineEvents = num(r.baseline_events);
      const baselineErrors = num(r.baseline_errors);
      const recentRate = recentEvents > 0 ? recentErrors / recentEvents : 0;
      const baselineRate = baselineEvents > 0 ? baselineErrors / baselineEvents : 0;
      const threshold = Math.max(baselineRate * w.errorRateMultiplier, w.errorRateFloor);

      if (recentEvents >= w.minEvents && recentErrors >= w.minErrors && recentRate >= threshold) {
        let kinds = [];
        try {
          kinds = (await reports.getRecentErrorKinds(w.errorWindowHours, 3)) || [];
        }
        catch (err) {
          logError('Usage watchdog: error kinds unavailable: ' + (err && err.message ? err.message : err));
        }
        const lines = kinds.map(k =>
          `• ${k.command || '?'} · ${k.error_kind || 'unknown'} ×${num(k.occurrences)} ` +
          `(${num(k.users_affected)} user${num(k.users_affected) === 1 ? '' : 's'})`);
        raise('error-spike', 'critical', 'Error rate spike',
          `**${render.percent(recentErrors, recentEvents)}** of commands failed in the last ` +
          `${w.errorWindowHours}h (${recentErrors} of ${recentEvents}) against a 7-day baseline of ` +
          `${render.percent(baselineErrors, baselineEvents)}.` +
          (lines.length ? '\n' + lines.join('\n') : ''));
      }
    });

    // 3. Latency regression.
    await check('latency-regression', async () => {
      const rows = (await reports.getLatencyRegressions(w.latencyWindowHours, w.latencyMinSamples)) || [];
      const tripped = rows.filter(row => {
        const recent = num(row.recent_p95_ms);
        const baseline = num(row.baseline_p95_ms);
        return recent >= baseline * w.latencyMultiplier && recent >= w.latencyFloorMs;
      });
      if (tripped.length) {
        const lines = tripped.slice(0, 5).map(row =>
          `• ${row.command || '?'} p95 ${render.formatDuration(num(row.recent_p95_ms))} ` +
          `(was ${render.formatDuration(num(row.baseline_p95_ms))})`);
        raise('latency-regression', 'warning', 'Latency regression',
          `p95 over the last ${w.latencyWindowHours}h is at least ${w.latencyMultiplier}× the 7-day ` +
          `baseline for ${tripped.length} command${tripped.length === 1 ? '' : 's'}:\n` + lines.join('\n'));
      }
    });

    // 4. CoinGecko rate limiting.
    await check('rate-limited', async () => {
      const r = (await reports.getRecentRateLimits(w.rateLimitWindowHours)) || {};
      const count = num(r.ratelimited);
      if (count > 0) {
        raise('rate-limited', 'warning', 'CoinGecko rate limited',
          `**${compact(count)}** CoinGecko call${count === 1 ? ' was' : 's were'} rate limited in the last ` +
          `${w.rateLimitWindowHours}h (last ${render.formatRelative(r.last_seen, at)}). ` +
          'A 429 still spends the credit and returns nothing.');
      }
    });

    // 5. Credit budget.
    await check('credit-budget', async () => {
      const totals = (await reports.getApiCreditTotals()) || {};
      const monthToDate = num(totals.calls_month);
      const perDay = num(totals.calls_24h);
      const projected = projectCredits(monthToDate, perDay, at);
      const cap = budget();
      if (projected > cap || monthToDate > cap) {
        const daysLeft = utcDaysRemaining(at);
        raise('credit-budget', 'critical', 'CoinGecko credit budget',
          `Month to date **${compact(monthToDate)}** of **${compact(cap)}** ` +
          `(${render.percent(monthToDate, cap, 0)}) · projected **${compact(projected)}** at the last 24h ` +
          `rate of ${compact(perDay)}/day with ${daysLeft} day${daysLeft === 1 ? '' : 's'} left` +
          (monthToDate > cap ? ' · **already over budget**' : '') + '.');
      }
    });

    return alerts;
  }

  /**
   * One embed for a batch of alerts: a field per condition, red if anything is
   * critical, amber otherwise.
   * @param {Array<{key: string, severity: string, title: string, detail: string}>} alerts
   * @returns {EmbedBuilder}
   */
  function buildWatchdogEmbed(alerts) {
    const list = Array.isArray(alerts) ? alerts : [];
    const critical = list.some(a => a.severity === 'critical');
    const embed = new EmbedBuilder()
      .setTitle('⚠️ Usage watchdog')
      .setColor(critical ? COLOR_CRITICAL : COLOR_WARNING)
      .setDescription(`${list.length} condition${list.length === 1 ? '' : 's'} tripped.`)
      .setFooter({ text: 'TsukiBot telemetry watchdog · fires at most once per condition every 24 h' })
      .setTimestamp();
    for (const alert of list.slice(0, 25)) {
      embed.addFields({
        name: render.truncate(`${alert.severity === 'critical' ? '🔴' : '🟠'} ${alert.title || alert.key}`, 256),
        value: render.truncate(alert.detail || '-', 1024)
      });
    }
    return embed;
  }

  /**
   * Checks, sends if anything tripped, records the firing. Never throws.
   * @returns {Promise<Array<object>>} the alerts that were sent (empty when none or on failure)
   */
  async function runWatchdog() {
    const prevDropped = lastDropped;
    let alerts;
    try {
      alerts = await checkWatchdog();
    }
    catch (err) {
      logError('Usage watchdog failed: ' + (err && err.message ? err.message : err));
      return [];
    }
    if (alerts.length === 0) return alerts;

    const conditions = alerts.map(a => a.key);
    try {
      await send({ embeds: [buildWatchdogEmbed(alerts)] });
      telemetry.recordSystemEvent('usage-watchdog', { params: { conditions }, outcome: 'ok' });
      log('Usage watchdog fired: ' + conditions.join(', '));
      return alerts;
    }
    catch (err) {
      // Delivery failed, so the conditions have not actually been reported: release the debounce
      // (and restore the dropped-events baseline) so the next run can deliver them.
      for (const key of conditions) fired.delete(key);
      if (conditions.includes('dropped-batches')) lastDropped = prevDropped;
      logError('Usage watchdog could not send: ' + (err && err.message ? err.message : err));
      try {
        telemetry.recordSystemEvent('usage-watchdog', { params: { conditions }, outcome: 'error', error: err });
      }
      catch {
        // fire-and-forget
      }
      return [];
    }
  }

  /* ------------------------------------------------------------------------
   *  Scheduling helpers and test seams
   * ---------------------------------------------------------------------- */

  /**
   * node-schedule's {rule, tz} form for the digest: once a week at the
   * configured local hour.
   * @returns {{rule: string, tz: string}}
   */
  function digestRule() {
    const d = resolved.digest;
    const minute = clamp(d.minute, 0, 59, 0);
    const hour = clamp(d.hour, 0, 23, DEFAULT_CONFIG.digest.hour);
    const dayOfWeek = clamp(d.dayOfWeek, 0, 6, DEFAULT_CONFIG.digest.dayOfWeek);
    return { rule: `${minute} ${hour} * * ${dayOfWeek}`, tz: d.timezone || 'UTC' };
  }

  /**
   * node-schedule's {rule, tz} form for the error summary: daily at the configured local hour.
   * @returns {{rule: string, tz: string}}
   */
  function errorSummaryRule() {
    const e = resolved.errorSummary;
    const hour = clamp(e.hour, 0, 23, DEFAULT_CONFIG.errorSummary.hour);
    return { rule: `0 ${hour} * * *`, tz: e.timezone || 'UTC' };
  }

  /**
   * Cron string for the watchdog: every N minutes, N clamped to 5..60.
   * @returns {string}
   */
  function watchdogRule() {
    const n = clamp(resolved.watchdog.intervalMinutes, 5, 60, DEFAULT_CONFIG.watchdog.intervalMinutes);
    return n === 60 ? '0 * * * *' : `*/${n} * * * *`;
  }

  /** Snapshot of the debounce map and drop baseline, for tests and diagnostics. */
  function debounceState() {
    return { fired: Object.fromEntries(fired), lastDropped };
  }

  /** Forgets every debounce and the drop baseline. */
  function resetDebounce() {
    fired.clear();
    lastDropped = null;
  }

  return {
    buildWeeklyDigest,
    sendWeeklyDigest,
    buildErrorSummary,
    sendErrorSummary,
    errorSummaryRule,
    checkWatchdog,
    buildWatchdogEmbed,
    runWatchdog,
    digestRule,
    watchdogRule,
    debounceState,
    resetDebounce,
    get config() {
      return resolved;
    }
  };
}

module.exports = {
  createInsights,
  DEFAULT_CONFIG,
  EMBED_TOTAL_LIMIT,
  deltaText,
  embedLength,
  fitEmbed
};
