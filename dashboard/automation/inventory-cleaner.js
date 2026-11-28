'use strict';

/*
 * Inventory cleaner.
 *
 * Keeps bamboo and moves every other player-inventory item into the player
 * vault (`/pv 1`) with shift-clicks, then closes the window. The module is
 * default-off and never opens a GUI while another automation module owns it.
 *
 * Task 7 owns lifecycle and the canonical `bot._guiOwner` string. This module
 * claims that field only around its own open, releases it after closing or
 * after an open timeout, and never overwrites another owner. `GUI_OWNER` is
 * the value Task 7 routes `windowOpen` events for.
 */

const { normalizeAutomation } = require('./config');

const GUI_OWNER = 'inventoryCleaner';
const CLEAN_COOLDOWN_MS = 26000;
const OPEN_TIMEOUT_MS = 5000;
const SHIFT_SETTLE_MS = 300;
const DEFAULT_TICK_MS = 1000;

function itemName(item) {
  if (!item || typeof item !== 'object') return '';
  return typeof item.name === 'string' ? item.name.trim().toLowerCase() : '';
}

// True only for a real, non-empty item that is not bamboo. Empty slots and
// zero-count stacks are left alone, and every bamboo variant is kept.
function shouldVaultItem(item) {
  const name = itemName(item);
  if (!name) return false;
  if (Number(item.count) === 0) return false;
  return !name.includes('bamboo');
}

// Pure state machine: open the vault when closed, shift-click while it is open
// and still has vaultable items, then close. A completed attempt is followed by
// a cooldown so a failed `/pv 1` cannot be retried in a tight loop.
function nextCleanStep(state) {
  const s = state && typeof state === 'object' ? state : {};
  const windowOpen = s.windowOpen === true;
  const slots = Array.isArray(s.slots) ? s.slots : [];
  const attemptedAt = Number.isFinite(Number(s.attemptedAt)) ? Number(s.attemptedAt) : 0;
  const now = Number.isFinite(Number(s.now)) ? Number(s.now) : 0;

  if (windowOpen) {
    return slots.some(shouldVaultItem) ? 'shift' : 'close';
  }
  if (attemptedAt > 0 && now - attemptedAt < CLEAN_COOLDOWN_MS) return 'wait';
  return 'open';
}

// Canonical ownership is Task 7's `bot._guiOwner` string.
function guiOwnerName(bot) {
  if (!bot || typeof bot !== 'object') return '';
  return typeof bot._guiOwner === 'string' ? bot._guiOwner : '';
}

function isGuiOwner(bot) {
  return guiOwnerName(bot) === GUI_OWNER;
}

function guessContainerSlots(type) {
  switch (type) {
    case 'minecraft:generic_9x6': return 54;
    case 'minecraft:generic_9x5': return 45;
    case 'minecraft:generic_9x4': return 36;
    case 'minecraft:generic_9x3': return 27;
    case 'minecraft:generic_9x2': return 18;
    case 'minecraft:generic_9x1': return 9;
    default: return 54;
  }
}

class InventoryCleaner {
  constructor(opts = {}) {
    this._tickMs = Number.isFinite(Number(opts.tickMs)) && Number(opts.tickMs) > 0
      ? Number(opts.tickMs)
      : DEFAULT_TICK_MS;
    this._log = typeof opts.log === 'function' ? opts.log : null;
    this._running = false;
    this._timer = null;
    this._bot = null;
    this._cfg = null;
    this._window = null;
    this._attemptedAt = 0;
    this._openAt = 0;
    this._shifted = false;
    this._closeAt = 0;
    this._busy = false;
    this._lastClickFailures = 0;
  }

  // Default-off. Calling start twice keeps the single interval and returns true.
  start(bot, cfg) {
    const config = normalizeAutomation(cfg);
    if (!config.inventoryCleaner || !bot) return false;
    if (this._running) return true;

    this._bot = bot;
    this._cfg = config;
    this._running = true;
    this._window = null;
    this._attemptedAt = 0;
    this._openAt = 0;
    this._shifted = false;
    this._closeAt = 0;
    this._busy = false;
    this._lastClickFailures = 0;

    this.tick(Date.now()).catch(() => {});
    this._timer = setInterval(() => {
      this.tick(Date.now()).catch(() => {});
    }, this._tickMs);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    return true;
  }

  stop() {
    const window = this._window;
    this._window = null;
    this._shifted = false;
    this._closeAt = 0;
    this._openAt = 0;
    if (window) this._closeWindow(window);
    this._releaseGui();

    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._running = false;
    this._busy = false;
    this._bot = null;
    this._cfg = null;
    this._attemptedAt = 0;
    this._lastClickFailures = 0;
  }

  // Task 7 forwards windowOpen only to the current owner; the ownership check
  // here is the second guard so a stray event can never drive another module's
  // window.
  onWindowOpen(window) {
    if (!this._running || !this._bot || !window) return false;
    if (!this._isGuiOwner()) return false;
    this._window = window;
    this._openAt = 0;
    this._shifted = false;
    this._closeAt = 0;
    return true;
  }

  async tick(now) {
    if (!this._running || !this._bot || this._busy) return 'wait';
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const raw = this._rawBot();

    // A window that the server already replaced or closed is not ours anymore.
    if (this._window && !this._isWindowCurrent(this._window)) {
      this._window = null;
      this._shifted = false;
      this._closeAt = 0;
    }

    // Adopt a window that appeared while the event path had no reference, but
    // only while this module actually owns the GUI.
    if (!this._window && this._isGuiOwner() && raw && raw.currentWindow) {
      this._window = raw.currentWindow;
      this._openAt = 0;
    }

    // `/pv 1` never produced a window: give ownership back and back off so a
    // broken command cannot hold the GUI forever.
    if (!this._window && this._openAt && at - this._openAt >= OPEN_TIMEOUT_MS) {
      this._openAt = 0;
      this._attemptedAt = at;
      this._releaseGui();
      return 'wait';
    }

    if (!this._window && !this._openAt && this._isGuiOwner()) {
      this._releaseGui();
    }

    const window = this._window;

    // Shift-clicks are awaited as a batch; give the server a moment to apply
    // them before closing so the last item is not lost with the window.
    if (window && this._shifted) {
      if (at >= this._closeAt) return this._finishClose(window, at);
      return 'wait';
    }

    const entries = window ? this._playerSlotEntries(window) : [];
    const inventory = window ? null : this._inventoryItems();
    const slots = window ? entries.map((entry) => entry.item) : (inventory || []);
    const step = nextCleanStep({
      windowOpen: Boolean(window),
      slots,
      attemptedAt: this._attemptedAt,
      now: at,
    });

    if (step === 'open') {
      if (raw && raw.currentWindow) return 'wait';
      if (inventory && !inventory.some(shouldVaultItem)) {
        this._releaseGui();
        return 'wait';
      }
      if (!this._claimGui()) return 'wait';
      if (!this._send('/pv 1')) {
        this._attemptedAt = at;
        this._releaseGui();
        return 'wait';
      }
      this._attemptedAt = at;
      this._openAt = at;
      return 'open';
    }

    if (step === 'shift') {
      if (!this._isGuiOwner()) return 'wait';
      this._busy = true;
      let failures = 0;
      try {
        const results = await Promise.all(entries.map((entry) => this._click(entry.index)));
        failures = results.reduce((count, ok) => count + (ok ? 0 : 1), 0);
      } finally {
        this._busy = false;
      }
      this._lastClickFailures = failures;
      if (failures > 0) this._reportFailure(`inventory cleaner: ${failures} shift-click(s) failed`);

      if (!this._running || !this._window || !this._isGuiOwner()) return 'wait';
      if (!this._isWindowCurrent(this._window)) return 'wait';
      this._shifted = true;
      this._closeAt = Date.now() + SHIFT_SETTLE_MS;
      return 'shift';
    }

    if (step === 'close') return this._finishClose(window, at);
    return 'wait';
  }

  _finishClose(window, at) {
    if (!this._closeWindow(window)) {
      // Keep the window and ownership: a failed close must not make our own
      // open window look foreign on the next tick. Retry after the settle delay.
      this._closeAt = at + SHIFT_SETTLE_MS;
      return 'close';
    }
    this._window = null;
    this._shifted = false;
    this._closeAt = 0;
    this._openAt = 0;
    this._attemptedAt = at;
    this._releaseGui();
    return 'close';
  }

  _reportFailure(message) {
    if (this._log) {
      try { this._log('warn', message); } catch (_) {}
      return;
    }
    try { console.warn(message); } catch (_) {}
  }

  _isGuiOwner() {
    return isGuiOwner(this._bot);
  }

  _claimGui() {
    if (!this._bot) return false;
    const current = guiOwnerName(this._bot);
    if (current && current !== GUI_OWNER) return false;
    this._writeGuiOwner(GUI_OWNER);
    return this._isGuiOwner();
  }

  _writeGuiOwner(owner) {
    if (!this._bot || typeof this._bot !== 'object') return;
    try { this._bot._guiOwner = owner; } catch (_) {}
  }

  _releaseGui() {
    if (!this._isGuiOwner()) return;
    this._writeGuiOwner(null);
  }

  _rawBot() {
    const bot = this._bot;
    if (!bot) return null;
    if (bot.bot && typeof bot.bot === 'object' && bot.bot !== bot) return bot.bot;
    return bot;
  }

  _isWindowCurrent(window) {
    const raw = this._rawBot();
    return Boolean(raw && raw.currentWindow === window);
  }

  _inventoryItems() {
    const raw = this._rawBot();
    if (!raw) return null;
    try {
      if (raw.inventory && typeof raw.inventory.items === 'function') {
        const items = raw.inventory.items();
        if (Array.isArray(items)) return items;
      }
      if (Array.isArray(raw.inventory)) return raw.inventory;
    } catch (_) {}
    return null;
  }

  _inventoryStart(window, length) {
    const declared = Number(window && window.inventoryStart);
    if (Number.isInteger(declared) && declared >= 0 && declared <= length) return declared;
    const guessed = guessContainerSlots(window && window.type);
    return guessed < length ? guessed : 0;
  }

  _playerSlotEntries(window) {
    const slots = Array.isArray(window && window.slots) ? window.slots : [];
    const start = this._inventoryStart(window, slots.length);
    const entries = [];
    for (let i = start; i < slots.length; i += 1) {
      if (shouldVaultItem(slots[i])) entries.push({ index: i, item: slots[i] });
    }
    return entries;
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

  async _click(slot) {
    const raw = this._rawBot();
    if (!raw || typeof raw.clickWindow !== 'function') return false;
    try {
      const result = raw.clickWindow(slot, 0, 1); // button 0, mode 1 = shift-click
      if (result && typeof result.then === 'function') await result;
      return true;
    } catch (_) {
      return false;
    }
  }

  _closeWindow(window) {
    const raw = this._rawBot();
    if (!raw || !window || typeof raw.closeWindow !== 'function') return false;
    try {
      raw.closeWindow(window);
      return true;
    } catch (_) {
      return false;
    }
  }
}

module.exports = {
  GUI_OWNER,
  CLEAN_COOLDOWN_MS,
  OPEN_TIMEOUT_MS,
  SHIFT_SETTLE_MS,
  shouldVaultItem,
  nextCleanStep,
  isGuiOwner,
  InventoryCleaner,
};
