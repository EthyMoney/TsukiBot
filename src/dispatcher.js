'use strict';
const { MessageFlags } = require('discord.js');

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
const selfAcknowledging = new Set(['usage', 'why', 'ask', 'translate']);

function makeResponder(interaction) {
  return {
    guild: interaction.guild,
    interaction,
    send(payload) {
      if (interaction.replied) {
        const next = typeof payload === 'string' ? { content: payload } : { ...payload };
        if (interaction.ephemeral || privateCommands.has(interaction.commandName))
          next.flags = MessageFlags.Ephemeral;
        return interaction.followUp(next);
      }
      return interaction.deferred ? interaction.editReply(payload) : interaction.reply(payload);
    },
    fail(message) {
      interaction.failure = new Error('Provider unavailable');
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
      await reply.fail('Storage is not ready yet. Retry shortly.');
    } else {
      await handle({ command, opts, author, reply });
    }
    if (!interaction.replied) throw new Error('Missing response');
  } catch (err) {
    interaction.failure = err;
    log('Command failed', command, err.code || err.name);
    if (err.code !== 10062) {
      await reply
        .send('Unable to complete /' + command + '. Try again shortly or see /help topic:' + command + '.')
        .catch(() => {});
    }
  } finally {
    if (command !== 'privacy')
      telemetry.recordCommand(interaction, {
        outcome: interaction.failure?.code === 10062 ? 'expired' : interaction.failure ? 'error' : 'ok',
        error: interaction.failure,
        durationMs: Date.now() - startedAt
      });
  }
}
module.exports = { dispatch, makeResponder };
