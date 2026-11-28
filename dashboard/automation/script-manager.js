'use strict';

/*
 * Per-bot script manager.
 *
 * Two script kinds are supported:
 *   interval        — send an action every `interval` ms.
 *   message-trigger — send an action when an in-game chat/system line matches.
 *
 * Every action passes `isAllowedScriptAction()` from the canonical config at
 * creation time and again immediately before it is sent. A `command` action is
 * an in-game slash command only; panel `!` automation commands are handled on
 * the explicit panel console path and are never executed from a script.
 *
 * Persistence is one runtime file per bot: `dashboard/data/scripts/<botId>.json`.
 * Runtime-only state (lastRunAt/lastTriggered) stays in memory and the file is
 * written atomically with a `.tmp` + rename, created only on the first change.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isAllowedScriptAction, normalizeAutomation } = require('./config');
const {
  normalizeTrigger,
  matchTrigger,
  sourceFromPosition,
  playerFromMessage,
} = require('./message-trigger');

const SCRIPTS_DIR = path.join(__dirname, '..', 'data', 'scripts');
const MAX_ACTION_LENGTH = 500;
const MAX_NAME_LENGTH = 80;
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const CONTROL_CHAR_TEST = /[\u0000-\u001f\u007f]/;
const ECHO_TTL_MS = 5000;
const ECHO_LEDGER_MAX = 64;

let scriptCounter = 0;

function nextId(prefix) {
  scriptCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${scriptCounter.toString(36)}`;
}

function cleanId(value, prefix) {
  if (typeof value === 'string' && ID_PATTERN.test(value.trim())) return value.trim();
  return nextId(prefix);
}

function cleanName(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const name = value.replace(CONTROL_CHARS, '').trim();
  return name ? name.slice(0, MAX_NAME_LENGTH) : fallback;
}

function finiteNumber(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function cleanCooldown(value) {
  const n = finiteNumber(value);
  if (n == null || n < 0) return 0;
  return Math.min(Math.trunc(n), MAX_COOLDOWN_MS);
}

// Actions are plain `{ type, value }`. Chat text may be anything the dashboard
// allows the bot to say; command actions must be in-game `/` commands.
function normalizeAction(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
  if (typeof action.value !== 'string') return null;
  if (CONTROL_CHAR_TEST.test(action.value)) return null;

  const value = action.value.trim();
  if (!value || value.length > MAX_ACTION_LENGTH) return null;
  if (!isAllowedScriptAction(value)) return null;

  const type = action.type == null ? 'chat' : String(action.type).trim().toLowerCase();
  if (type !== 'chat' && type !== 'command') return null;
  if (type === 'command' && !value.startsWith('/')) return null;

  return { type, value };
}

function makeIntervalScript(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const action = normalizeAction(body.action);
  if (!action) return null;

  const rawInterval = body.interval == null ? 5000 : finiteNumber(body.interval);
  if (rawInterval == null || rawInterval <= 0) return null;
  const interval = Math.min(Math.trunc(rawInterval), MAX_INTERVAL_MS);

  return {
    id: cleanId(body.id, 'interval'),
    name: cleanName(body.name, 'Interval script'),
    type: 'interval',
    interval,
    action,
    enabled: body.enabled !== false,
    cooldown: cleanCooldown(body.cooldown),
    lastRunAt: finiteNumber(body.lastRunAt) || 0,
  };
}

function makeTriggerScript(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const action = normalizeAction(body.action);
  if (!action) return null;
  const trigger = normalizeTrigger(body.trigger);
  if (!trigger) return null;

  return {
    id: cleanId(body.id, 'trigger'),
    name: cleanName(body.name, 'Message trigger'),
    type: 'message-trigger',
    trigger,
    action,
    enabled: body.enabled !== false,
    cooldown: cleanCooldown(body.cooldown),
    lastTriggered: finiteNumber(body.lastTriggered) || 0,
  };
}

function makeScript(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  switch (body.type) {
    case 'interval':
      return makeIntervalScript(body);
    case 'message-trigger':
      return makeTriggerScript(body);
    default:
      return null;
  }
}

function scriptTime(script) {
  if (script.type === 'interval') {
    return finiteNumber(script.lastRunAt) || finiteNumber(script.lastTriggered) || 0;
  }
  if (Object.prototype.hasOwnProperty.call(script, 'lastTriggered')) {
    return finiteNumber(script.lastTriggered) || 0;
  }
  return finiteNumber(script.lastRunAt) || 0;
}

// Server echo suppression compares whole lines, so collapse formatting noise
// without changing the actual text that was sent.
function normalizeChatLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase();
}

function textAfterSpeaker(message) {
  const text = String(message == null ? '' : message);
  const match = text.match(/^<[^>]+>\s*([\s\S]*)$/);
  return match ? match[1] : text;
}

function shouldRunScript(script, message, source, now) {
  if (!script || typeof script !== 'object' || script.enabled === false) return false;

  if (script.type === 'message-trigger') {
    if (!matchTrigger(script.trigger, message, source)) return false;
  }

  const cooldown = finiteNumber(script.cooldown);
  if (cooldown != null && cooldown > 0) {
    const at = finiteNumber(now);
    const last = scriptTime(script);
    if (last > 0 && (at == null ? Date.now() : at) - last < cooldown) return false;
  }
  return true;
}

function cloneScript(script) {
  const out = {
    id: script.id,
    name: script.name,
    type: script.type,
    action: { type: script.action.type, value: script.action.value },
    enabled: script.enabled,
    cooldown: script.cooldown,
  };
  if (script.type === 'interval') {
    out.interval = script.interval;
    out.lastRunAt = script.lastRunAt;
  } else {
    out.trigger = {
      pattern: script.trigger.pattern,
      matchType: script.trigger.matchType,
      ignoreCase: script.trigger.ignoreCase,
      source: script.trigger.source,
    };
    out.lastTriggered = script.lastTriggered;
  }
  return out;
}

function defaultFileFor(botId) {
  const id = typeof botId === 'string' && BOT_ID_PATTERN.test(botId.trim())
    ? botId.trim()
    : 'default';
  return path.join(SCRIPTS_DIR, `${id}.json`);
}

function resolveConstructor(botIdOrOptions, maybeOptions) {
  let botId = null;
  let options = {};
  if (botIdOrOptions && typeof botIdOrOptions === 'object' && !Array.isArray(botIdOrOptions)) {
    options = botIdOrOptions;
    botId = options.botId || options.id;
  } else {
    botId = botIdOrOptions;
    if (typeof maybeOptions === 'string') options = { file: maybeOptions };
    else if (maybeOptions && typeof maybeOptions === 'object') options = maybeOptions;
  }
  const file = typeof options.file === 'string' && options.file.trim()
    ? options.file
    : (options.dir ? path.join(options.dir, `${typeof botId === 'string' && BOT_ID_PATTERN.test(botId.trim()) ? botId.trim() : 'default'}.json`) : defaultFileFor(botId));
  return {
    botId: typeof botId === 'string' && botId.trim() ? botId.trim() : null,
    file,
    log: typeof options.log === 'function' ? options.log : null,
  };
}

class ScriptManager {
  constructor(botIdOrOptions, maybeOptions) {
    const opts = resolveConstructor(botIdOrOptions, maybeOptions);
    this.botId = opts.botId;
    this._file = opts.file;
    this._log = opts.log;

    this._scripts = new Map();
    this._intervals = new Map();
    this._sentLedger = new Map();
    this._bot = null;
    this._cfg = null;
    this._listenerBot = null;
    this._onMessage = null;
    this._running = false;

    for (const script of this._read()) this._scripts.set(script.id, script);
  }

  get running() { return this._running; }

  // Load scripts from disk into memory. An enabled interval starts timing only
  // after `start(bot)`, so constructing a manager never touches a bot.
  list() {
    return this._scripts.size === 0 ? [] : Array.from(this._scripts.values()).map(cloneScript);
  }

  get(id) {
    const script = this._scripts.get(id);
    return script ? cloneScript(script) : null;
  }

  register(body) {
    const script = makeScript(body);
    if (!script) return null;
    if (this._scripts.has(script.id)) script.id = nextId(script.type === 'interval' ? 'interval' : 'trigger');
    this._scripts.set(script.id, script);
    if (!this._write()) {
      this._scripts.delete(script.id);
      return null;
    }
    if (this._running && script.type === 'interval' && script.enabled) this._startInterval(script);
    return script.id;
  }

  enable(id) {
    const script = this._scripts.get(id);
    if (!script) return false;
    script.enabled = true;
    if (!this._write()) return false;
    if (this._running && script.type === 'interval') this._startInterval(script);
    return true;
  }

  disable(id) {
    const script = this._scripts.get(id);
    if (!script) return false;
    script.enabled = false;
    if (!this._write()) return false;
    if (script.type === 'interval') this._stopInterval(id);
    return true;
  }

  delete(id) {
    const script = this._scripts.get(id);
    if (!script) return false;
    this._scripts.delete(id);
    this._stopInterval(id);
    this._write();
    return true;
  }

  // Start runtime execution. Scripts are default-off: the canonical config's
  // `scriptsEnabled` must be explicitly true. The normalized config is kept so
  // `reload()` cannot accidentally resume execution after a toggle-off.
  start(bot, cfg) {
    if (!bot || typeof bot !== 'object') return false;
    const config = normalizeAutomation(cfg);
    if (config.scriptsEnabled !== true) {
      if (this._running) this.stop();
      return false;
    }
    if (this._running && this._bot === bot) {
      this._cfg = config;
      return true;
    }
    if (this._running) this.stop();

    this._bot = bot;
    this._cfg = config;
    this._running = true;

    const listenerBot = this._rawBot() || bot;
    if (typeof listenerBot.on === 'function') {
      this._listenerBot = listenerBot;
      this._onMessage = (message, position) => {
        if (position === 'game_info') return;
        this.onMessage(message, position);
      };
      listenerBot.on('messagestr', this._onMessage);
    }

    for (const script of this._scripts.values()) {
      if (script.type === 'interval' && script.enabled) this._startInterval(script);
    }
    return true;
  }

  stop() {
    for (const id of Array.from(this._intervals.keys())) this._stopInterval(id);
    this._detachListener();
    this._running = false;
    this._bot = null;
    this._cfg = null;
    this._sentLedger.clear();
    return true;
  }

  destroy() {
    return this.stop();
  }

  reload() {
    const wasRunning = this._running;
    const bot = this._bot;
    const cfg = this._cfg;
    this.stop();
    this._scripts.clear();
    for (const script of this._read()) this._scripts.set(script.id, script);
    if (wasRunning && bot) return this.start(bot, cfg);
    return this.list();
  }

  // Task 7 may forward lines here instead of relying on the internal listener.
  onMessage(message, position, player) {
    if (!this._running) return [];
    const source = sourceFromPosition(position);
    const text = typeof message === 'string' ? message : String(message == null ? '' : message);
    const playerName = typeof player === 'string' ? player : (playerFromMessage(text) || '');

    // The server echoes the bot's own chat back through `messagestr`. Consume
    // the one-shot ledger entry first, then suppress any other line attributed
    // to this bot so a "match X -> say X" trigger cannot loop forever.
    if (this._consumeSentEcho(text)) return [];
    if (this._isOwnLine(text, playerName)) return [];

    const at = Date.now();
    const ran = [];

    for (const script of this._scripts.values()) {
      if (script.type !== 'message-trigger') continue;
      if (!shouldRunScript(script, text, source, at)) continue;
      script.lastTriggered = at;
      if (this._send(script.action, { message: text, player: playerName })) ran.push(script.id);
    }
    return ran;
  }

  // Run every interval script that is due now. Timer callbacks use this too,
  // and tests can drive it with a synthetic clock.
  runDue(now) {
    if (!this._running) return 0;
    const at = finiteNumber(now);
    const clock = at == null ? Date.now() : at;
    let count = 0;
    for (const script of this._scripts.values()) {
      if (script.type !== 'interval') continue;
      if (!shouldRunScript(script, '', 'chat', clock)) continue;
      script.lastRunAt = clock;
      if (this._send(script.action, {})) count += 1;
    }
    return count;
  }

  _startInterval(script) {
    this._stopInterval(script.id);
    const timer = setInterval(() => {
      const current = this._scripts.get(script.id);
      if (!current || !current.enabled) return;
      if (!shouldRunScript(current, '', 'chat', Date.now())) return;
      current.lastRunAt = Date.now();
      this._send(current.action, {});
    }, script.interval);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this._intervals.set(script.id, timer);
  }

  _stopInterval(id) {
    const timer = this._intervals.get(id);
    if (timer) clearInterval(timer);
    this._intervals.delete(id);
  }

  _ownUsername() {
    const raw = this._rawBot();
    const candidates = [
      raw && raw.username,
      this._bot && this._bot.username,
      this._bot && this._bot.name,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) return normalizeChatLine(candidate);
    }
    return '';
  }

  _isOwnLine(message, player) {
    const own = this._ownUsername();
    if (!own) return false;
    const speaker = typeof player === 'string' && player ? player : playerFromMessage(message);
    if (!speaker) return false;
    return normalizeChatLine(speaker) === own;
  }

  _rememberSent(value) {
    const line = normalizeChatLine(value);
    if (!line) return;
    const at = Date.now();
    this._pruneSentLedger(at);
    if (this._sentLedger.size >= ECHO_LEDGER_MAX) {
      const oldest = this._sentLedger.keys().next().value;
      if (oldest != null) this._sentLedger.delete(oldest);
    }
    this._sentLedger.set(line, at + ECHO_TTL_MS);
  }

  // One-shot: an echoed line can satisfy at most one ledger entry, so a real
  // player saying the same text just after the echo is not muted forever.
  _consumeSentEcho(message) {
    const at = Date.now();
    this._pruneSentLedger(at);
    const exact = normalizeChatLine(message);
    if (exact && this._sentLedger.has(exact)) {
      this._sentLedger.delete(exact);
      return true;
    }
    const tail = normalizeChatLine(textAfterSpeaker(message));
    if (tail && this._sentLedger.has(tail)) {
      this._sentLedger.delete(tail);
      return true;
    }
    return false;
  }

  _pruneSentLedger(at) {
    for (const [line, expiresAt] of this._sentLedger) {
      if (expiresAt <= at) this._sentLedger.delete(line);
    }
  }

  _send(action, context) {
    const message = context && typeof context.message === 'string' ? context.message : '';
    const player = context && typeof context.player === 'string' ? context.player : '';
    let value = String(action.value)
      .replace(/{message}/g, () => message)
      .replace(/{player}/g, () => player);

    // Substitution can introduce control characters or protected text; re-check
    // the final payload, including the command prefix rule.
    if (CONTROL_CHAR_TEST.test(value)) return false;
    if (!isAllowedScriptAction(value)) return false;
    if (action.type === 'command' && !value.startsWith('/')) return false;

    const raw = this._rawBot();
    try {
      if (raw && typeof raw.chat === 'function') {
        raw.chat(value);
        this._rememberSent(value);
        return true;
      }
    } catch (_) {}
    try {
      if (this._bot && typeof this._bot.sendChat === 'function') {
        this._bot.sendChat(value);
        this._rememberSent(value);
        return true;
      }
    } catch (_) {}
    return false;
  }

  _rawBot() {
    const bot = this._bot;
    if (!bot) return null;
    if (bot.bot && typeof bot.bot === 'object' && bot.bot !== bot) return bot.bot;
    return bot;
  }

  _detachListener() {
    if (!this._onMessage || !this._listenerBot) return;
    const bot = this._listenerBot;
    try {
      if (typeof bot.removeListener === 'function') bot.removeListener('messagestr', this._onMessage);
      else if (typeof bot.off === 'function') bot.off('messagestr', this._onMessage);
    } catch (_) {}
    this._onMessage = null;
    this._listenerBot = null;
  }

  _read() {
    let raw;
    try {
      raw = fs.readFileSync(this._file, 'utf8');
    } catch (_) {
      return [];
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return [];
    }
    const entries = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray(parsed.scripts) ? parsed.scripts : []);
    const out = [];
    const seen = new Set();
    for (const entry of entries) {
      const script = makeScript(entry);
      if (!script || seen.has(script.id)) continue;
      seen.add(script.id);
      out.push(script);
    }
    return out;
  }

  _write() {
    const tmp = `${this._file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this._file), { recursive: true });
      const data = Array.from(this._scripts.values()).map(cloneScript);
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
      fs.renameSync(tmp, this._file);
      return true;
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) {}
      this._logAt('err', `Failed to save scripts: ${e.message || e}`);
      return false;
    }
  }

  _logAt(level, message) {
    if (!this._log) return;
    try { this._log(level, message); } catch (_) {}
  }
}

module.exports = {
  SCRIPTS_DIR,
  MAX_INTERVAL_MS,
  MAX_COOLDOWN_MS,
  normalizeAction,
  makeIntervalScript,
  makeTriggerScript,
  makeScript,
  shouldRunScript,
  ScriptManager,
};
