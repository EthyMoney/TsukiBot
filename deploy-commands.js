/* ------------------------------------------------------------------------
 *
 *                        TsukiBot - deploy-commands.js
 *
 * Registers (or refreshes) all of TsukiBot's slash commands with Discord.
 *
 * Usage:
 *   node deploy-commands.js                 Register commands GLOBALLY (prod token)
 *   node deploy-commands.js --dev           Register commands GLOBALLY (dev token)
 *   node deploy-commands.js --guild <id>    Register to a single guild (instant, prod token)
 *   node deploy-commands.js --dev --guild <id>  Register to a single guild using dev token
 *
 * Notes:
 *   - Global command updates can take up to an hour to propagate across Discord.
 *   - Guild command updates are instant, so use --guild while developing/testing.
 *   - The bot token is read from common/keys.api (token / devToken fields).
 *
 * Owner-only commands (see OWNER_ONLY_COMMANDS) are NOT registered globally. A global command is
 * visible to every administrator in every server the bot is in, and to everyone in DMs, because
 * default_member_permissions is only a default that server admins can override and it does not
 * apply to DMs at all. Registering those commands to a single guild means they do not exist
 * anywhere else, which is a real restriction rather than a hidden one.
 *
 * The owner guild is read from OWNER_GUILD_ID or the "ownerGuild" field in common/keys.api, so a
 * specific server ID never has to live in this file.
 *
 * ------------------------------------------------------------------------ */

'use strict';

const fs = require('fs');
const path = require('path');
const { REST, Routes, SlashCommandBuilder, PermissionFlagsBits, ChannelType, InteractionContextType } = require('discord.js');

const SNOWFLAKE_RE = /^\d{17,20}$/;

function isValidSnowflake(value) {
  return typeof value === 'string' && SNOWFLAKE_RE.test(value);
}

/**
 * Parses CLI flags strictly so a typo or missing value after --guild can never
 * fall through and overwrite global production commands.
 * @param {string[]} argv
 * @returns {{ useDevToken: boolean, guildId: string|null, clearGuildId: string|null }}
 */
function parseArgs(argv = process.argv.slice(2)) {
  let useDevToken = false;
  let guildId = null;
  let clearGuildId = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dev') {
      useDevToken = true;
    } else if (arg === '--guild' || arg.startsWith('--guild=')) {
      const value = arg.startsWith('--guild=') ? arg.slice('--guild='.length) : argv[++i];
      if (!isValidSnowflake(value)) {
        throw new Error(`--guild requires a valid Discord guild ID snowflake, got: ${value ?? '(missing)'}`);
      }
      guildId = value;
    } else if (arg === '--clear-guild' || arg.startsWith('--clear-guild=')) {
      const value = arg.startsWith('--clear-guild=') ? arg.slice('--clear-guild='.length) : argv[++i];
      if (!isValidSnowflake(value)) {
        throw new Error(`--clear-guild requires a valid Discord guild ID snowflake, got: ${value ?? '(missing)'}`);
      }
      clearGuildId = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (guildId && clearGuildId) {
    throw new Error('--guild and --clear-guild cannot be used together.');
  }

  return { useDevToken, guildId, clearGuildId };
}

// Commands that must never be registered globally. See the header for why a guild-scoped command
// is a genuine restriction and default_member_permissions is not.
const OWNER_ONLY_COMMANDS = new Set(['usage']);

function keysFilePath() {
  return process.env.TSUKIBOT_KEYS_FILE || path.join(__dirname, 'common', 'keys.api');
}

/**
 * Reads the keys file, or an empty object if absent. Throws on malformed JSON
 * rather than silently discarding ownerGuild or tokens.
 * @returns {object}
 */
function readKeys() {
  const keysPath = keysFilePath();
  if (!fs.existsSync(keysPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(keysPath, 'utf8'));
  }
  catch (err) {
    throw new Error(`Failed to parse keys file at ${keysPath}: ${err.message}`, { cause: err });
  }
}

// Reads the bot token, preferring an environment variable so this works in Docker/CI without a
// keys file. Called only on a direct run, so requiring this module never exits the process.
function loadToken(useDevToken) {
  const envToken = useDevToken ? process.env.TSUKIBOT_DEV_TOKEN : process.env.TSUKIBOT_TOKEN;
  if (envToken) return envToken;

  const keysPath = keysFilePath();
  if (!fs.existsSync(keysPath)) {
    console.error(`ERROR: keys file not found at ${keysPath}. Set up your keys file first (see docs/How to set up keys file.txt).`);
    process.exit(1);
  }
  const keys = readKeys();
  const token = useDevToken ? keys.devToken : keys.token;
  if (!token) {
    console.error(`ERROR: ${useDevToken ? 'devToken' : 'token'} is missing from ${keysPath}.`);
    process.exit(1);
  }
  return token;
}

/**
 * The guild that owner-only commands are registered to.
 * @returns {string|null} null when unconfigured; throws if configured to a non-snowflake
 */
function resolveOwnerGuildId() {
  const raw = process.env.OWNER_GUILD_ID || readKeys().ownerGuild;
  if (raw === undefined || raw === null || raw === '') return null;
  const id = String(raw).trim();
  if (!isValidSnowflake(id)) {
    throw new Error(`ownerGuild / OWNER_GUILD_ID must be a valid Discord guild ID snowflake, got: ${id}`);
  }
  return id;
}

// Supported exchanges for the /price command
const priceExchangeChoices = [
  { name: 'Coinbase', value: 'coinbase' },
  { name: 'Binance', value: 'binance' },
  { name: 'Kraken', value: 'kraken' },
  { name: 'Bitfinex', value: 'bitfinex' },
  { name: 'BitMEX', value: 'bitmex' },
  { name: 'Poloniex', value: 'poloniex' }
];

// ---- Command definitions ----
const commands = [
  new SlashCommandBuilder()
    .setName('c')
    .setDescription('Generate a TradingView chart for a trading pair.')
    .addStringOption(o => o.setName('query').setDescription('Pair + optional exchange/interval/indicators, e.g. "ethusd binance 4h rsi macd"').setRequired(true).setMaxLength(180))
    .addBooleanOption(o => o.setName('private').setDescription('Only show the chart and controls to you')),

  new SlashCommandBuilder()
    .setName('cg')
    .setDescription('Get CoinGecko prices by ticker(s) or token contract address.')
    .addStringOption(o => o.setName('coins').setDescription('Tickers, exact IDs like id:bitcoin, or a contract address').setRequired(true).setAutocomplete(true).setMaxLength(500))
    .addStringOption(o => o.setName('network').setDescription('Optional contract network such as eth or base').setMaxLength(40)),

  new SlashCommandBuilder()
    .setName('price')
    .setDescription('Get a coin price from a specific exchange.')
    .addStringOption(o => o.setName('exchange').setDescription('Exchange to query').setRequired(true).addChoices(...priceExchangeChoices))
    .addStringOption(o => o.setName('coin').setDescription('Base coin ticker, e.g. "eth"').setRequired(true).setMaxLength(24))
    .addStringOption(o => o.setName('vs').setDescription('Quote currency, e.g. "usd" (optional)').setRequired(false).setMaxLength(24)),

  new SlashCommandBuilder()
    .setName('cmc')
    .setDescription('Get CoinMarketCap prices for one or more coins.')
    .addStringOption(o => o.setName('coins').setDescription('Space-separated tickers, e.g. "btc eth"').setRequired(true).setMaxLength(500)),

  new SlashCommandBuilder()
    .setName('cc')
    .setDescription('Get CryptoCompare prices for one or more coins.')
    .addStringOption(o => o.setName('coins').setDescription('Space-separated tickers, e.g. "btc eth"').setRequired(true).setMaxLength(500)),

  new SlashCommandBuilder()
    .setName('stocks')
    .setDescription('Get the current market price for a stock ticker.')
    .addStringOption(o => o.setName('symbol').setDescription('Stock ticker symbol, e.g. "AAPL"').setRequired(true).setMaxLength(16)),

  new SlashCommandBuilder().setName('stats').setDescription('Show TsukiBot session statistics.'),
  new SlashCommandBuilder().setName('help').setDescription('Browse commands and see which features are available.')
    .addStringOption(o => o.setName('topic').setDescription('Command name').setAutocomplete(true).setMaxLength(32)),
  new SlashCommandBuilder().setName('watchlist').setDescription('Show your saved coin watchlist (use /tbpa-add or /tbpa-remove to edit).'),
  new SlashCommandBuilder().setName('privacy').setDescription('Review data use or start a deletion request.')
    .addBooleanOption(o => o.setName('erase').setDescription('Request deletion of personal data after confirmation')),
  new SlashCommandBuilder().setName('fg').setDescription('Show the current crypto Fear & Greed index.'),
  new SlashCommandBuilder()
    .setName('funding')
    .setDescription('Show perpetual swap funding rates across Binance, Bybit, OKX, and BitMEX.')
    .addStringOption(o => o.setName('coin').setDescription('Coin ticker, e.g. "btc" (defaults to BTC)').setRequired(false).setAutocomplete(true)),
  new SlashCommandBuilder().setName('ls').setDescription('Show Binance long/short position ratios.'),
  new SlashCommandBuilder().setName('gas').setDescription('Show current Ethereum gas prices.'),
  new SlashCommandBuilder().setName('hmap').setDescription('Show the Coin360 crypto market heatmap.'),
  new SlashCommandBuilder().setName('movers').setDescription('Show the biggest 24h gainers and losers.'),
  new SlashCommandBuilder().setName('trending').setDescription('Show the coins people are searching for most right now.'),
  new SlashCommandBuilder().setName('brief').setDescription('Get a short written summary of what the market is doing right now.'),

  new SlashCommandBuilder()
    .setName('why')
    .setDescription('Find out why a coin\'s price moved recently, with news sources. Written by AI.')
    .addStringOption(o => o.setName('coin').setDescription('Coin ticker, name, or rank').setRequired(true).setAutocomplete(true)),

  new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Ask a question about crypto markets, answered by AI from live data.')
    .addStringOption(o => o.setName('question').setDescription('e.g. "Which top 20 coin did worst this week?"').setRequired(true).setMaxLength(300)),

  new SlashCommandBuilder()
    .setName('ath')
    .setDescription('Show a coin\'s all-time high and low, and how far it is from each.')
    .addStringOption(o => o.setName('coin').setDescription('Coin ticker, name, or rank').setRequired(true).setAutocomplete(true)),

  new SlashCommandBuilder()
    .setName('compare')
    .setDescription('Compare two coins, including what one would be worth at the other\'s market cap.')
    .addStringOption(o => o.setName('coin1').setDescription('First coin').setRequired(true).setAutocomplete(true))
    .addStringOption(o => o.setName('coin2').setDescription('Second coin').setRequired(true).setAutocomplete(true)),

  new SlashCommandBuilder()
    .setName('info')
    .setDescription('Get a coin\'s description and purpose.')
    .addStringOption(o => o.setName('coin').setDescription('Coin ticker, name, or rank').setRequired(true).setAutocomplete(true)),

  new SlashCommandBuilder()
    .setName('mc')
    .setDescription('Get total market cap, or market cap data for a specific coin.')
    .addStringOption(o => o.setName('coin').setDescription('Coin ticker, name, or rank (optional)').setRequired(false).setAutocomplete(true)),

  new SlashCommandBuilder()
    .setName('convert')
    .setDescription('Convert an amount of one coin/currency into another at CoinGecko rates.')
    .addNumberOption(o => o.setName('amount').setDescription('Amount to convert').setRequired(true).setMinValue(0))
    .addStringOption(o => o.setName('from').setDescription('Coin/currency to convert from').setRequired(true).setAutocomplete(true).setMaxLength(100))
    .addStringOption(o => o.setName('to').setDescription('Coin/currency to convert to').setRequired(true).setAutocomplete(true).setMaxLength(100)),

  new SlashCommandBuilder()
    .setName('translate')
    .setDescription('Translate text into English, or into another language you choose.')
    .addStringOption(o => o.setName('text').setDescription('Text to translate').setRequired(true).setMaxLength(1000))
    .addStringOption(o => o.setName('to').setDescription('Language to translate into (default English)').setRequired(false).setMaxLength(40)),

  new SlashCommandBuilder()
    .setName('eth')
    .setDescription('Look up an Ethereum address balance, transaction, or ENS name.')
    .addStringOption(o => o.setName('query').setDescription('ETH address (0x...), tx hash (0x...), or ENS name (name.eth)').setRequired(true).setMaxLength(255)),

  new SlashCommandBuilder().setName('invite').setDescription('Get a link to add TsukiBot to your server.'),
  new SlashCommandBuilder().setName('github').setDescription('Get a link to TsukiBot\'s source code on GitHub.'),
  new SlashCommandBuilder().setName('donate').setDescription('Show donation addresses to support TsukiBot.'),

  new SlashCommandBuilder()
    .setName('avatar')
    .setDescription('Show a user\'s avatar.')
    .addUserOption(o => o.setName('user').setDescription('User to show the avatar of (defaults to you)').setRequired(false)),

  new SlashCommandBuilder().setName('id').setDescription('Get your Discord user ID.'),
  new SlashCommandBuilder().setName('pop').setDescription('Show prices of the top 10 coins by market cap.'),

  new SlashCommandBuilder().setName('tbpa').setDescription('Show your personal coin price array.'),

  new SlashCommandBuilder()
    .setName('tbpa-add')
    .setDescription('Add one or more coins to your personal price array.')
    .addStringOption(o => o.setName('coins').setDescription('Space-separated tickers to add').setRequired(true).setMaxLength(500)),

  new SlashCommandBuilder()
    .setName('tbpa-remove')
    .setDescription('Remove one or more coins from your personal price array.')
    .addStringOption(o => o.setName('coins').setDescription('Space-separated tickers to remove').setRequired(true).setMaxLength(500)),

  new SlashCommandBuilder()
    .setName('schedule')
    .setDescription('Set up recurring market posts in a channel.')
    // Server-configuration command, so restrict it to members who can manage the server.
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(s => s.setName('create').setDescription('Schedule a recurring post.')
      .addStringOption(o => o.setName('command').setDescription('What to post').setRequired(true).addChoices(
        { name: 'Market heatmap', value: 'hmap' },
        { name: 'Fear & Greed index', value: 'fg' },
        { name: 'Biggest 24h movers', value: 'movers' },
        { name: 'Trending coins', value: 'trending' },
        { name: 'Top 10 coins', value: 'pop' },
        { name: 'Prices for specific coins', value: 'cg' },
        { name: 'AI market brief (hourly or less often)', value: 'brief' }
      ))
      .addChannelOption(o => o.setName('channel').setDescription('Channel to post in').setRequired(true)
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
      .addStringOption(o => o.setName('every').setDescription('How often to post').setRequired(true).addChoices(
        { name: 'Every 30 minutes', value: '30m' },
        { name: 'Hourly', value: '1h' },
        { name: 'Every 4 hours', value: '4h' },
        { name: 'Every 12 hours', value: '12h' },
        { name: 'Daily', value: 'daily' }
      ))
      .addStringOption(o => o.setName('coins').setDescription('Coins for a price post, use id:bitcoin for an exact match').setMaxLength(200))
      .addStringOption(o => o.setName('timezone').setDescription('Daily posts only. IANA time zone such as America/Chicago').setMaxLength(80))
      .addStringOption(o => o.setName('at').setDescription('Daily posts only. Local time in HH:MM format').setMinLength(5).setMaxLength(5)))
    .addSubcommand(s => s.setName('preview').setDescription('Preview a scheduled post.')
      .addIntegerOption(o => o.setName('id').setDescription('Job ID from /schedule list').setRequired(true).setMinValue(1)))
    .addSubcommand(s => s.setName('pause').setDescription('Pause a scheduled post.')
      .addIntegerOption(o => o.setName('id').setDescription('Job ID from /schedule list').setRequired(true).setMinValue(1)))
    .addSubcommand(s => s.setName('resume').setDescription('Resume a scheduled post.')
      .addIntegerOption(o => o.setName('id').setDescription('Job ID from /schedule list').setRequired(true).setMinValue(1)))
    .addSubcommand(s => s.setName('list').setDescription('Show this server\'s scheduled posts.'))
    .addSubcommand(s => s.setName('delete').setDescription('Remove a scheduled post.')
      .addIntegerOption(o => o.setName('id').setDescription('Job ID (from /schedule list)').setRequired(true).setMinValue(1))),

  new SlashCommandBuilder()
    .setName('portfolio')
    .setDescription('Track your holdings and see what they are worth.')
    .addSubcommand(s => s.setName('show').setDescription('Show your portfolio value and 24h change.'))
    .addSubcommand(s => s.setName('set').setDescription('Set (or remove, with amount 0) how much of a coin you hold.')
      .addStringOption(o => o.setName('coin').setDescription('Coin ticker or name').setRequired(true).setAutocomplete(true))
      .addNumberOption(o => o.setName('amount').setDescription('How much you hold (0 removes it)').setRequired(true).setMinValue(0))
      .addNumberOption(o => o.setName('cost').setDescription('Average purchase price in USD per coin').setMinValue(0)))
    .addSubcommand(s => s.setName('remove').setDescription('Remove a holding, including delisted assets.')
      .addStringOption(o => o.setName('coin').setDescription('Saved coin').setRequired(true).setAutocomplete(true)))
    .addSubcommand(s => s.setName('export').setDescription('Download a private CSV of your holdings and price coverage.'))
    .addSubcommand(s => s.setName('clear').setDescription('Remove every holding from your portfolio.')),

  new SlashCommandBuilder()
    .setName('alert')
    .setDescription('Get a DM when a coin hits a price you choose.')
    .addSubcommand(s => s.setName('add').setDescription('Set a new price alert.')
      .addStringOption(o => o.setName('coin').setDescription('Coin ticker or name').setRequired(true).setAutocomplete(true))
      .addNumberOption(o => o.setName('price').setDescription('Target price in USD').setRequired(true).setMinValue(0))
      .addBooleanOption(o => o.setName('repeat').setDescription('Re-arm after crossing back past the threshold'))
      .addBooleanOption(o => o.setName('fast').setDescription('Try one-minute samples while the server has spare alert requests')))
    .addSubcommand(s => s.setName('history').setDescription('View recent private deliveries and failures.'))
    .addSubcommand(s => s.setName('test').setDescription('Check whether TsukiBot can DM you.'))
    .addSubcommand(s => s.setName('retry').setDescription('Retry a failed alert DM.')
      .addIntegerOption(o => o.setName('id').setDescription('Delivery ID from history').setRequired(true).setMinValue(1)))
    .addSubcommand(s => s.setName('snooze').setDescription('Temporarily stop checking an active alert.')
      .addIntegerOption(o => o.setName('id').setDescription('Alert ID from list').setRequired(true).setMinValue(1))
      .addIntegerOption(o => o.setName('minutes').setDescription('Snooze duration').setRequired(true).setMinValue(1).setMaxValue(525600)))
    .addSubcommand(s => s.setName('list').setDescription('Show your active price alerts.'))
    .addSubcommand(s => s.setName('remove').setDescription('Remove one of your price alerts.')
      .addIntegerOption(o => o.setName('id').setDescription('Alert ID (from /alert list)').setRequired(true).setMinValue(1))),

  new SlashCommandBuilder()
    .setName('tag')
    .setContexts(InteractionContextType.Guild)
    .setDescription('Create, view, list, or delete server image tags.')
    .addSubcommand(s => s.setName('view').setDescription('View a tag.')
      .addStringOption(o => o.setName('name').setDescription('Tag name').setMaxLength(48).setRequired(true)))
    .addSubcommand(s => s.setName('create').setDescription('Create a new tag.')
      .addStringOption(o => o.setName('name').setDescription('Tag name').setMaxLength(48).setRequired(true))
      .addStringOption(o => o.setName('link').setDescription('Tag image/link URL').setMaxLength(1000).setRequired(true)))
    .addSubcommand(s => s.setName('delete').setDescription('Delete a tag.')
      .addStringOption(o => o.setName('name').setDescription('Tag name').setMaxLength(48).setRequired(true)))
    .addSubcommand(s => s.setName('list').setDescription('List all tags in this server.')),

  // Usage telemetry. Deployed only to ownerGuild (see OWNER_ONLY_COMMANDS above); Administrator
  // keeps it out of non-admin pickers inside that guild, while the real gate checks application
  // owner / botAdmins / dataAdmins in main.js.
  new SlashCommandBuilder()
    .setName('usage')
    .setDescription('Bot owner only: usage telemetry and metrics.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    // Every report reply carries window buttons (7d/30d/90d/1y + refresh) and a menu to jump
    // between reports, so the options here only set the starting point. "days", "limit" and
    // "timezone" fall back to the "usage.defaults" section of keys.api when omitted.
    .addSubcommand(s => s.setName('overview').setDescription('Headline numbers: volume, reach, reliability, speed, and the daily trend.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addStringOption(o => o.setName('timezone').setDescription('IANA timezone for daily buckets (default from keys.api, else UTC)'))
      .addBooleanOption(o => o.setName('compare').setDescription('Also show the change against the window before this one')))
    .addSubcommand(s => s.setName('commands').setDescription('Most used commands.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addIntegerOption(o => o.setName('limit').setDescription('How many to list (default 15)').setMinValue(1).setMaxValue(50))
      .addBooleanOption(o => o.setName('include_searches').setDescription('Count autocomplete searches as uses too'))
      .addBooleanOption(o => o.setName('compare').setDescription('Also show the change and rank movement against the window before')))
    .addSubcommand(s => s.setName('users').setDescription('Most active users.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addIntegerOption(o => o.setName('limit').setDescription('How many to list (default 15)').setMinValue(1).setMaxValue(50)))
    .addSubcommand(s => s.setName('servers').setDescription('Most active servers.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addIntegerOption(o => o.setName('limit').setDescription('How many to list (default 15)').setMinValue(1).setMaxValue(50)))
    .addSubcommand(s => s.setName('coins').setDescription('Most requested coins.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addIntegerOption(o => o.setName('limit').setDescription('How many to list (default 15)').setMinValue(1).setMaxValue(50))
      .addBooleanOption(o => o.setName('compare').setDescription('Also show the change against the window before this one')))
    .addSubcommand(s => s.setName('trending').setDescription('Coin momentum: risers, fallers, and coins requested for the first time.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days, compared with the same window before (default 30)').setMinValue(1).setMaxValue(3650))
      .addIntegerOption(o => o.setName('limit').setDescription('How many movers to list (default 15)').setMinValue(1).setMaxValue(50)))
    .addSubcommand(s => s.setName('activity').setDescription('When the bot gets used: hour, weekday, heatmap.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addStringOption(o => o.setName('timezone').setDescription('IANA timezone, e.g. America/Chicago (default from keys.api, else UTC)')))
    .addSubcommand(s => s.setName('command').setDescription('Deep dive on one command: subcommands, options, values.')
      .addStringOption(o => o.setName('name').setDescription('Command name, without the slash').setRequired(true).setAutocomplete(true).setMaxLength(64))
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650)))
    .addSubcommand(s => s.setName('errors').setDescription('What is failing, and what is slow.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addIntegerOption(o => o.setName('limit').setDescription('How many to list (default 15)').setMinValue(1).setMaxValue(50))
      .addBooleanOption(o => o.setName('compare').setDescription('Also show the change against the window before this one')))
    .addSubcommand(s => s.setName('growth').setDescription('New vs returning users, retention, churn.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addStringOption(o => o.setName('timezone').setDescription('IANA timezone for daily buckets (default from keys.api, else UTC)')))
    .addSubcommand(s => s.setName('funnel').setDescription('Do autocomplete searches turn into commands, and what gets searched but never run?')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addIntegerOption(o => o.setName('limit').setDescription('How many rows to list (default 15)').setMinValue(1).setMaxValue(50)))
    .addSubcommand(s => s.setName('export').setDescription('Download raw events as a CSV file.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addIntegerOption(o => o.setName('rows').setDescription('Row cap (default 5000, max 50000)').setMinValue(1).setMaxValue(50000)))
    .addSubcommand(s => s.setName('credits').setDescription('CoinGecko API credit spend, by endpoint, against the monthly quota.')
      .addIntegerOption(o => o.setName('days').setDescription('Window in days (default 30)').setMinValue(1).setMaxValue(3650))
      .addStringOption(o => o.setName('timezone').setDescription('IANA timezone for daily buckets (default from keys.api, else UTC)'))
      .addBooleanOption(o => o.setName('compare').setDescription('Also compare this month with the same point of last month')))
    .addSubcommand(s => s.setName('features').setDescription('What users have set up: price alerts, portfolios, scheduled posts, watchlists.')
      .addIntegerOption(o => o.setName('days').setDescription('Window for the activity figures and the change since (default 30)').setMinValue(1).setMaxValue(3650))
      .addIntegerOption(o => o.setName('limit').setDescription('Coins per list (default 15)').setMinValue(1).setMaxValue(50)))
    .addSubcommand(s => s.setName('storage').setDescription('Table size, row count, and writer health.'))
    .addSubcommand(s => s.setName('dashboard').setDescription('Get a sign-in link for the browser dashboard (runs on the bot host).'))
    .addSubcommand(s => s.setName('digest').setDescription('Build the weekly usage digest now, instead of waiting for the scheduled DM.')
      .addStringOption(o => o.setName('timezone').setDescription('IANA timezone for the daily buckets (default from keys.api, else UTC)')))
    .addSubcommand(s => s.setName('watchdog').setDescription('Run the telemetry watchdog checks now and show what would alert.'))
    .addSubcommand(s => s.setName('error-summary').setDescription('Build the daily error summary now: failures, the error log, and what to fix.'))
    .addSubcommand(s => s.setName('prune').setDescription('Permanently delete events older than a cutoff, after a confirmation button.')
      .addIntegerOption(o => o.setName('keep_days').setDescription('Keep events newer than this many days').setRequired(true).setMinValue(1).setMaxValue(3650))
    )
    .addSubcommand(s => s.setName('health').setDescription('Check service readiness and delivery backlog.'))
    .addSubcommand(s => s.setName('revoke').setDescription('Sign out all dashboard sessions and expire login links.')),
].map(c => c.toJSON());

// Split by where each command gets registered. `commands` remains the full set so drift tests can
// check every command against main.js's handler switch regardless of scope.
const globalCommands = commands.filter(c => !OWNER_ONLY_COMMANDS.has(c.name));
const ownerGuildCommands = commands.filter(c => OWNER_ONLY_COMMANDS.has(c.name));

// Exported so the command definitions and CLI parser can be validated without talking to Discord.
module.exports = { commands, globalCommands, ownerGuildCommands, OWNER_ONLY_COMMANDS, parseArgs, isValidSnowflake };

// ---- Register ----
async function registerCommands() {
  let parsed;
  try {
    parsed = parseArgs();
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
  const { useDevToken, guildId, clearGuildId } = parsed;
  const rest = new REST({ version: '10' }).setToken(loadToken(useDevToken));
  try {
    // Resolve the application (client) ID directly from the token's identity.
    const app = await rest.get(Routes.oauth2CurrentApplication());
    const clientId = app.id;

    if (clearGuildId) {
      console.log(`Clearing guild slash commands for application ${clientId} in guild ${clearGuildId}...`);
      await rest.put(Routes.applicationGuildCommands(clientId, clearGuildId), { body: [] });
      console.log(`Successfully cleared guild commands in ${clearGuildId}.`);
      return;
    }

    // --guild puts everything in one guild, which is the development path: guild updates are
    // instant while global ones take up to an hour to propagate.
    if (guildId) {
      if (!useDevToken) {
        console.warn('WARNING: Registering all commands to a guild with the production token. If global commands are also registered, commands will appear twice in this guild.');
      }
      console.log(`Registering all ${commands.length} slash commands for application ${clientId} in guild ${guildId}...`);
      const data = await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: commands });
      console.log(`Successfully registered ${data.length} slash commands to the guild (available immediately).`);
      return;
    }

    // Normal path: everything public goes global, owner-only commands go to one guild.
    //
    // This PUT is a full replacement of the global set, so dropping a command from globalCommands
    // is also what deregisters it. That is how /usage stops being globally visible if it ever was.
    console.log(`Registering ${globalCommands.length} global slash commands for application ${clientId}...`);
    const global = await rest.put(Routes.applicationCommands(clientId), { body: globalCommands });
    console.log(`Successfully registered ${global.length} slash commands globally (may take up to ~1 hour to appear).`);

    const ownerGuildId = resolveOwnerGuildId();
    const ownerNames = ownerGuildCommands.map(c => '/' + c.name).join(', ');

    if (!ownerGuildId) {
      console.warn(`\nWARNING: ${ownerNames} was NOT registered anywhere: no owner guild is configured.`);
      console.warn('Set "ownerGuild" in common/keys.api (or OWNER_GUILD_ID in the environment) to a server ID, then re-run.');
      return;
    }

    // Also a full replacement, of that guild's command set. Nothing else is registered per-guild,
    // so this leaves exactly the owner-only commands there.
    const owner = await rest.put(Routes.applicationGuildCommands(clientId, ownerGuildId), { body: ownerGuildCommands });
    console.log(`Successfully registered ${owner.length} owner-only command(s) to guild ${ownerGuildId} (available immediately): ${ownerNames}.`);
  } catch (error) {
    console.error('Failed to register slash commands:');
    console.error(error);
    process.exit(1);
  }
}

// Registration only runs when this file is executed directly, never on require, so the command
// definitions above can be imported and validated without talking to Discord.
if (require.main === module) {
  registerCommands();
}
