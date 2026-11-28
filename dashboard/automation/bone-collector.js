'use strict';

/*
 * Bone collector.
 *
 * Ports the BananaMoney sequence: walk to the spawner, activate it, click the
 * collect slot and shift-click the bones out, click the sell slot, walk to the
 * chest, shift-click the bones into it, then run `/sell all` and wait for the
 * next cycle.
 *
 * The module is default-off (`boneCollector`) and never steals a GUI from
 * another automation module. Task 7 owns lifecycle and the canonical
 * `bot._guiOwner` routing; this module claims that field only around its own
 * spawner/chest windows and releases it after closing or on an open timeout.
 *
 * Movement stays explicit: no `setMovements({ canDig: true })` call and no
 * pathfinder setup here. Task 7 injects a `walkTo(coords)` hook and owns
 * AFK/mining suspension. A conservative manual walk exists only when the
 * caller opts in with `{ allowManualWalk: true }`; otherwise the step fails
 * loudly and no movement control is touched.
 */

const { Vec3 } = require('vec3');
const { normalizeAutomation } = require('./config');

const GUI_OWNER = 'boneCollector';
const OPEN_TIMEOUT_MS = 5000;
const WALK_TIMEOUT_MS = 20000;
const WALK_TOLERANCE = 3.5;
const DEFAULT_TICK_MS = 1000;
const COLLECT_SETTLE_MS = 800;
const SELL_SLOT = 53;
const MAX_FAIL_STREAK = 3;

function isBoneItem(item) {
  if (!item || typeof item !== 'object') return false;
  const name = typeof item.name === 'string' ? item.name.trim().toLowerCase() : '';
  return name.includes('bone');
}

// Pure state machine used by `tick()` and by the tests. The order is the real
// cycle order: stop on repeated failures, then spawner → loot → sell → chest →
// deposit → chat → wait.
function nextBoneStep(state) {
  const s = state && typeof state === 'object' ? state : {};
  const failStreak = Number(s.failStreak);
  if (Number.isFinite(failStreak) && failStreak >= MAX_FAIL_STREAK) return 'stop';
  if (s.chatSent === true) return 'wait';
  if (s.deposited === true) return 'chat-sell';
  if (s.atChest === true) return 'deposit';
  if (s.sold === true) return 'walk-chest';
  if (s.atSpawner !== true) return 'walk-spawner';
  if (s.guiOpen !== true) return 'activate';
  // The collect click may populate the container, so a freshly opened spawner
  // GUI must be looted even before a bone is visible.
  if (s.collectPending === true) return 'click-loot';
  if (s.bonesInSlot === true) return 'click-loot';
  return 'sell';
}

function coordsOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const numberValue = (v) => {
    if (typeof v === 'number') return v;
    if (typeof v === 'string' && v.trim() !== '') return Number(v);
    return NaN;
  };
  const x = numberValue(value.x);
  const y = numberValue(value.y);
  const z = numberValue(value.z);
  if (![x, y, z].every(Number.isFinite)) return null;
  return { x, y, z };
}

function coordsKey(kind) {
  switch (String(kind || '').toLowerCase()) {
    case 'spawner':
    case 'bonespawner':
    case 'bone-spawner':
      return 'boneSpawner';
    case 'chest':
    case 'bonechest':
    case 'bone-chest':
      return 'boneChest';
    default:
      return null;
  }
}

function distance(a, b) {
  if (!a || !b) return Infinity;
  const dx = Number(a.x) - Number(b.x);
  const dy = Number(a.y) - Number(b.y);
  const dz = Number(a.z) - Number(b.z);
  if (![dx, dy, dz].every(Number.isFinite)) return Infinity;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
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

function guiOwnerName(bot) {
  if (!bot || typeof bot !== 'object') return '';
  return typeof bot._guiOwner === 'string' ? bot._guiOwner : '';
}

function isGuiOwner(bot) {
  return guiOwnerName(bot) === GUI_OWNER;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class BoneCollector {
  constructor(opts = {}) {
    this._tickMs = Number.isFinite(Number(opts.tickMs)) && Number(opts.tickMs) > 0
      ? Number(opts.tickMs)
      : DEFAULT_TICK_MS;
    this._log = typeof opts.log === 'function' ? opts.log : null;
    this._walkToHook = typeof opts.walkTo === 'function' ? opts.walkTo : null;
    this._allowManualWalk = opts.allowManualWalk === true;
    this._walkTimeoutMs = Number.isFinite(Number(opts.walkTimeoutMs)) && Number(opts.walkTimeoutMs) > 0
      ? Number(opts.walkTimeoutMs)
      : WALK_TIMEOUT_MS;
    this._collectSettleMs = Number.isFinite(Number(opts.collectSettleMs)) && Number(opts.collectSettleMs) >= 0
      ? Number(opts.collectSettleMs)
      : COLLECT_SETTLE_MS;
    const sellSlot = Number(opts.sellSlot);
    this._sellSlot = Number.isInteger(sellSlot) && sellSlot >= 0 && sellSlot <= 53
      ? sellSlot
      : SELL_SLOT;

    this._running = false;
    this._timer = null;
    this._bot = null;
    this._cfg = null;
    this._profiles = null;
    this._window = null;
    this._openAt = 0;
    this._collectPending = false;
    this._looted = false;
    this._sold = false;
    this._deposited = false;
    this._chatSent = false;
    this._nextCycleAt = 0;
    this._failStreak = 0;
    this._busy = false;
  }

  // Default-off. The third argument is the ProfileManager instance Task 7
  // passes in; it is kept for callers that resolve profiles around this module.
  start(bot, cfg, profiles) {
    const config = normalizeAutomation(cfg);
    if (!config.boneCollector || !bot) return false;
    if (this._running) return true;

    this._bot = bot;
    this._cfg = config;
    this._profiles = profiles || null;
    this._running = true;
    this._resetCycle();

    if (!config.boneSpawner || !config.boneChest) {
      this._reportFailure('bone collector: waiting for spawner and chest coordinates');
    }

    this._timer = setInterval(() => {
      this.tick(Date.now()).catch(() => {});
    }, this._tickMs);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    return true;
  }

  stop() {
    const window = this._window;
    this._window = null;
    if (window) this._closeWindow(window);
    this._releaseGui();
    this._stopMovement();

    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._running = false;
    this._busy = false;
    this._bot = null;
    this._cfg = null;
    this._profiles = null;
    this._resetCycle();
  }

  // Task 7 forwards windowOpen only to the current owner; the ownership check
  // is the second guard so a stray event cannot drive another module's window.
  onWindowOpen(window) {
    if (!this._running || !this._bot || !window) return false;
    if (!this._isGuiOwner()) return false;
    this._window = window;
    this._openAt = 0;
    this._collectPending = !this._sold && !this._deposited;
    this._looted = false;
    return true;
  }

  setCoords(kind, coords) {
    const key = coordsKey(kind);
    const point = coordsOf(coords);
    if (!key || !point) return false;
    if (!this._cfg) this._cfg = normalizeAutomation({});
    this._cfg[key] = point;
    // Changing coordinates restarts the cycle; never leave our own GUI open
    // (or ownership claimed) while the target has moved.
    if (this._window) this._closeOwnWindow();
    else this._releaseGui();
    this._resetCycle();
    return true;
  }

  async tick(now) {
    if (!this._running || !this._bot || this._busy) return 'wait';
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const raw = this._rawBot();
    if (!raw) return 'wait';
    if (!this._cfg || !this._cfg.boneSpawner || !this._cfg.boneChest) return 'wait';

    if (this._chatSent) {
      if (at < this._nextCycleAt) return 'wait';
      this._resetCycle();
    }

    // A window the server already replaced or closed is not ours anymore.
    if (this._window && !this._isWindowCurrent(this._window)) {
      this._window = null;
      this._looted = false;
    }

    // Adopt a window that appeared while the event path had no reference, but
    // only while this module actually owns the GUI.
    if (!this._window && this._isGuiOwner() && raw.currentWindow) {
      this._window = raw.currentWindow;
      this._openAt = 0;
      this._collectPending = !this._sold && !this._deposited;
    }

    // A claimed spawner/chest interaction is still waiting for its window.
    if (!this._window && this._openAt) {
      if (at - this._openAt >= OPEN_TIMEOUT_MS) {
        this._openAt = 0;
        this._releaseGui();
        this._fail('bone collector: GUI did not open');
      }
      return 'wait';
    }

    if (!this._window && !this._openAt && this._isGuiOwner()) this._releaseGui();

    // A sold loot window that failed to close is retried before walking away.
    if ((this._sold || this._deposited) && this._window) {
      if (!this._closeOwnWindow()) return 'wait';
    }

    const step = nextBoneStep(this._state(raw));
    if (step === 'stop') {
      this._stopForFailures();
      return 'stop';
    }
    if (step === 'wait') return 'wait';

    this._busy = true;
    try {
      switch (step) {
        case 'walk-spawner':
          await this._walk(this._cfg.boneSpawner);
          return this._running ? 'walk-spawner' : 'wait';
        case 'activate':
          return await this._activateSpawner(at);
        case 'click-loot':
          return await this._loot();
        case 'sell':
          return await this._sell();
        case 'walk-chest':
          await this._walk(this._cfg.boneChest);
          return this._running ? 'walk-chest' : 'wait';
        case 'deposit':
          return await this._deposit(at);
        case 'chat-sell':
          return this._chatSell(at);
        default:
          return 'wait';
      }
    } finally {
      this._busy = false;
    }
  }

  _state(raw) {
    const pos = raw && raw.entity ? raw.entity.position : null;
    const window = this._window;
    const bonesInSlot = Boolean(window) && !this._looted
      ? this._containerBones(window).length > 0
      : false;
    const chestStage = this._sold || this._deposited;
    return {
      atSpawner: distance(pos, this._cfg.boneSpawner) <= WALK_TOLERANCE,
      // The chest only matters once the spawner stage has finished; otherwise a
      // bot standing near the chest at the start of a cycle would try to deposit.
      atChest: chestStage && distance(pos, this._cfg.boneChest) <= WALK_TOLERANCE,
      guiOpen: Boolean(window),
      collectPending: Boolean(window) && this._collectPending,
      bonesInSlot,
      sold: this._sold,
      deposited: this._deposited,
      chatSent: this._chatSent,
      failStreak: this._failStreak,
    };
  }

  async _activateSpawner(at) {
    const raw = this._rawBot();
    if (!raw) return 'wait';
    if (raw.currentWindow) return 'wait';
    if (!this._claimGui()) return 'wait';

    const block = this._findBlock(this._cfg.boneSpawner, 'spawner');
    if (!block) {
      this._releaseGui();
      this._fail('bone collector: spawner block not found');
      return 'wait';
    }

    await this._lookAtBlock(this._cfg.boneSpawner);
    try {
      const result = raw.activateBlock(block);
      if (result && typeof result.then === 'function') await result;
    } catch (_) {
      this._releaseGui();
      this._fail('bone collector: could not activate spawner');
      return 'wait';
    }

    this._openAt = at;
    if (raw.currentWindow && this._isGuiOwner()) {
      this._window = raw.currentWindow;
      this._openAt = 0;
      this._collectPending = true;
    }
    return 'activate';
  }

  async _loot() {
    const window = this._window;
    if (!window) return 'wait';
    if (!this._isGuiOwner()) return 'wait';

    // The collect slot populates the container, so click it first, let the
    // server apply the transaction, then rescan the live window. Snapshotting
    // bones before this click misses the freshly spawned ones.
    if (!(await this._click(this._cfg.boneSlot, 0, 0))) {
      this._fail('bone collector: collect click failed');
      return 'click-loot';
    }

    await sleep(this._collectSettleMs);

    if (!this._running) return 'wait';
    if (!this._window || !this._isWindowCurrent(this._window) || !this._isGuiOwner()) {
      this._collectPending = false;
      return 'wait';
    }

    const bones = this._containerBones(this._window);
    this._collectPending = false;

    let failures = 0;
    for (const entry of bones) {
      if (!(await this._click(entry.index, 0, 1))) failures += 1;
    }

    if (failures > 0) {
      this._fail(`bone collector: ${failures} loot click(s) failed`);
      return 'click-loot';
    }
    this._looted = true;
    return 'click-loot';
  }

  async _sell() {
    const window = this._window;
    if (!window) return 'wait';
    if (!this._isGuiOwner()) return 'wait';

    if (!(await this._click(this._sellSlot, 0, 0))) {
      this._fail('bone collector: sell click failed');
      return 'sell';
    }
    this._sold = true;
    if (!this._closeOwnWindow()) return 'sell';
    return 'sell';
  }

  async _deposit(at) {
    const raw = this._rawBot();
    if (!raw) return 'wait';

    if (!this._window) {
      if (raw.currentWindow) return 'wait';
      if (!this._claimGui()) return 'wait';

      const block = this._findBlock(this._cfg.boneChest, 'chest');
      if (!block) {
        this._releaseGui();
        this._fail('bone collector: chest block not found');
        return 'deposit';
      }

      await this._lookAtBlock(this._cfg.boneChest);
      try {
        const result = raw.activateBlock(block);
        if (result && typeof result.then === 'function') await result;
      } catch (_) {
        this._releaseGui();
        this._fail('bone collector: could not activate chest');
        return 'deposit';
      }

      this._openAt = at;
      if (raw.currentWindow && this._isGuiOwner()) {
        this._window = raw.currentWindow;
        this._openAt = 0;
        this._collectPending = false;
      }
      if (!this._window) return 'deposit';
    }

    if (!this._isGuiOwner()) return 'wait';

    let failures = 0;
    for (const entry of this._playerBones(this._window)) {
      if (!(await this._click(entry.index, 0, 1))) failures += 1;
    }
    if (failures > 0) {
      this._fail(`bone collector: ${failures} deposit click(s) failed`);
      return 'deposit';
    }

    this._deposited = true;
    if (!this._closeOwnWindow()) return 'deposit';
    return 'deposit';
  }

  _chatSell(at) {
    if (!this._send('/sell all')) {
      this._fail('bone collector: /sell all could not be sent');
      return 'chat-sell';
    }
    this._chatSent = true;
    this._nextCycleAt = at + (this._cfg.boneDelayMs || 30000);
    return 'chat-sell';
  }

  _resetCycle() {
    this._window = null;
    this._openAt = 0;
    this._collectPending = false;
    this._looted = false;
    this._sold = false;
    this._deposited = false;
    this._chatSent = false;
    this._nextCycleAt = 0;
    this._failStreak = 0;
  }

  _stopForFailures() {
    this._reportFailure(`bone collector: stopping after ${this._failStreak} failures`);
    this.stop();
  }

  _fail(message) {
    this._failStreak += 1;
    this._reportFailure(message);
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

  _containerEnd(window) {
    const slots = Array.isArray(window && window.slots) ? window.slots : [];
    const declared = Number(window && window.inventoryStart);
    if (Number.isInteger(declared) && declared >= 0 && declared <= slots.length) return declared;
    const guessed = guessContainerSlots(window && window.type);
    return guessed <= slots.length ? guessed : slots.length;
  }

  _containerBones(window) {
    const slots = Array.isArray(window && window.slots) ? window.slots : [];
    const end = this._containerEnd(window);
    const entries = [];
    for (let i = 0; i < end; i += 1) {
      if (isBoneItem(slots[i])) entries.push({ index: i, item: slots[i] });
    }
    return entries;
  }

  _playerBones(window) {
    const slots = Array.isArray(window && window.slots) ? window.slots : [];
    const start = this._containerEnd(window);
    const entries = [];
    for (let i = start; i < slots.length; i += 1) {
      if (isBoneItem(slots[i])) entries.push({ index: i, item: slots[i] });
    }
    return entries;
  }

  _findBlock(coords, kind) {
    const raw = this._rawBot();
    if (!raw || typeof raw.blockAt !== 'function' || !coords) return null;

    const at = (x, y, z) => {
      try { return raw.blockAt(new Vec3(x, y, z)); } catch (_) { return null; }
    };
    const usable = (block) => Boolean(block && block.name && block.name !== 'air');
    const wanted = (name) => {
      const n = String(name).toLowerCase();
      if (kind === 'spawner') return n.includes('spawner') || n.includes('skull') || n.includes('head');
      return n.includes('chest') || n.includes('barrel') || n.includes('shulker');
    };

    const exact = at(coords.x, coords.y, coords.z);
    if (usable(exact) && wanted(exact.name)) return exact;

    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dz = -2; dz <= 2; dz += 1) {
          const block = at(coords.x + dx, coords.y + dy, coords.z + dz);
          if (usable(block) && wanted(block.name)) return block;
        }
      }
    }
    return null;
  }

  async _lookAtBlock(coords) {
    const raw = this._rawBot();
    if (!raw || typeof raw.lookAt !== 'function' || !coords) return true;
    try {
      await raw.lookAt(new Vec3(coords.x + 0.5, coords.y + 0.5, coords.z + 0.5));
      return true;
    } catch (_) {
      return false;
    }
  }

  async _walk(coords) {
    if (!coords) return false;
    if (this._walkToHook) return this._walkViaHook(coords);

    // Movement ownership belongs to Task 7. The raw control-state walk is only
    // allowed when the caller explicitly opts in; otherwise fail loudly and
    // leave the controls alone.
    if (!this._allowManualWalk) {
      this._fail('bone collector: no walkTo hook; manual walking is opt-in (allowManualWalk)');
      return false;
    }

    const raw = this._rawBot();
    if (!raw || !raw.entity || !raw.entity.position || typeof raw.setControlState !== 'function') {
      this._fail('bone collector: walking is unavailable');
      return false;
    }

    const target = new Vec3(coords.x, coords.y, coords.z);
    const startedAt = Date.now();
    try {
      while (this._running && Date.now() - startedAt < this._walkTimeoutMs) {
        const pos = raw.entity.position;
        if (distance(pos, coords) <= WALK_TOLERANCE) {
          this._stopMovement(raw);
          return true;
        }

        try { await raw.lookAt(target); } catch (_) {}
        raw.setControlState('forward', true);

        // Jump over a block directly in front when we are still far away.
        if (distance(pos, coords) > 3 && raw.entity.onGround && typeof raw.blockAt === 'function') {
          const yaw = Number(raw.entity.yaw) || 0;
          const front = new Vec3(
            pos.x - Math.sin(yaw),
            pos.y,
            pos.z - Math.cos(yaw),
          );
          let block = null;
          try { block = raw.blockAt(front); } catch (_) {}
          if (block && block.name !== 'air' && block.boundingBox !== 'empty') {
            raw.setControlState('jump', true);
            await sleep(100);
            raw.setControlState('jump', false);
          }
        }
        await sleep(50);
      }
    } catch (_) {
      this._stopMovement(raw);
      this._fail('bone collector: walking failed');
      return false;
    }

    this._stopMovement(raw);
    if (!this._running) return false;
    this._fail('bone collector: walk timeout');
    return false;
  }

  async _walkViaHook(coords) {
    let timer = null;
    const attempt = Promise.resolve().then(() => this._walkToHook(coords));
    // Avoid an unhandled rejection if the timeout wins and the hook rejects
    // later.
    attempt.catch(() => {});
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('walkTo timeout')), this._walkTimeoutMs);
    });

    try {
      await Promise.race([attempt, timeout]);
      return true;
    } catch (_) {
      if (this._running) this._fail('bone collector: walkTo hook failed or timed out');
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  _stopMovement(rawOverride) {
    const raw = rawOverride || this._rawBot();
    if (!raw) return;
    try { if (raw.pathfinder && typeof raw.pathfinder.stop === 'function') raw.pathfinder.stop(); } catch (_) {}
    if (typeof raw.setControlState !== 'function') return;
    for (const control of ['forward', 'sprint', 'jump']) {
      try { raw.setControlState(control, false); } catch (_) {}
    }
  }

  _send(text) {
    try {
      if (this._bot && typeof this._bot.sendChat === 'function') {
        const result = this._bot.sendChat(text);
        return result !== false;
      }
    } catch (_) {}
    const raw = this._rawBot();
    try {
      if (raw && typeof raw.chat === 'function') {
        raw.chat(text);
        return true;
      }
    } catch (_) {}
    return false;
  }

  async _click(slot, button, mode) {
    const raw = this._rawBot();
    if (!raw || typeof raw.clickWindow !== 'function') return false;
    try {
      const result = raw.clickWindow(slot, button, mode);
      if (result && typeof result.then === 'function') await result;
      return true;
    } catch (_) {
      return false;
    }
  }

  _closeOwnWindow() {
    const window = this._window;
    if (!window) {
      this._releaseGui();
      return true;
    }
    if (!this._closeWindow(window)) return false;
    this._window = null;
    this._collectPending = false;
    this._looted = false;
    this._releaseGui();
    return true;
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
  OPEN_TIMEOUT_MS,
  WALK_TIMEOUT_MS,
  WALK_TOLERANCE,
  COLLECT_SETTLE_MS,
  SELL_SLOT,
  MAX_FAIL_STREAK,
  isBoneItem,
  nextBoneStep,
  isGuiOwner,
  BoneCollector,
};
