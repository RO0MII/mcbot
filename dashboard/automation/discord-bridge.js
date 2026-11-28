'use strict';

/**
 * Per-bot Discord bridge (dashboard side).
 *
 * Each bot may have its own Discord channel (`payout.json`
 * `perBotDiscord[botId] = { token, guildId, channelId, enabled }`). This module
 * is a NEW dashboard-side bridge; the standalone `/home/ubuntu/mcbot/
 * discord-bridge.js` process is untouched and has no IPC/process lifecycle here.
 *
 * There is no listening port, IPC file, SSE endpoint or plaintext admin
 * credential. The injected client is never logged in or destroyed by this code;
 * the caller (Task 11) owns the Discord client and provides
 * `cfg.token`/`cfg.enabled` only as a start gate.
 *
 * Inbound `!` commands use the same panel path as the authenticated chat
 * action: resolve aliases, call `routePanelCommand(text)`, and if handled run
 * `executeAutomationCommand(bot, routed, { profiles, aliases, save })`.
 * Handled commands never fall through to `bot.sendChat()`. Everything else is
 * relayed as in-game chat.
 */

const { routePanelCommand, executeAutomationCommand } = require('./command-router');

const SECTION_CODES = /§[0-9a-fk-orx]/gi;
const DEFAULT_FLUSH_MS = 2000;
const MAX_MESSAGE_CHARS = 1900;
const BATCH_FLUSH_CHARS = 1400;

// Server broadcast noise that should never reach Discord.
const NOISE_PATTERNS = [
  /^(?:↓|↑|VOTE TODAY|Voting for us|vote\.|PLAY WITH FRIENDS|JOIN US|ARE YOU STUCK|GET HELP|\/help)/i,
  /Entities will be cleared|ENTITY CLEANER|CLEANER ▶/i,
  /^(?:TP REQUEST|TRADE REQUEST|TELEPORT REQUEST)/i,
];

// Chat-game event lines are sent immediately so they are not buried in a batch.
const GAME_PATTERNS = [
  /first (?:to|person)/i,
  /^▶\s+/,
  /the (?:word|answer) was\b/i,
  /nobody (?:filled|answered|unscrambled|unjumbled|unreversed|got it)/i,
  /\b(?:answered correctly|unscrambled|unjumbled|unreversed)\b/i,
];

function cleanLine(line) {
  if (typeof line !== 'string') return '';
  return line.replace(SECTION_CODES, '').trim();
}

/**
 * Discord channel name for a bot username. Discord channel names are lowercase
 * with dashes for whitespace; `banana-<lowercase username>` for a plain name.
 */
function channelNameFor(username) {
  const name = typeof username === 'string' ? username.trim().toLowerCase() : '';
  const normalized = name
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `banana-${normalized || 'bot'}`;
}

/** True when a Minecraft line is worth relaying to Discord. */
function shouldRelayLine(line) {
  const text = cleanLine(line);
  if (!text) return false;
  for (const pattern of NOISE_PATTERNS) {
    if (pattern.test(text)) return false;
  }
  return true;
}

// Bot log kinds that may be mirrored. `auth` (login prompts/passwords) and
// `sent` (the bot's own echoed commands) are deliberately excluded.
const MIRROR_LOG_KINDS = new Set(['chat', 'info', 'ok', 'warn', 'err']);

/** True when a ManagedBot log entry may be queued for this Discord bridge. */
function shouldMirrorLog(kind, line) {
  if (typeof kind !== 'string' || !MIRROR_LOG_KINDS.has(kind)) return false;
  return shouldRelayLine(line);
}

function isGameLine(line) {
  const text = cleanLine(line);
  if (!text) return false;
  if (text === 'CHATGAMES') return true;
  return GAME_PATTERNS.some((pattern) => pattern.test(text));
}

function findChannelByName(holder, name) {
  const cache = holder && holder.cache;
  if (!cache) return null;
  try {
    if (typeof cache.find === 'function') {
      const found = cache.find((channel) => channel && channel.name === name);
      if (found) return found;
    }
    if (typeof cache.values === 'function') {
      for (const channel of cache.values()) {
        if (channel && channel.name === name) return channel;
      }
    }
  } catch (_) {
    // A malformed cache is treated as "not found".
  }
  return null;
}

class BotDiscordBridge {
  /**
   * @param {{ flushIntervalMs?: number, maxChars?: number, batchChars?: number,
   *           logger?: { error?: Function, warn?: Function } }} [options]
   */
  constructor(options = {}) {
    const flushMs = Number(options.flushIntervalMs);
    const maxChars = Number(options.maxChars);
    const batchChars = Number(options.batchChars);

    this.flushIntervalMs = Number.isFinite(flushMs) && flushMs > 0 ? flushMs : DEFAULT_FLUSH_MS;
    this.maxChars = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : MAX_MESSAGE_CHARS;
    this.batchChars = Number.isFinite(batchChars) && batchChars > 0
      ? Math.min(batchChars, this.maxChars)
      : Math.min(BATCH_FLUSH_CHARS, this.maxChars);
    this.logger = options.logger || null;

    this._client = null;
    this._bot = null;
    this._cfg = null;
    this._deps = null;
    this._listener = null;
    this._timer = null;
    this._buffer = [];
    this._started = false;
    this.channel = null;
    this.channelId = '';
  }

  /**
   * Attach exactly one `messageCreate` listener and start the flush timer.
   * Returns false without touching the client when the per-bot token is empty
   * or `enabled` is not exactly true.
   */
  async start(client, bot, cfg = {}) {
    // Stop a live instance before any config gate: a disabled/blank restart must
    // leave no listener or timer behind and must not keep relaying.
    if (this._started) this.stop();
    if (!client || typeof client.on !== 'function') return false;
    if (!bot || typeof bot !== 'object') return false;
    const token = cfg && typeof cfg.token === 'string' ? cfg.token.trim() : '';
    if (!token || cfg.enabled !== true) return false;

    this._client = client;
    this._bot = bot;
    this._cfg = cfg;
    this._deps = {
      profiles: cfg.profiles,
      aliases: cfg.aliases,
      save: cfg.save,
    };
    this._buffer = [];
    this._started = true;

    await this._resolveChannel(client, bot, cfg);

    // A restart can supersede this start while channel resolution is in flight.
    // Never install a listener/timer for a stale generation.
    if (typeof cfg.isCurrent === 'function') {
      let current = false;
      try { current = cfg.isCurrent() !== false; } catch (_) { current = false; }
      if (!current) {
        this.stop();
        return false;
      }
    }

    this._listener = (msg) => {
      Promise.resolve()
        .then(() => this.onMessage(msg))
        .catch((err) => this._log('error', err));
    };
    client.on('messageCreate', this._listener);

    this._timer = setInterval(() => {
      this.flush().catch(() => {});
    }, this.flushIntervalMs);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();

    return true;
  }

  /**
   * Remove only this bridge's listener and timer. The injected client is never
   * destroyed and no offline/process-exit notice is sent.
   */
  stop() {
    const client = this._client;
    if (client) {
      const remove = typeof client.off === 'function'
        ? client.off.bind(client)
        : (typeof client.removeListener === 'function' ? client.removeListener.bind(client) : null);
      if (remove && this._listener) {
        try { remove('messageCreate', this._listener); } catch (_) { /* best effort */ }
      }
    }
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._listener = null;
    this._started = false;
    this._client = null;
    this._bot = null;
    this._cfg = null;
    this._deps = null;
    this.channel = null;
    this.channelId = '';
    this._buffer = [];
  }

  /**
   * Buffer one Minecraft log line. Noise is dropped; game/chat-game lines flush
   * the batch and are sent on their own immediately. Returns false when the
   * line was not retained.
   */
  queueLine(line) {
    if (typeof line !== 'string') return false;
    const text = cleanLine(line);
    if (!shouldRelayLine(text)) return false;

    if (isGameLine(text)) {
      this.flush();
      this._send(text);
      return true;
    }

    const buffered = this._buffer.join('\n');
    if (buffered && buffered.length + 1 + text.length > this.maxChars) this.flush();
    this._buffer.push(text);
    if (this._buffer.join('\n').length >= this.batchChars) this.flush();
    return true;
  }

  /**
   * Send the buffered batch and clear it first, so a failed send cannot be
   * retried forever. Returns a Promise<boolean>; failures are swallowed and
   * logged, never thrown.
   */
  flush() {
    if (!this._buffer.length) return Promise.resolve(false);
    const text = this._buffer.join('\n').slice(0, this.maxChars);
    this._buffer = [];
    return this._send(text);
  }

  /** Handle one inbound Discord message. */
  async onMessage(msg) {
    if (!this._started || !msg) return false;
    if (!msg.author || msg.author.bot) return false;

    const channelId = msg.channelId != null
      ? String(msg.channelId)
      : (msg.channel && msg.channel.id != null ? String(msg.channel.id) : '');
    if (!this.channelId || channelId !== this.channelId) return false;

    const raw = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!raw) return false;

    // Same order as the panel chat action: aliases first, then route.
    const commandText = this._resolveAlias(raw);
    const routed = routePanelCommand(commandText);

    if (routed.handled) {
      if (routed.action !== 'repeat' && this._bot) this._bot._lastPanelCommand = raw;
      try {
        await executeAutomationCommand(this._bot, routed, this._deps || {});
      } catch (err) {
        // A failed automation command still reacted and must NOT fall through
        // to game chat.
        this._log('error', err);
      }
      await this._react(msg, '⚙️');
      return true;
    }

    try {
      if (this._bot && typeof this._bot.sendChat === 'function') {
        const pending = this._bot.sendChat(commandText);
        if (pending && typeof pending.catch === 'function') {
          pending.catch((err) => this._log('warn', err));
        }
      }
    } catch (err) {
      this._log('warn', err);
    }
    await this._react(msg, '📨');
    return true;
  }

  // ── Internals ───────────────────────────────────────────────────────────

  _resolveAlias(text) {
    const aliases = this._deps && this._deps.aliases;
    if (!aliases || typeof aliases.resolve !== 'function') return text;
    try {
      const resolved = aliases.resolve(text);
      return typeof resolved === 'string' && resolved.trim() ? resolved : text;
    } catch (_) {
      return text;
    }
  }

  async _react(msg, emoji) {
    if (!msg || typeof msg.react !== 'function') return;
    try { await msg.react(emoji); } catch (_) { /* reaction failures are cosmetic */ }
  }

  async _resolveChannel(client, bot, cfg) {
    const configured = cfg.channelId == null ? '' : String(cfg.channelId).trim();
    if (configured) {
      this.channelId = configured;
      await this._fetchConfiguredChannel();
      return;
    }

    const guild = await this._getGuild(client, cfg.guildId);
    if (!guild) return;
    const name = channelNameFor(bot && bot.username);
    let channel = findChannelByName(guild.channels, name);
    if (!channel && guild.channels && typeof guild.channels.create === 'function') {
      try {
        channel = await guild.channels.create({
          name,
          type: 0, // GuildText
          topic: '🟢 Minecraft bot bridge — MC chat appears here; type commands or chat to send back.',
          reason: 'Minecraft bot bridge channel',
        });
      } catch (err) {
        this._log('warn', err);
      }
    }
    if (channel) {
      this.channel = channel;
      this.channelId = channel.id != null ? String(channel.id) : '';
    }
  }

  async _fetchConfiguredChannel() {
    if (!this._client || !this.channelId) return;
    try {
      const cache = this._client.channels && this._client.channels.cache;
      const cached = cache && typeof cache.get === 'function' ? cache.get(this.channelId) : null;
      if (cached) {
        this.channel = cached;
        return;
      }
      if (this._client.channels && typeof this._client.channels.fetch === 'function') {
        this.channel = await this._client.channels.fetch(this.channelId);
      }
    } catch (err) {
      this._log('warn', err);
    }
  }

  async _getGuild(client, guildId) {
    if (!client || guildId == null || guildId === '') return null;
    const id = String(guildId);
    try {
      const cached = client.guilds && client.guilds.cache && typeof client.guilds.cache.get === 'function'
        ? client.guilds.cache.get(id)
        : null;
      if (cached) return cached;
    } catch (_) { /* fall through to fetch */ }
    try {
      if (client.guilds && typeof client.guilds.fetch === 'function') {
        return await client.guilds.fetch(id);
      }
    } catch (err) {
      this._log('warn', err);
    }
    return null;
  }

  _channelForSend() {
    if (this.channel && typeof this.channel.send === 'function') return this.channel;
    if (this._client && this.channelId) {
      try {
        const cache = this._client.channels && this._client.channels.cache;
        const cached = cache && typeof cache.get === 'function' ? cache.get(this.channelId) : null;
        if (cached && typeof cached.send === 'function') {
          this.channel = cached;
          return cached;
        }
      } catch (_) { /* ignore bad cache */ }
    }
    return null;
  }

  _send(text) {
    const content = String(text || '').slice(0, this.maxChars);
    if (!content) return Promise.resolve(false);
    const channel = this._channelForSend();
    if (!channel) {
      this._log('warn', 'no Discord channel is available for relay');
      return Promise.resolve(false);
    }

    let pending;
    try {
      pending = channel.send(content);
    } catch (err) {
      this._log('error', err);
      return Promise.resolve(false);
    }
    return Promise.resolve(pending).then(
      () => true,
      (err) => {
        this._log('error', err);
        return false;
      },
    );
  }

  _log(level, err) {
    const logger = this.logger;
    if (!logger) return;
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    const fn = typeof logger[level] === 'function'
      ? logger[level]
      : (typeof logger.error === 'function' ? logger.error : null);
    if (!fn) return;
    try { fn.call(logger, `Discord bridge: ${message}`); } catch (_) { /* logging is best effort */ }
  }
}

module.exports = {
  channelNameFor,
  shouldRelayLine,
  shouldMirrorLog,
  BotDiscordBridge,
};
