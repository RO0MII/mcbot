'use strict';

/*
 * TPA killer.
 *
 * Two modes ported from BananaMoney:
 *   main — wait for a teleport request from one target, accept it with
 *          `/tpaaccept <target>` (this server ignores plain `/tpaccept`), then
 *          attack the arriving player with the best sword in a 1.9 PVP loop.
 *   send — send `/tpa <target>` every five seconds.
 *
 * The module is default-off (`tpKiller`) and is mutually exclusive with the
 * trusted-player TPA watcher. `resolveTpaOwner()` is the single decision point
 * Task 7 uses before wiring either clicker. Plain `/tpaccept` is never sent.
 *
 * GUI ownership follows the canonical `bot._guiOwner` string. The killer claims
 * it only immediately before sending the accept command, never steals it from
 * the trusted flow or another automation module, and releases it after the
 * Confirm click or after a bounded timeout.
 */

const { normalizeAutomation } = require('./config');
const { findTpaConfirmSlot } = require('./gui-manager');

const GUI_OWNER = 'tpKiller';
const SWORD_TIERS = Object.freeze([
  'netherite_sword',
  'diamond_sword',
  'iron_sword',
  'stone_sword',
  'golden_sword',
  'wooden_sword',
]);
const TP_KILL_MODES = ['main', 'send', 'off', 'status'];
const ATTACK_INTERVAL_MS = 625;
const SEND_INTERVAL_MS = 5000;
const CONFIRM_TIMEOUT_MS = 15000;
const ACCEPT_COOLDOWN_MS = 15000;
const CLICK_DELAY_MS = 400;
const ATTACK_REACH = 3.5;
const ATTACK_DROP_RANGE = 6;
const TARGET_RE = /^[A-Za-z0-9_]{1,16}$/;

// The server writes some labels in Unicode small caps, e.g. "ᴄᴏɴꜰɪʀᴍ".
const FANCY = {
  'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h',
  'ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p',
  'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z',
};

function normalizeChat(value) {
  return String(value == null ? '' : value)
    .replace(/§[0-9a-fk-or]/gi, '')
    .replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢ]/g, (c) => FANCY[c] || c);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanTarget(value) {
  const target = typeof value === 'string' ? value.trim() : '';
  return TARGET_RE.test(target) ? target : '';
}

// `!tpkill main|send|off|status [player]`. `off` never carries a target, and
// `main`/`send` require one. `status` may omit it and report the idle state.
function parseTpKillCommand(text) {
  if (typeof text !== 'string') return null;
  const match = /^!tpkill(?:\s+(.*))?$/i.exec(text.trim());
  if (!match) return null;

  const parts = (match[1] || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;

  const mode = parts[0].toLowerCase();
  if (!TP_KILL_MODES.includes(mode)) return null;
  if (parts.length > 2) return null;

  const target = parts[1] || '';
  if (mode === 'off') return { mode, target: '' };
  if (target && !TARGET_RE.test(target)) return null;
  if (mode !== 'status' && !target) return null;
  return { mode, target };
}

// Server wording varies by EssentialsX version, so match the exact player name
// followed by a teleport-request verb. Player chat and our own outgoing echo
// are excluded before the verb match.
const TPA_VERB = '(?:' +
  'sent\\s+you\\s+(?:a\\s+)?(?:tpa|tpahere|teleport)\\s+request' +
  '|(?:has\\s+)?requested(?:\\s+to)?[^\\n]{0,80}\\bteleport\\b' +
  '|would\\s+like[^\\n]{0,80}\\bteleport\\b' +
  '|wants?[^\\n]{0,80}\\bteleport\\b' +
  '|wishes[^\\n]{0,80}\\bteleport\\b' +
  ')';
const SELF_REQUEST_RE = /\byou\s+(?:have\s+|just\s+)?request(?:ed|ing)?\b|\brequest\s+sent\b/i;

function isTpRequestFor(text, target) {
  const name = cleanTarget(target);
  const line = normalizeChat(text).trim();
  if (!name || !line) return false;

  const escaped = escapeRegExp(name);
  if (new RegExp('^\\s*(?:<\\s*)?' + escaped + '\\s*(?:>|:)', 'i').test(line)) return false;
  if (SELF_REQUEST_RE.test(line)) return false;
  return new RegExp('\\b' + escaped + '\\b[^\\n]{0,160}' + TPA_VERB, 'i').test(line);
}

function shouldAttack(distance) {
  const d = Number(distance);
  return Number.isFinite(d) && d >= 0 && d <= ATTACK_REACH;
}

// Mutually exclusive TPA controllers. A conflicting config (both true) resolves
// to the explicit per-bot killer so Task 7 can clear the trusted watcher; it is
// never allowed to resolve to two clickers at once.
function resolveTpaOwner(state) {
  const s = state && typeof state === 'object' ? state : {};
  if (s.killerEnabled === true) return 'killer';
  if (s.trustedEnabled === true) return 'trusted';
  return 'none';
}

function distanceBetween(from, to) {
  if (!from || !to) return Infinity;
  if (typeof from.distanceTo === 'function') {
    try {
      const d = Number(from.distanceTo(to));
      if (Number.isFinite(d)) return d;
    } catch (_) {}
  }
  const dx = Number(from.x) - Number(to.x);
  const dy = Number(from.y) - Number(to.y);
  const dz = Number(from.z) - Number(to.z);
  if (![dx, dy, dz].every(Number.isFinite)) return Infinity;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function headPosition(position) {
  if (!position) return null;
  if (typeof position.offset === 'function') {
    try { return position.offset(0, 1.6, 0); } catch (_) {}
  }
  const x = Number(position.x);
  const y = Number(position.y);
  const z = Number(position.z);
  if (![x, y, z].every(Number.isFinite)) return null;
  return { x, y: y + 1.6, z };
}

function ownerName(bot) {
  if (!bot || typeof bot !== 'object') return '';
  if (typeof bot._guiOwner === 'string') return bot._guiOwner;
  if (bot.bot && typeof bot.bot === 'object' && bot.bot !== bot &&
      typeof bot.bot._guiOwner === 'string') {
    return bot.bot._guiOwner;
  }
  return '';
}

class TpKiller {
  constructor(opts = {}) {
    const option = (name, fallback, min) => {
      const value = Number(opts[name]);
      return Number.isFinite(value) && value >= min ? value : fallback;
    };
    this._attackIntervalMs = option('attackIntervalMs', ATTACK_INTERVAL_MS, 1);
    this._sendIntervalMs = option('sendIntervalMs', SEND_INTERVAL_MS, 1);
    this._confirmTimeoutMs = option('confirmTimeoutMs', CONFIRM_TIMEOUT_MS, 1);
    this._acceptCooldownMs = option('acceptCooldownMs', ACCEPT_COOLDOWN_MS, 0);
    this._clickDelayMs = option('clickDelayMs', CLICK_DELAY_MS, 0);
    this._log = typeof opts.log === 'function' ? opts.log : null;

    this._bot = null;
    this._cfg = null;
    this._running = false;
    this._mode = null;
    this._target = '';
    this._listenerBot = null;
    this._onMessage = null;
    this._attackTimer = null;
    this._sendTimer = null;
    this._confirmTimer = null;
    this._confirmUntil = 0;
    this._lastAcceptAt = 0;
    this._isAttacking = false;
    this._busy = false;
    this._confirmClicking = false;
  }

  get running() { return this._running; }
  get mode() { return this._mode; }
  get targetPlayer() { return this._target; }
  get isAttacking() { return this._isAttacking; }

  // Default-off. With `tpKiller` on, the configured mode is started. `off` and
  // `status` leave the module running and idle so panel commands still work.
  start(bot, cfg) {
    const config = normalizeAutomation(cfg);
    if (!config.tpKiller || !bot) return false;
    if (this._running) return true;

    this._bot = bot;
    this._cfg = config;
    this._running = true;

    const target = cleanTarget(config.tpKillTarget);
    if (config.tpKillMode === 'main') {
      if (target) this.startMain(target);
      else this._logAt('warn', 'TP Kill: main mode has no valid target; staying idle.');
    } else if (config.tpKillMode === 'send') {
      if (target) this.startSend(target);
      else this._logAt('warn', 'TP Kill: send mode has no valid target; staying idle.');
    }
    return true;
  }

  stop() {
    const hadMode = Boolean(this._mode);
    this._teardownMode();
    if (hadMode) this._logAt('info', 'TP Kill system: STOPPED');
    this._running = false;
    this._bot = null;
    this._cfg = null;
    this._lastAcceptAt = 0;
  }

  startMain(playerName) {
    const target = cleanTarget(playerName);
    if (!this._bot || !target) return false;

    this._teardownMode();
    this._mode = 'main';
    this._target = target;
    this._running = true;

    this.equipBestSword();
    const listenerBot = this._rawBot() || this._bot;
    this._listenerBot = listenerBot;
    this._onMessage = (message, position) => {
      if (position === 'game_info') return;
      this.onMessage(message, position);
    };
    if (listenerBot && typeof listenerBot.on === 'function') {
      listenerBot.on('messagestr', this._onMessage);
    }

    this._attackTimer = setInterval(() => this._attackTick(), this._attackIntervalMs);
    if (this._attackTimer && typeof this._attackTimer.unref === 'function') {
      this._attackTimer.unref();
    }
    this._logAt('info', `TP Kill: MAIN mode waiting for a TPA from ${target}.`);
    return true;
  }

  startSend(mainBotName) {
    const target = cleanTarget(mainBotName);
    if (!this._bot || !target) return false;

    this._teardownMode();
    this._mode = 'send';
    this._target = target;
    this._running = true;

    this.sendTpa();
    this._sendTimer = setInterval(() => {
      if (!this._running || this._mode !== 'send') return;
      this.sendTpa();
    }, this._sendIntervalMs);
    if (this._sendTimer && typeof this._sendTimer.unref === 'function') {
      this._sendTimer.unref();
    }
    this._logAt('info', `TP Kill: SEND mode sending /tpa ${target}.`);
    return true;
  }

  // Panel command path. Returns status text for `status`, otherwise a boolean.
  applyCommand(command) {
    if (!command || typeof command !== 'object') return false;
    switch (command.mode) {
      case 'off':
        this.stop();
        return true;
      case 'status':
        return this.getStatus();
      case 'main':
        return this.startMain(command.target);
      case 'send':
        return this.startSend(command.target);
      default:
        return false;
    }
  }

  // Task 7 may forward chat here instead of relying on the internal listener.
  onMessage(text, position) {
    if (position === 'game_info') return false;
    return this.handleMainMessage(text);
  }

  handleMainMessage(message) {
    if (!this._running || this._mode !== 'main' || !this._target) return false;
    if (!isTpRequestFor(message, this._target)) return false;
    return this.acceptTpa(this._target);
  }

  acceptTpa(playerName) {
    const target = cleanTarget(playerName) || this._target;
    if (!this._running || this._mode !== 'main' || !target) return false;

    const at = Date.now();
    if (at - this._lastAcceptAt < this._acceptCooldownMs) return false;

    const owner = ownerName(this._bot);
    if (owner && owner !== GUI_OWNER) {
      this._logAt('warn', `TP Kill: GUI owner is ${owner}; not accepting ${target}.`);
      return false;
    }

    this._writeGuiOwner(GUI_OWNER);
    if (!this._isGuiOwner()) return false;

    if (!this._send(`/tpaaccept ${target}`)) {
      this._releaseGui();
      return false;
    }

    this._lastAcceptAt = at;
    this._confirmUntil = at + this._confirmTimeoutMs;
    this.equipBestSword();
    this._logAt('ok', `TP Kill: accepting ${target} with /tpaaccept ${target}.`);
    return true;
  }

  sendTpa() {
    const raw = this._rawBot();
    if (!raw || !this._target) return false;
    const command = `/tpa ${this._target}`;
    try {
      if (typeof raw.chat === 'function') {
        raw.chat(command);
        return true;
      }
    } catch (_) {}
    try {
      if (this._bot && typeof this._bot.sendChat === 'function') {
        this._bot.sendChat(command);
        return true;
      }
    } catch (_) {}
    return false;
  }

  equipBestSword() {
    const raw = this._rawBot();
    if (!raw) return null;
    let items = [];
    try {
      if (raw.inventory && typeof raw.inventory.items === 'function') {
        items = raw.inventory.items();
      }
    } catch (_) {}
    if (!Array.isArray(items)) return null;

    let sword = null;
    for (const tier of SWORD_TIERS) {
      sword = items.find((item) => item && item.name === tier);
      if (sword) break;
    }
    if (!sword) {
      sword = items.find((item) => item && typeof item.name === 'string' && item.name.includes('sword'));
    }
    if (!sword) {
      this._logAt('warn', 'TP Kill: no sword found in inventory.');
      return null;
    }

    try {
      if (typeof raw.equip === 'function') {
        const result = raw.equip(sword, 'hand');
        if (result && typeof result.then === 'function') result.catch(() => {});
      }
    } catch (_) {}
    return sword;
  }

  async tryAttackTarget() {
    const raw = this._rawBot();
    if (!raw || !raw.entity || !this._target) return false;

    const player = this._findPlayer();
    if (!player || !player.entity) return false;

    const distance = distanceBetween(raw.entity.position, player.entity.position);
    if (!shouldAttack(distance)) {
      if (this._isAttacking && distance > ATTACK_DROP_RANGE) {
        this._isAttacking = false;
        this._logAt('info', `TP Kill: target ${this._target} out of range (${distance.toFixed(1)}).`);
      }
      return false;
    }
    if (this._busy) return false;

    this._busy = true;
    try {
      if (!this._isAttacking) {
        this._isAttacking = true;
        this.equipBestSword();
        this._logAt('info', `TP Kill: target ${this._target} in range, attacking.`);
      }
      const head = headPosition(player.entity.position);
      if (head && typeof raw.lookAt === 'function') await raw.lookAt(head, true);
      if (typeof raw.attack === 'function') raw.attack(player.entity);
      return true;
    } catch (_) {
      return false;
    } finally {
      this._busy = false;
    }
  }

  // Task 7 forwards a window only to the current owner. The second ownership
  // check here guarantees a stray event can never make us click a foreign GUI.
  async onWindowOpen(window) {
    // Any window event supersedes a pending confirm click, even a foreign one
    // that fails the TPA guard below. Without this, the old timer would fire
    // into whichever window is current after the replacement.
    if (this._confirmTimer) {
      clearTimeout(this._confirmTimer);
      this._confirmTimer = null;
    }

    if (!this._running || this._mode !== 'main' || !window) return false;
    if (!this._isGuiOwner()) return false;
    if (!this._confirmUntil || this._confirmClicking) return false;
    if (Date.now() > this._confirmUntil) {
      this._expireConfirm();
      return false;
    }

    // Never click a shop/economy "Accept" menu that happens to open while the
    // TPA accept is armed. The trusted flow's TPA-title check and green-glass
    // preference are applied here as well.
    const slot = findTpaConfirmSlot(window, window.title);
    if (slot == null) return false;

    const click = () => this._fireConfirmClick(window, slot);
    if (this._clickDelayMs > 0) {
      this._confirmTimer = setTimeout(click, this._clickDelayMs);
      if (this._confirmTimer && typeof this._confirmTimer.unref === 'function') {
        this._confirmTimer.unref();
      }
      return true;
    }
    return click();
  }

  getStatus() {
    if (!this._mode) return 'TP Kill: OFF';
    if (this._mode === 'main') {
      return `TP Kill: MAIN mode | Target: ${this._target} | ${this._isAttacking ? 'ATTACKING' : 'Waiting...'}`;
    }
    if (this._mode === 'send') {
      return `TP Kill: SEND mode | Sending /tpa to: ${this._target}`;
    }
    return 'TP Kill: Unknown state';
  }

  // ── internals ──

  _teardownMode() {
    if (this._attackTimer) clearInterval(this._attackTimer);
    if (this._sendTimer) clearInterval(this._sendTimer);
    if (this._confirmTimer) clearTimeout(this._confirmTimer);
    this._attackTimer = null;
    this._sendTimer = null;
    this._confirmTimer = null;
    this._confirmUntil = 0;

    if (this._listenerBot && this._onMessage && typeof this._listenerBot.removeListener === 'function') {
      try { this._listenerBot.removeListener('messagestr', this._onMessage); } catch (_) {}
    }
    this._listenerBot = null;
    this._onMessage = null;

    this._releaseGui();
    this._mode = null;
    this._target = '';
    this._isAttacking = false;
    this._busy = false;
    this._confirmClicking = false;
  }

  _attackTick() {
    if (!this._running || this._mode !== 'main') return;
    this._expireConfirm();
    if (this._busy) return;
    this.tryAttackTarget().catch(() => {});
  }

  // Re-validate immediately before the delayed click: the same window must
  // still be current, still ours, and still look like a TPA confirmation.
  _fireConfirmClick(window, slot) {
    this._confirmTimer = null;
    if (!this._running || this._mode !== 'main' || !this._isGuiOwner()) {
      this._finishConfirm();
      return false;
    }
    if (!this._confirmUntil) {
      this._finishConfirm();
      return false;
    }
    if (Date.now() > this._confirmUntil) {
      this._expireConfirm();
      return false;
    }
    if (this._confirmClicking) return false;

    const raw = this._rawBot();
    if (!raw || raw.currentWindow !== window) {
      this._logAt('warn', 'TP Kill: window changed before the Confirm click; aborting.');
      this._finishConfirm();
      return false;
    }
    const validSlot = findTpaConfirmSlot(window, window.title);
    if (validSlot == null || validSlot !== slot) {
      this._logAt('warn', 'TP Kill: window no longer looks like a TPA confirmation; aborting.');
      this._finishConfirm();
      return false;
    }
    return this._clickConfirm(slot);
  }

  async _clickConfirm(slot) {
    if (this._confirmClicking) return false;
    this._confirmClicking = true;
    try {
      const raw = this._rawBot();
      if (!raw || typeof raw.clickWindow !== 'function') return false;
      const result = raw.clickWindow(slot, 0, 0);
      if (result && typeof result.then === 'function') await result;
      this._logAt('ok', `TP Kill: clicked Confirm in slot ${slot}.`);
      return true;
    } catch (error) {
      this._logAt('err', `TP Kill: Confirm click failed: ${error && error.message ? error.message : error}`);
      return false;
    } finally {
      this._finishConfirm();
      this._confirmClicking = false;
    }
  }

  _finishConfirm() {
    if (this._confirmTimer) clearTimeout(this._confirmTimer);
    this._confirmTimer = null;
    this._confirmUntil = 0;
    this._releaseGui();
  }

  _expireConfirm() {
    if (!this._confirmUntil) return;
    if (Date.now() <= this._confirmUntil) return;
    this._logAt('warn', 'TP Kill: no Confirm GUI arrived; releasing the GUI.');
    this._finishConfirm();
  }

  _findPlayer() {
    const raw = this._rawBot();
    if (!raw || !raw.players || typeof raw.players !== 'object') return null;
    const wanted = this._target.toLowerCase();
    const key = Object.keys(raw.players).find((name) => name.toLowerCase() === wanted);
    return key ? raw.players[key] : null;
  }

  _rawBot() {
    const bot = this._bot;
    if (!bot) return null;
    if (bot.bot && typeof bot.bot === 'object' && bot.bot !== bot) return bot.bot;
    return bot;
  }

  _owner() {
    return ownerName(this._bot);
  }

  _isGuiOwner() {
    return this._owner() === GUI_OWNER;
  }

  _writeGuiOwner(owner) {
    if (!this._bot || typeof this._bot !== 'object') return;
    try { this._bot._guiOwner = owner; } catch (_) {}
  }

  _releaseGui() {
    if (!this._isGuiOwner()) return;
    this._writeGuiOwner(null);
  }

  _send(text) {
    const raw = this._rawBot();
    try {
      if (raw && typeof raw.chat === 'function') {
        raw.chat(text);
        return true;
      }
    } catch (_) {}
    try {
      if (this._bot && typeof this._bot.sendChat === 'function') {
        this._bot.sendChat(text);
        return true;
      }
    } catch (_) {}
    return false;
  }

  _logAt(level, message) {
    if (this._log) {
      try { this._log(level, message); } catch (_) {}
      return;
    }
    if (level === 'err' || level === 'warn') {
      try { console.warn(message); } catch (_) {}
    }
  }
}

module.exports = {
  GUI_OWNER,
  SWORD_TIERS,
  ATTACK_INTERVAL_MS,
  SEND_INTERVAL_MS,
  CONFIRM_TIMEOUT_MS,
  ACCEPT_COOLDOWN_MS,
  ATTACK_REACH,
  parseTpKillCommand,
  isTpRequestFor,
  shouldAttack,
  resolveTpaOwner,
  TpKiller,
};
