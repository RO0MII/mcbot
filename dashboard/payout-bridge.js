'use strict';

/**
 * BananaMoney payout Discord bridge (dashboard side).
 *
 * This is a NEW dashboard bridge and deliberately does not touch the standalone
 * `discord-bridge.js`. It exposes only the real BananaMoney interaction set:
 *
 *   /setup-panel        → posts the payout panel
 *   button banana_verify → checks the pool then opens the claim modal
 *   modal banana_claim_modal (text input mc_username) → creates one claim and
 *                          flushes it through the injected `sendPay`
 *
 * There is no listening port, HTTP admin panel, SSE endpoint or plaintext admin
 * credential here; the authenticated API/SSE layer belongs to Task 11.
 *
 * `sendPay(mcName, amount, claim)` is injected by the server and must resolve to
 * the single `payoutBotId` bot sending `/pay <username> <amount>`. Success is a
 * literal `true` (mineflayer's `chat()` returns `undefined`, so the server wraps
 * it). The bridge never chooses a payer itself.
 */

const {
  createClaim,
  flushQueuedClaims,
  formatAmount,
  parseAmount,
} = require('./payout-store');

const E = {
  success: '✅',
  error: '❌',
  warning: '⚠️',
  queue: '👥',
  ticket: '🎫',
  tier: '🏆',
  points: '💰',
  region: '🌍',
  user: '👤',
  time: '🕒',
  open: '🟢',
  next: '➡️',
  info: 'ℹ️',
  bullet: '🔹',
  divider: '━━━━━━━━━━━━━━━━━━━━━━━━━━',
};

const SETUP_COMMAND = 'setup-panel';
const VERIFY_BUTTON_ID = 'banana_verify';
const CLAIM_MODAL_ID = 'banana_claim_modal';
const MC_FIELD_ID = 'mc_username';
const ADMINISTRATOR_PERMISSION = 1n << 3n; // PermissionFlagsBits.Administrator
const MAX_MC_NAME = 32; // matches payout-store.normalizeMcName

let probeSeq = 0;

function normalizeBalance(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parsedPayoutAmount(store) {
  const amount = parseAmount(store && store.payoutAmount);
  return amount !== null && amount > 0 ? amount : null;
}

// ── Pure helpers (no live Discord client required) ─────────────────────────

/**
 * Build the payout panel embed as a plain API object. Using plain JSON keeps
 * this helper testable without loading discord.js; discord.js accepts raw embed
 * payloads in `channel.send()`.
 */
function buildSetupEmbed(store) {
  const balance = normalizeBalance(store && store.balance);
  const amount = parsedPayoutAmount(store);
  const amountText = amount === null ? 'Not configured' : formatAmount(amount);
  const remaining = amount === null ? 0 : Math.floor(balance / amount);
  const status = remaining > 0 ? 'Available' : 'Depleted';

  return {
    color: 0xFFD700,
    author: { name: 'BananaMoney · Payout Center' },
    title: `${E.tier}  FREE PAYOUT GIVEAWAY`,
    description: [
      E.divider,
      '**Claim your free in-game cash on BananaSMP**',
      '',
      `${E.next}  Press **Verify & Claim** below`,
      `${E.next}  Enter your in-game Minecraft username`,
      `${E.next}  Get paid instantly on \`play.bananasmp.net\``,
      '',
      `${E.points}  **Balance** · \`${balance}\``,
      `${E.tier}  **Per-User Payout** · \`${amountText}\``,
      `${E.queue}  **Remaining Slots** · \`${remaining}\``,
      '',
      `${E.warning}  **Rules**`,
      `${E.bullet}  One claim per Discord account`,
      `${E.bullet}  One claim per Minecraft username`,
      `${E.bullet}  You must be joined to the server to receive it`,
    ].join('\n'),
    fields: [
      { name: `${E.points} Per-User Payout`, value: `\`${amountText}\``, inline: true },
      { name: `${E.queue} Remaining Slots`, value: `\`${remaining}\``, inline: true },
      { name: `${E.open} Status`, value: `\`${status}\``, inline: true },
    ],
    footer: { text: '🍌 BananaMoney · Powered by BananaBot' },
  };
}

/**
 * The custom ids this bridge recognises. Kept as a pure helper so tests never
 * need a live Discord client.
 */
function claimModalFields() {
  return [VERIFY_BUTTON_ID, CLAIM_MODAL_ID];
}

function panelComponents() {
  return [
    {
      type: 1, // action row
      components: [
        {
          type: 2, // button
          style: 3, // success (green)
          label: 'Verify & Claim',
          custom_id: VERIFY_BUTTON_ID,
          emoji: { name: E.open },
        },
      ],
    },
  ];
}

function claimModal() {
  return {
    custom_id: CLAIM_MODAL_ID,
    title: 'BananaSMP Payout Claim',
    components: [
      {
        type: 1,
        components: [
          {
            type: 4, // text input
            custom_id: MC_FIELD_ID,
            label: 'Your in-game Minecraft username',
            style: 1, // short
            placeholder: 'e.g. YourMCName',
            min_length: 3,
            max_length: 16,
            required: true,
          },
        ],
      },
    ],
  };
}

function buildPaidEmbed(claim) {
  return {
    color: 0xFFD700,
    author: { name: 'BananaMoney Payout' },
    title: `${E.success} Claim Successful`,
    description: [
      E.divider,
      `${E.next} Your payout has been sent in-game!`,
      '',
      `${E.user}  **Minecraft** · \`${claim.mcName || claim.mcUsername}\``,
      `${E.points}  **Amount** · \`${formatAmount(claim.amount)}\``,
      `${E.time}  **When** · <t:${Math.floor(Date.now() / 1000)}:R>`,
      `${E.region}  **Server** · \`play.bananasmp.net\``,
      '',
      `${E.info} If you don't see the money, make sure you're online on BananaSMP and check \`/bal\`.`,
    ].join('\n'),
    footer: { text: '🍌 BananaMoney · One claim per account' },
  };
}

function claimErrorMessage(error) {
  switch (error) {
    case 'duplicate-discord-id':
      return 'You have already claimed your payout with this Discord account.';
    case 'duplicate-mc-name':
      return 'That Minecraft username already has an active claim.';
    case 'invalid-name':
      return 'Please enter a valid Minecraft username.';
    case 'invalid-discord-id':
      return 'Could not identify your Discord account. Please try again.';
    case 'invalid-amount':
      return 'Payout is not configured. Please ask an admin.';
    default:
      return 'That claim could not be registered. Please try again.';
  }
}

function hasAdministrator(permissions) {
  if (!permissions) return false;
  if (typeof permissions.has === 'function') {
    for (const probe of [ADMINISTRATOR_PERMISSION, 8, 'Administrator']) {
      try {
        if (permissions.has(probe)) return true;
      } catch (_) {
        // Try the next representation.
      }
    }
    return false;
  }
  const bitfield = permissions.bitfield;
  if (typeof bitfield === 'bigint' || typeof bitfield === 'number') {
    return (BigInt(bitfield) & ADMINISTRATOR_PERMISSION) === ADMINISTRATOR_PERMISSION;
  }
  return false;
}

function interactionIsAdmin(interaction) {
  if (!interaction) return false;
  if (interaction.memberPermissions) return hasAdministrator(interaction.memberPermissions);
  if (interaction.member && interaction.member.permissions) {
    return hasAdministrator(interaction.member.permissions);
  }
  return false;
}

function isMethod(object, name) {
  return Boolean(object) && typeof object[name] === 'function';
}

function isChatInputCommand(interaction) {
  try {
    return isMethod(interaction, 'isChatInputCommand') && interaction.isChatInputCommand();
  } catch (_) {
    return false;
  }
}

function isButton(interaction) {
  try {
    return isMethod(interaction, 'isButton') && interaction.isButton();
  } catch (_) {
    return false;
  }
}

function isModalSubmit(interaction) {
  try {
    return isMethod(interaction, 'isModalSubmit') && interaction.isModalSubmit();
  } catch (_) {
    return false;
  }
}

/**
 * Ask the Task 8 store whether this Discord id already has an outstanding
 * claim. `createClaim()` is the single source of duplicate truth; we run it
 * against a throw-away claim list with an unlikely probe MC name so no claim is
 * written to the real store and no second duplicate map exists.
 */
function hasActiveDiscordClaim(store, discordId) {
  const claims = store && Array.isArray(store.claims) ? store.claims.slice() : [];
  probeSeq += 1;
  const probeName = `__verify_${probeSeq.toString(36)}_${Date.now().toString(36)}`;
  const probeStore = Object.assign({}, store, { claims });
  const result = createClaim(probeStore, {
    discordId,
    mcName: probeName.slice(0, MAX_MC_NAME),
    amount: 1,
    source: 'verify',
  });
  return !result.ok && result.error === 'duplicate-discord-id';
}

function ephemeralReply(interaction, content) {
  if (!interaction || typeof interaction.reply !== 'function') return null;
  return interaction.reply({ content, ephemeral: true });
}

// ── Bridge ─────────────────────────────────────────────────────────────────

class PayoutBridge {
  /**
   * @param {{ logger?: { error?: Function }, onChange?: Function }} [options]
   *   `logger.error(message)` is optional diagnostic logging.
   *   `onChange(store)` is called after a claim is created or flushed; Task 11
   *   can use it to persist the payout store.
   */
  constructor(options = {}) {
    this.client = null;
    this.store = null;
    this.sendPay = null;
    this.logger = options && options.logger ? options.logger : null;
    this.onChange = options && typeof options.onChange === 'function' ? options.onChange : null;
    this._listener = null;
    this._readyHandler = null;
    this._slashRegistered = false;
  }

  /**
   * Attach the bridge to a caller-owned Discord client. Only one
   * `interactionCreate` listener is added; `stop()` removes it. The client is
   * never logged in or destroyed here.
   */
  start(client, store, sendPay) {
    if (!client || typeof client.on !== 'function') {
      throw new TypeError('client with on() is required');
    }
    if (!store || typeof store !== 'object') {
      throw new TypeError('payout store is required');
    }
    if (typeof sendPay !== 'function') {
      throw new TypeError('sendPay must be a function');
    }
    if (this._listener) this.stop();

    this.client = client;
    this.store = store;
    this.sendPay = sendPay;
    this._slashRegistered = false;

    this._listener = (interaction) => {
      Promise.resolve()
        .then(() => this.handleInteraction(interaction))
        .catch((err) => this._handleInteractionError(interaction, err));
    };
    client.on('interactionCreate', this._listener);

    if (typeof client.once === 'function') {
      this._readyHandler = () => {
        this.registerSlashCommand().catch((err) => this._log(err));
      };
      client.once('ready', this._readyHandler);
    }

    // If the client is already logged in we can register right away; otherwise
    // the ready handler above does it lazily.
    this.registerSlashCommand().catch((err) => this._log(err));
    return this;
  }

  /** Remove our listeners. Never destroys the caller-owned client. */
  stop() {
    const client = this.client;
    if (client) {
      const remove = typeof client.off === 'function'
        ? client.off.bind(client)
        : (typeof client.removeListener === 'function' ? client.removeListener.bind(client) : null);
      if (remove && this._listener) {
        try { remove('interactionCreate', this._listener); } catch (_) { /* best effort */ }
      }
      if (remove && this._readyHandler) {
        try { remove('ready', this._readyHandler); } catch (_) { /* best effort */ }
      }
    }
    this.client = null;
    this.store = null;
    this.sendPay = null;
    this._listener = null;
    this._readyHandler = null;
    this._slashRegistered = false;
  }

  /**
   * Register `/setup-panel` in the configured guild. Returns false and loads no
   * discord.js when the token, guild id or client user id is missing.
   */
  async registerSlashCommand() {
    const discord = (this.store && this.store.discord) || {};
    const token = typeof discord.token === 'string' ? discord.token.trim() : '';
    const guildId = typeof discord.guildId === 'string' ? discord.guildId.trim() : '';
    const clientId = this.client && this.client.user && this.client.user.id;
    if (!token || !guildId || !clientId) return false;
    if (this._slashRegistered) return true;

    const {
      REST,
      Routes,
      SlashCommandBuilder,
      PermissionFlagsBits,
    } = require('discord.js');

    const command = new SlashCommandBuilder()
      .setName(SETUP_COMMAND)
      .setDescription('Send the BananaMoney payout claim panel to this channel')
      .setDefaultMemberPermissions(String(PermissionFlagsBits.Administrator));

    const rest = new REST({ version: '10' }).setToken(token);
    await rest.put(
      Routes.applicationGuildCommands(clientId, guildId),
      { body: [command.toJSON()] },
    );
    this._slashRegistered = true;
    return true;
  }

  /** Route one Discord interaction through the supported set. */
  async handleInteraction(interaction) {
    if (!interaction) return null;

    if (isChatInputCommand(interaction)) {
      if (interaction.commandName === SETUP_COMMAND) {
        return this._handleSetupPanel(interaction);
      }
      return null;
    }

    if (isButton(interaction)) {
      if (interaction.customId === VERIFY_BUTTON_ID) {
        return this._handleVerify(interaction);
      }
      return null;
    }

    if (isModalSubmit(interaction)) {
      if (interaction.customId === CLAIM_MODAL_ID) {
        return this._handleClaimModal(interaction);
      }
      return null;
    }

    return null;
  }

  // ── Interaction handlers ────────────────────────────────────────────────

  async _handleSetupPanel(interaction) {
    if (!interactionIsAdmin(interaction)) {
      return ephemeralReply(
        interaction,
        `${E.error} You need the **Administrator** permission to use this.`,
      );
    }
    if (!interaction.channel || typeof interaction.channel.send !== 'function') {
      return ephemeralReply(interaction, `${E.error} Could not send the panel to this channel.`);
    }

    try {
      await interaction.channel.send({
        embeds: [buildSetupEmbed(this.store)],
        components: panelComponents(),
      });
    } catch (err) {
      this._log(err);
      return ephemeralReply(interaction, `${E.error} Could not send the panel to this channel.`);
    }

    return ephemeralReply(interaction, `${E.success} Panel sent successfully.`);
  }

  async _handleVerify(interaction) {
    const store = this.store || {};
    const amount = parsedPayoutAmount(store);
    if (amount === null) {
      return ephemeralReply(
        interaction,
        `${E.error} Payout is not configured. Please ask an admin.`,
      );
    }

    if (normalizeBalance(store.balance) < amount) {
      return ephemeralReply(
        interaction,
        `${E.warning} The payout pool is currently empty. Please try again later.`,
      );
    }

    const discordId = interaction.user && interaction.user.id;
    if (!discordId) {
      return ephemeralReply(interaction, `${E.error} Could not identify your Discord account.`);
    }
    if (hasActiveDiscordClaim(store, discordId)) {
      return ephemeralReply(
        interaction,
        `${E.error} You have already claimed your payout with this Discord account.`,
      );
    }

    if (typeof interaction.showModal !== 'function') {
      return ephemeralReply(interaction, `${E.error} Could not open the claim form.`);
    }
    return interaction.showModal(claimModal());
  }

  async _handleClaimModal(interaction) {
    if (typeof interaction.deferReply === 'function') {
      try {
        await interaction.deferReply({ ephemeral: true });
      } catch (_) {
        // If acknowledgement fails there is no safe reply path; fall through to
        // editReply, which the outer listener will surface if it also fails.
      }
    }

    let mcName = '';
    try {
      const raw = interaction.fields && interaction.fields.getTextInputValue
        ? interaction.fields.getTextInputValue(MC_FIELD_ID)
        : '';
      mcName = typeof raw === 'string' ? raw.trim() : '';
    } catch (_) {
      mcName = '';
    }

    const store = this.store;
    const amount = parsedPayoutAmount(store);
    if (amount === null) {
      return this._editClaimReply(
        interaction,
        `${E.error} Payout is not configured. Please ask an admin.`,
      );
    }
    if (normalizeBalance(store.balance) < amount) {
      return this._editClaimReply(
        interaction,
        `${E.warning} The payout pool is currently empty. Please try again later.`,
      );
    }

    const discordId = interaction.user && interaction.user.id;
    if (!discordId) {
      return this._editClaimReply(
        interaction,
        `${E.error} Could not identify your Discord account. Please try again.`,
      );
    }

    const result = createClaim(store, {
      discordId,
      mcName,
      amount,
      source: 'discord',
    });
    if (!result.ok) {
      return this._editClaimReply(interaction, `${E.error} ${claimErrorMessage(result.error)}`);
    }

    this._notifyChange();

    let summary = { sent: 0, failed: 0 };
    try {
      summary = await Promise.resolve(flushQueuedClaims(store, (name, value, claim) => (
        this.sendPay(name, value, claim)
      )));
    } catch (err) {
      // flushQueuedClaims already restores a failed claim to queued; never
      // admin-revert on a normal send failure.
      this._log(err);
    }
    this._notifyChange();

    if (result.claim.status === 'paid') {
      return this._editClaimReply(interaction, null, { embeds: [buildPaidEmbed(result.claim)] });
    }

    this._log(`Payout queued after send failure: ${JSON.stringify(summary)}`);
    return this._editClaimReply(
      interaction,
      `${E.warning} The Minecraft payout bot could not send your payout right now. ` +
      'Your claim stays queued and will be sent when the payout bot is available. ' +
      'Do not submit another claim.',
    );
  }

  // ── Internals ───────────────────────────────────────────────────────────

  _editClaimReply(interaction, content, extra = {}) {
    if (!interaction || typeof interaction.editReply !== 'function') return null;
    if (content === null) return interaction.editReply(extra);
    return interaction.editReply(Object.assign({ content }, extra));
  }

  _notifyChange() {
    if (typeof this.onChange !== 'function') return;
    try {
      const pending = this.onChange(this.store);
      if (pending && typeof pending.catch === 'function') pending.catch((err) => this._log(err));
    } catch (err) {
      this._log(err);
    }
  }

  _handleInteractionError(interaction, err) {
    this._log(err);
    try {
      const repliable = isMethod(interaction, 'isRepliable') ? interaction.isRepliable() : true;
      if (repliable && !interaction.replied && !interaction.deferred) {
        const pending = ephemeralReply(
          interaction,
          `${E.error} Something went wrong. Please try again.`,
        );
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      }
    } catch (_) {
      // Nothing more we can do for this interaction.
    }
  }

  _log(err) {
    if (!this.logger || typeof this.logger.error !== 'function') return;
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    this.logger.error(`Payout bridge: ${message}`);
  }
}

module.exports = {
  buildSetupEmbed,
  claimModalFields,
  PayoutBridge,
};
