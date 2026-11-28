'use strict';

/*
 * GUI manager.
 *
 * Manual panel control of the window mineflayer currently has open:
 * `!gui` (inspect), `!click <slot|name>`, `!shift <slot|name>` and `!close`.
 * This module never opens a window, never claims `bot._guiOwner`, and refuses
 * to click or close a GUI owned by another automation module or the trusted TPA
 * flow. That keeps manual console commands from becoming a silent click fight.
 */

const { normalizeAutomation } = require('./config');

const GUI_OWNER = 'guiManager';
const MAX_SLOT = 255;

const FANCY = {
  'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h',
  'ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p',
  'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z',
};

function normalizeText(value) {
  return String(value == null ? '' : value)
    .replace(/§[0-9a-fk-or]/gi, '')
    .replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢ]/g, (c) => FANCY[c] || c)
    .trim()
    .toLowerCase();
}

function itemText(item) {
  if (!item || typeof item !== 'object') return '';
  const parts = [];
  if (item.displayName != null) parts.push(String(item.displayName));
  if (typeof item.name === 'string') parts.push(item.name);
  if (Array.isArray(item.lore)) {
    for (const line of item.lore) parts.push(String(line));
  }
  return normalizeText(parts.join(' '));
}

// Slot index of the first item whose name, display name or lore contains the
// label. Handles the server's Unicode small-caps labels ("ᴄᴏɴꜰɪʀᴍ").
function findConfirmSlot(window, label) {
  const needle = normalizeText(label);
  if (!needle) return null;
  const slots = window && Array.isArray(window.slots) ? window.slots : [];
  for (let i = 0; i < slots.length; i += 1) {
    if (itemText(slots[i]).includes(needle)) return i;
  }
  return null;
}

// A teleport confirmation title contains teleport/tpa/confirm/request. A bare
// "accept" is deliberately not enough: shop and economy menus commonly use
// "Accept offer" and must never be mistaken for a TPA GUI.
function looksLikeTpaTitle(title) {
  const text = normalizeText(title);
  if (!text) return false;
  return /teleport|\btpa\b|confirm|request/.test(text);
}

function isGreenGlass(item) {
  const name = normalizeText(item && item.name);
  const text = itemText(item);
  return ((/(?:green|lime)/.test(name) && /glass|pane/.test(name)) ||
          (/(?:green|lime)/.test(text) && /glass|pane/.test(text)));
}

// Confirm click target for the TPA killer. Mirrors the trusted flow in
// server.js: only a TPA-looking window may be clicked, and a green-glass
// Confirm outranks a weaker plain-text match. A green-glass Confirm is still
// accepted when the title is missing, as in the trusted flow.
function findTpaConfirmSlot(window, title) {
  const looksTpa = looksLikeTpaTitle(title);
  const slots = window && Array.isArray(window.slots) ? window.slots : [];
  const candidates = [];
  for (let i = 0; i < slots.length; i += 1) {
    const item = slots[i];
    const text = itemText(item);
    if (!text) continue;
    const confirm = /confirm|accept/.test(text);
    const glass = isGreenGlass(item);
    const score = glass && confirm ? 3 : confirm ? 2 : glass ? 1 : 0;
    if (score) candidates.push({ slot: i, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return null;
  return best.score >= 3 || looksTpa ? best.slot : null;
}

function cleanName(value) {
  const name = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  return name.slice(0, 64);
}

// Strict numeric slot parser: '' / whitespace / null must not coerce to 0.
function parseSlot(value) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return null;
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    return null;
  }
  if (!/^\d+$/.test(text)) return null;
  const slot = Number(text);
  if (!Number.isSafeInteger(slot) || slot < 0 || slot > MAX_SLOT) return null;
  return slot;
}

// `!gui`, `!click <slot|name>`, `!shift <slot|name>`, `!close`.
// A click/shift target is a slot when it is a plain number, otherwise an item
// name fragment. Unknown commands and malformed targets return null.
function parseGuiCommand(text) {
  if (typeof text !== 'string') return null;
  const match = /^!(gui|click|shift|close)(?:\s+(.*))?$/i.exec(text.trim());
  if (!match) return null;

  const action = match[1].toLowerCase();
  const rest = (match[2] || '').trim();
  if (action === 'gui' || action === 'close') {
    if (rest) return null;
    return { action: action === 'gui' ? 'show' : 'close', slot: null, name: null };
  }

  if (!rest) return null;
  if (/^\d+$/.test(rest)) {
    const slot = parseSlot(rest);
    if (slot == null) return null;
    return { action, slot, name: null };
  }
  if (/^-/.test(rest)) return null;
  const name = cleanName(rest);
  if (!name) return null;
  return { action, slot: null, name };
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

class GuiManager {
  constructor(opts = {}) {
    this._log = typeof opts.log === 'function' ? opts.log : null;
    this._bot = null;
    this._cfg = null;
    this._running = false;
    this._window = null;
  }

  get running() { return this._running; }

  // Default-off. A second start keeps the same instance and returns true.
  start(bot, cfg) {
    const config = normalizeAutomation(cfg);
    if (!config.guiManager || !bot) return false;
    if (this._running) return true;
    this._bot = bot;
    this._cfg = config;
    this._running = true;
    this._window = null;
    return true;
  }

  stop() {
    this._running = false;
    this._bot = null;
    this._cfg = null;
    this._window = null;
  }

  // Task 7 may forward window events here. A foreign owner is never tracked.
  onWindowOpen(window) {
    if (!this._running || !window) return false;
    if (!this._canAct()) return false;
    this._window = window;
    return true;
  }

  onWindowClose(window) {
    if (!this._window || (window && window !== this._window)) return false;
    this._window = null;
    return true;
  }

  showWindow() {
    const window = this._currentWindow();
    if (!window) {
      this._logAt('info', 'No window open.');
      return false;
    }

    this._logAt('info', `=== Window: ${window.title || 'Unknown'} ===`);
    this._logAt('info', `Type: ${window.type || 'unknown'} | Slots: ${Array.isArray(window.slots) ? window.slots.length : 0}`);
    const slots = Array.isArray(window.slots) ? window.slots : [];
    const items = [];
    for (let i = 0; i < slots.length; i += 1) {
      const item = slots[i];
      if (item) items.push(`[${i}] ${item.name} x${item.count == null ? 1 : item.count}`);
    }
    if (!items.length) {
      this._logAt('info', 'Window is empty.');
    } else {
      this._logAt('info', 'Items:');
      for (const line of items) this._logAt('info', line);
    }
    return true;
  }

  async clickSlot(slot, button = 0) {
    const window = this._currentWindow();
    if (!window) {
      this._logAt('err', 'No window open!');
      return false;
    }
    if (!this._canAct()) return false;

    const slots = Array.isArray(window.slots) ? window.slots : [];
    const index = parseSlot(slot);
    if (index == null || index >= slots.length) {
      this._logAt('err', `Invalid slot: ${slot}. Range: 0-${Math.max(0, slots.length - 1)}`);
      return false;
    }

    const raw = this._rawBot();
    if (!raw || typeof raw.clickWindow !== 'function') return false;
    try {
      const result = raw.clickWindow(index, Number(button) || 0, 0);
      if (result && typeof result.then === 'function') await result;
      const item = slots[index];
      this._logAt('info', `Clicked slot ${index}${item ? ` (${item.name})` : ''}`);
      return true;
    } catch (error) {
      this._logAt('err', `Click failed: ${error && error.message ? error.message : error}`);
      return false;
    }
  }

  async shiftClick(slot) {
    const window = this._currentWindow();
    if (!window) {
      this._logAt('err', 'No window open!');
      return false;
    }
    if (!this._canAct()) return false;

    const slots = Array.isArray(window.slots) ? window.slots : [];
    const index = parseSlot(slot);
    if (index == null || index >= slots.length) {
      this._logAt('err', `Invalid slot: ${slot}`);
      return false;
    }

    const raw = this._rawBot();
    if (!raw || typeof raw.clickWindow !== 'function') return false;
    try {
      const result = raw.clickWindow(index, 0, 1); // mode 1 = shift-click
      if (result && typeof result.then === 'function') await result;
      this._logAt('info', `Shift-clicked slot ${index}`);
      return true;
    } catch (error) {
      this._logAt('err', `Shift-click failed: ${error && error.message ? error.message : error}`);
      return false;
    }
  }

  async clickItem(namePart) {
    const slot = this._findItemSlot(namePart);
    if (slot == null) return false;
    return this.clickSlot(slot);
  }

  async shiftItem(namePart) {
    const slot = this._findItemSlot(namePart);
    if (slot == null) return false;
    return this.shiftClick(slot);
  }

  closeWindow() {
    const window = this._currentWindow();
    if (!window) {
      this._logAt('info', 'No window to close.');
      return false;
    }
    if (!this._canAct()) return false;

    const raw = this._rawBot();
    if (!raw || typeof raw.closeWindow !== 'function') return false;
    try {
      raw.closeWindow(window);
      this._window = null;
      this._logAt('info', 'Window closed.');
      return true;
    } catch (error) {
      this._logAt('err', `Close failed: ${error && error.message ? error.message : error}`);
      return false;
    }
  }

  // Convenience for the Task 7 command router: parse and run one `!` command.
  async handle(text) {
    const command = parseGuiCommand(text);
    if (!command) return false;
    if (command.action === 'show') return this.showWindow();
    if (command.action === 'close') return this.closeWindow();
    if (command.action === 'click') {
      return command.slot != null ? this.clickSlot(command.slot) : this.clickItem(command.name);
    }
    if (command.action === 'shift') {
      return command.slot != null ? this.shiftClick(command.slot) : this.shiftItem(command.name);
    }
    return false;
  }

  _findItemSlot(namePart) {
    const window = this._currentWindow();
    if (!window) {
      this._logAt('err', 'No window open!');
      return null;
    }
    if (!this._canAct()) return null;

    const needle = normalizeText(namePart);
    if (!needle) return null;
    const slots = Array.isArray(window.slots) ? window.slots : [];
    for (let i = 0; i < slots.length; i += 1) {
      if (itemText(slots[i]).includes(needle)) return i;
    }
    this._logAt('err', `Item containing "${namePart}" not found.`);
    return null;
  }

  _currentWindow() {
    const raw = this._rawBot();
    if (raw && raw.currentWindow !== undefined) return raw.currentWindow;
    return this._window;
  }

  _canAct() {
    const owner = ownerName(this._bot);
    if (owner && owner !== GUI_OWNER) {
      this._logAt('warn', `GUI is owned by ${owner}; refusing to click or close it.`);
      return false;
    }
    return true;
  }

  _rawBot() {
    const bot = this._bot;
    if (!bot) return null;
    if (bot.bot && typeof bot.bot === 'object' && bot.bot !== bot) return bot.bot;
    return bot;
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
  MAX_SLOT,
  parseGuiCommand,
  parseSlot,
  findConfirmSlot,
  findTpaConfirmSlot,
  looksLikeTpaTitle,
  GuiManager,
};
