/* ------------------------------------------------------------------------
 *
 *                       TsukiBot - src/dispatcher.js
 *
 * Discord gives us one initial reply. Handle the deferral, any extra pages
 * and the final outcome here so each command can concentrate on its answer.
 *
 * ------------------------------------------------------------------------ */

'use strict';
const { MessageFlags } = require('discord.js');

// Discord fixes the visibility of the first reply when we defer it. Decide that here,
// before a slow quote or database lookup, and repeat the choice for follow-up messages.
const privateCommands = new Set([
  'schedule',
  'portfolio',
  'alert',
  'id',
  'privacy',
  'watchlist',
  'tbpa',
  'tbpa-add',
  'tbpa-remove',
  'help'
]);
const needsStorage = new Set([
  'portfolio',
  'alert',
  'schedule',
  'tag',
  'privacy',
  'watchlist',
  'tbpa',
  'tbpa-add',
  'tbpa-remove'
]);
// These handlers check access or configuration first and choose their own reply visibility.
const selfAcknowledging = new Set(['usage', 'why', 'ask', 'translate']);

function applyPrivateFlags(interaction, payload) {
  const next = typeof payload === 'string' ? { content: payload } : { ...payload };
  if (interaction.ephemeral || privateCommands.has(interaction.commandName)) {
    next.flags = (next.flags || 0) | MessageFlags.Ephemeral;
  }
  return next;
}

function makeResponder(interaction) {
  return {
    // expose the guild for legacy functions that read channel.guild.name
    guild: interaction.guild,
    // and the interaction, so a legacy function can attribute what it records to the user
    interaction,
    send(payload) {
      if (interaction.replied) {
        return interaction.followUp(applyPrivateFlags(interaction, payload));
      }
      if (interaction.deferred) return interaction.editReply(payload);
      return interaction.reply(applyPrivateFlags(interaction, payload));
    },
    // The user got an explanation, but the quote or other requested work still failed.
    fail(message, code) {
      const err = new Error(typeof code === 'string' && code ? code : 'Provider unavailable');
      if (typeof code === 'string' && code) err.code = code;
      interaction.failure = err;
      return this.send(message);
    }
  };
}

async function dispatch(interaction, { dbReady, telemetry, handle, log = console.error }) {
  const { commandName: command, options: opts, user: author } = interaction;
  const startedAt = Date.now();
  const reply = makeResponder(interaction);
  try {
    if (!selfAcknowledging.has(command)) {
      const hidden = privateCommands.has(command) || (command === 'c' && opts.getBoolean('private'));
      await interaction.deferReply(hidden ? { flags: MessageFlags.Ephemeral } : {});
    }
    if (needsStorage.has(command) && !dbReady) {
      await reply.fail('Storage is not ready yet. Retry shortly.', 'STORAGE_NOT_READY');
    } else {
      await handle({ command, opts, author, reply });
    }
    // A handler that only deferred would otherwise leave the user staring at "thinking..."
    // and we'd count the command as a success. Handlers must await their final send.
    if (!interaction.replied) throw new Error('Missing response');
  } catch (err) {
    interaction.failure = err;
    log('Command failed', command, err?.code || err?.name || 'Error');
    // 10062 "Unknown interaction" means Discord has already discarded this interaction — the bot
    // was restarting, or took longer than the 3 second window to acknowledge it. There is nothing
    // left to reply to, so attempting one only produces a second, more confusing error.
    if (err?.code !== 10062) {
      const content = 'Unable to complete /' + command + '. Try again shortly or see /help topic:' + command + '.';
      const fallback = !interaction.deferred && !interaction.replied && selfAcknowledging.has(command)
        ? { content, flags: MessageFlags.Ephemeral }
        : content;
      await reply.send(fallback).catch(() => {});
    }
  } finally {
    // Don't write a new usage record for someone asking us to delete their usage records.
    if (command !== 'privacy') {
      try {
        telemetry.recordCommand(interaction, {
          outcome: interaction.failure?.code === 10062 ? 'expired' : interaction.failure ? 'error' : 'ok',
          error: interaction.failure,
          durationMs: Date.now() - startedAt
        });
      } catch {
        // Telemetry must never break command completion.
      }
    }
  }
}
module.exports = { dispatch, makeResponder };
