/* ------------------------------------------------------------------------
 *
 *                       TsukiBot - src/personal.js
 *
 * Personal coin lists, portfolio exports and server tags. Keep the Discord
 * user ID on personal queries and the guild ID on server content. Leaving
 * a server or clearing a watchlist shouldn't change anyone else's data.
 *
 * ------------------------------------------------------------------------ */

'use strict';

const { randomBytes } = require('node:crypto');
const { transaction } = require('./jobs');
const { quotePages } = require('./market');

// Only a random ID goes in the button. The proposed change and the user who requested
// it stay here, so an expired button or one left over from a restart can't do any work.
const confirmations = new Map();

function confirmation(user, label, message, execute) {
  const id = randomBytes(16).toString('hex');
  confirmations.set(id, { user, execute });
  setTimeout(() => confirmations.delete(id), 60000).unref();
  return {
    content: message + ' Confirm within one minute.',
    components: [
      {
        type: 1,
        components: [
          ['yes', label, 4],
          ['no', 'Cancel', 2]
        ].map(([choice, text, style]) => ({ type: 2, label: text, style, custom_id: 'confirm:' + choice + ':' + id }))
      }
    ]
  };
}

async function confirm(i) {
  const [, choice, id] = i.customId.split(':');
  const item = confirmations.get(id);
  if (!item || item.user !== i.user.id)
    return i.reply({ content: 'Confirmation expired or unavailable.', flags: 64 });
  // Consume it before the first await. A double click can otherwise run the change twice.
  confirmations.delete(id);
  await i.deferUpdate();
  try {
    const content = choice === 'yes' ? await item.execute(i) : 'Cancelled. No changes made.';
    await i.editReply({ content, components: [] });
  } catch (err) {
    await i.editReply({
      content: 'Could not complete the change. Check the current state before retrying.',
      components: []
    });
    throw err;
  }
}

// Match against what the user actually owns. A delisted coin may have disappeared from
// CoinGecko entirely, but the user still needs to be able to remove it.
async function removeHolding(pool, user, input) {
  const value = input.toLowerCase().trim();
  const { rows } = await pool.query(
    `SELECT * FROM tsukibot.holdings WHERE user_id=$1
    AND (coin_id=$2 OR lower(symbol)=$3 OR lower(coin_name)=$3)`,
    [user, value.replace(/^id:/, ''), value]
  );
  if (!rows.length) return 'No matching holding. Use /portfolio show.';
  if (rows.length > 1) return 'Choose an exact ID: ' + rows.map((r) => 'id:' + r.coin_id).join(', ');
  const result = await pool.query('DELETE FROM tsukibot.holdings WHERE user_id=$1 AND coin_id=$2', [
    user,
    rows[0].coin_id
  ]);
  return result.rowCount ? 'Removed ' + rows[0].coin_name + '.' : 'Holding already removed.';
}

function csv(rows) {
  const cell = (value) => {
    // CSV quoting handles commas and quotes. Spreadsheet apps can still interpret a
    // coin name as a formula, so mark those cells as text while preserving negative numbers.
    let text = String(value ?? '');
    if (/^\s*[=+@-]/.test(text) && !Number.isFinite(Number(text))) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return Buffer.from(rows.map((row) => row.map(cell).join(',')).join('\r\n'));
}

// This function handles users personal coin
// lists. Setting, displaying, and editing
// of lists is handled here.
//
// Lock just this user's list while we check the size and apply the requested edits.
// Keep one row per coin ID so removing BTC can't accidentally change WBTC.
async function watchlist(pool, user, action, inputs, matches) {
  return transaction(pool, 'watch:' + user, async (db) => {
    const list = async () =>
      (await db.query('SELECT * FROM tsukibot.watch_assets WHERE user_id=$1 ORDER BY position', [user])).rows;
    if (action === 'show') return list();
    const messages = [];
    for (const input of new Set(inputs.map((x) => x.toLowerCase()))) {
      if (action === 'remove') {
        const candidates = (await list()).filter(
          (r) => r.coin_id === input.replace(/^id:/, '') || r.symbol.toLowerCase() === input
        );
        if (candidates.length > 1) {
          messages.push(
            'Choose a saved ID: ' +
              candidates
                .slice(0, 5)
                .map((r) => 'id:' + r.coin_id)
                .join(', ')
          );
          continue;
        }
        const result = await db.query('DELETE FROM tsukibot.watch_assets WHERE user_id=$1 AND coin_id=$2', [
          user,
          candidates[0]?.coin_id
        ]);
        messages.push((result.rowCount ? 'Removed ' : 'Not saved: ') + input);
      } else {
        const options = matches(input);
        if (options.length > 1) {
          messages.push(
            'Choose an exact ID for ' +
              input +
              ': ' +
              options
                .slice(0, 4)
                .map((c) => 'id:' + c.id)
                .join(', ')
          );
          continue;
        }
        const coin = options[0];
        if (!coin) {
          messages.push('Unknown: ' + input);
          continue;
        }
        const current = await list();
        // Old .tbpa lists stored symbols alone. Replace that placeholder once the user
        // picks a specific coin rather than guessing an ID during the migration.
        const legacy = 'legacy:' + coin.symbol.toLowerCase();
        if (current.some((r) => r.coin_id === legacy)) {
          await db.query('DELETE FROM tsukibot.watch_assets WHERE user_id=$1 AND coin_id=$2', [user, legacy]);
          current.splice(
            current.findIndex((r) => r.coin_id === legacy),
            1
          );
        }
        if (current.some((r) => r.coin_id === coin.id)) {
          messages.push('Already saved: ' + coin.name);
          continue;
        }
        if (current.length >= 100) {
          messages.push('Watchlist full (100).');
          break;
        }
        await db.query('INSERT INTO tsukibot.watch_assets(user_id,coin_id,symbol) VALUES($1,$2,$3)', [
          user,
          coin.id,
          coin.symbol.toUpperCase()
        ]);
        messages.push('Added ' + coin.name + ' (id:' + coin.id + ')');
      }
    }
    return messages;
  });
}

// Check links on the way out too. A tag imported from tags.json predates these checks.
function normalizedLink(value) {
  if (!value || value.length > 1000 || /[\s<>]/.test(value)) return null;
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value);
    return ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      url.hostname.includes('.') &&
      url.href.length <= 1000
      ? url.href
      : null;
  } catch {
    return null;
  }
}

// Tags handler function
async function tag(pool, interaction, moderator) {
  const { options, guildId, user } = interaction;
  const action = options.getSubcommand();
  const name = options.getString('name')?.trim().toLowerCase();
  if (!guildId) return interaction.editReply('Tags are only available in servers.');
  if (action === 'list') {
    const { rows } = await pool.query('SELECT name FROM tsukibot.tags WHERE guild_id=$1 ORDER BY name', [guildId]);
    if (!rows.length) return interaction.editReply('No tags yet. Try /tag create.');
    const pages = quotePages(
      '**Server tags**',
      rows.map((r) => r.name.slice(0, 100))
    );
    await interaction.editReply(pages.shift());
    for (const page of pages) await interaction.followUp(page);
    return;
  }
  if (!name) return interaction.editReply('Provide a tag name.');
  if (action === 'create') {
    if (!/^[\p{L}\p{N}_-]{1,48}$/u.test(name))
      return interaction.editReply('Use 1–48 letters, digits, underscores or hyphens.');
    const link = normalizedLink(options.getString('link'));
    if (!link) return interaction.editReply('Provide an HTTP or HTTPS link up to 1,000 characters.');
    const result = await pool.query(
      `INSERT INTO tsukibot.tags(guild_id,name,author_id,link)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [guildId, name, user.id, link]
    );
    return interaction.editReply(result.rowCount ? 'Created ' + name + '.' : 'That tag already exists.');
  }
  if (action === 'delete') {
    // Only the tag's creator or a moderator may delete it. Matching on guild + name alone let
    // any member of the server delete anyone else's tag.
    const result = await pool.query(
      'DELETE FROM tsukibot.tags WHERE guild_id=$1 AND name=$2 AND (author_id=$3 OR $4)',
      [guildId, name, user.id, moderator]
    );
    return interaction.editReply(
      result.rowCount ? 'Deleted ' + name + '.' : 'Missing tag or insufficient permissions.'
    );
  }
  const { rows } = await pool.query('SELECT link FROM tsukibot.tags WHERE guild_id=$1 AND name=$2', [guildId, name]);
  return interaction.editReply(normalizedLink(rows[0]?.link) || 'Tag unavailable.');
}

// The import marker and the rows commit together. A partial import can be retried, and
// restarting with the old file still present won't bring deleted tags back to life.
async function importTags(pool, tags) {
  if (!tags?.length) return;
  await transaction(pool, 'tags', async (db) => {
    const result = await db.query(
      "INSERT INTO tsukibot.migrations VALUES('tags') ON CONFLICT DO NOTHING RETURNING name"
    );
    if (!result.rows.length) return;
    for (const t of tags) {
      if (!t.guild || !t.tagName || !t.tagLink) continue;
      await db.query(
        'INSERT INTO tsukibot.tags(guild_id,name,author_id,link) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [t.guild, t.tagName.toLowerCase(), t.authorId || null, t.tagLink]
      );
    }
  });
}

// A scheduled post belongs to the server even when this user set it up. Limit the
// delivery cleanup to private alerts and leave shared posts and server tags in place.
async function erase(pool, user) {
  await transaction(pool, 'erase:' + user, async (db) => {
    for (const table of ['holdings', 'watch_assets', 'pricealerts', 'usage_events']) {
      await db.query('DELETE FROM tsukibot.' + table + ' WHERE user_id=$1', [user]);
    }
    await db.query('DELETE FROM tsukibot.profiles WHERE id=$1', [user]);
    await db.query("DELETE FROM tsukibot.deliveries WHERE kind='alert' AND user_id=$1", [user]);
  });
  return 'Personal lists, holdings, alerts, delivery history and stored usage events removed.';
}

module.exports = { confirmation, confirm, tag, importTags, normalizedLink, watchlist, removeHolding, csv, erase };
