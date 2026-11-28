'use strict';

/*
 * Mine and sell.
 *
 * Ports BananaMoney's mining loop: find the nearest configured block, path to
 * it, equip the fastest tool, dig it, and when the inventory is full run
 * `/sell all`, read `/balance` from chat and move the money into the bank with
 * `/bank deposit`. The module is default-off (`mineAndSell`).
 *
 * Movement ownership is explicit and single-valued. `start()` suspends the AFK
 * walker (injected hook or `syncMovementOwner(bot, 'mining')`), `stop()` restores
 * it, and this module never drives raw control state as a fallback. Walking is
 * either the injected bounded `walkTo({x, y, z})` hook or mineflayer-pathfinder,
 * which is already loaded per bot by the dashboard; digging is loaded lazily
 * from `mineflayer/lib/plugins/digging` because `bot-options.js` disables it.
 */

const { normalizeAutomation } = require('./config');

const TICK_MS = 1000;
const PATH_TIMEOUT_MS = 30000;
const DIG_TIMEOUT_MS = 20000;
const SELL_SETTLE_MS = 3000;
const BALANCE_TIMEOUT_MS = 8000;
const DEPOSIT_SETTLE_MS = 2000;
const NO_TARGET_RETRY_MS = 5000;
const SELL_CYCLE_BACKOFF_MS = 10000;
const MAX_EMPTY_CYCLES = 3;
const MINE_REACH = 4.5;
const MAX_FAIL_STREAK = 3;

function blockName(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/^minecraft:/, '');
}

function finiteNumber(value) {
  if (typeof value === 'string' && value.trim() === '') return NaN;
  return Number(value);
}

// Returns the best inventory slot index for the target block, or null when no
// usable tool exists. Real prismarine blocks take the held item *type*, so an
// integer `item.type` is tried first; item objects are the helper/test contract
// and the fallback for callers whose digTime accepts items.
function chooseTool(inventory, block) {
  if (!Array.isArray(inventory) || !block || typeof block.digTime !== 'function') return null;

  let bestSlot = null;
  let bestTime = Infinity;

  for (let index = 0; index < inventory.length; index += 1) {
    const item = inventory[index];
    if (!item || typeof item !== 'object') continue;

    let time = NaN;

    // Real prismarine blocks take the held item type. Try that first when the
    // item carries one; the object form is the test/helper contract and the
    // fallback for callers that accept items directly.
    if (Number.isInteger(item.type) && item.type >= 0) {
      try { time = finiteNumber(block.digTime(item.type)); } catch (_) {}
    }
    if (!Number.isFinite(time)) {
      try { time = finiteNumber(block.digTime(item)); } catch (_) {
        continue;
      }
    }
    if (!Number.isFinite(time) || time >= bestTime) continue;

    bestTime = time;
    bestSlot = Number.isInteger(item.slot) && item.slot >= 0 ? item.slot : index;
  }

  return bestSlot;
}

// Only server/economy balance lines are accepted. Player chat such as
// "RO0MII: balance 100" is deliberately rejected, and a bare number is never
// treated as a balance.
function parseBalance(text) {
  if (typeof text !== 'string') return null;
  const line = text.replace(/^\s*(?:\[[^\]]{1,32}\]\s*)*/, '');

  const match = line.match(
    /^(?:your\s+)?(?:balance|bank\s+balance|money)\b\s*(?:is|:|=)?\s*\$?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i,
  ) || line.match(/^you\s+have\s+\$?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i);

  if (!match) return null;
  const amount = Number(match[1].replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount < 0) return null;
  return amount;
}

// Pure mining state machine. Times and chat settling stay in the class; this
// helper only decides the next action from durable state.
function nextMineStep(state) {
  const s = state && typeof state === 'object' ? state : {};
  if (s.deposited === true) return 'wait';
  if (s.balanceKnown === true) return 'deposit';
  if (s.sellSent === true) return 'wait';
  if (s.inventoryFull === true) return 'sell';
  if (s.hasTarget !== true) return 'find';
  if (s.atTarget !== true) return 'path';
  return 'dig';
}

// One movement owner per bot. Mining always wins while it is enabled; when it
// is not, movement belongs to the AFK walker.
function resolveMovementOwner(state) {
  const s = state && typeof state === 'object' ? state : {};
  return s.miningEnabled === true ? 'mining' : 'afk';
}

// Lazily load mineflayer's digging plugin. `bot-options.js` disables it for
// every fleet bot, so it is injected here after spawn instead.
function loadDiggingPlugin(bot) {
  const raw = bot && bot.bot && typeof bot.bot === 'object' && bot.bot !== bot ? bot.bot : bot;
  if (!raw || typeof raw !== 'object') return false;
  if (typeof raw.dig === 'function') return true;
  if (typeof raw.loadPlugin !== 'function') return false;

  let plugin;
  try {
    plugin = require('mineflayer/lib/plugins/digging');
  } catch (_) {
    return false;
  }

  try {
    raw.loadPlugin(plugin);
    return typeof raw.dig === 'function';
  } catch (_) {
    return false;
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

class MineAndSell {
  constructor(opts = {}) {
    this._tickMs = Number.isFinite(Number(opts.tickMs)) && Number(opts.tickMs) > 0
      ? Number(opts.tickMs)
      : TICK_MS;
    this._log = typeof opts.log === 'function' ? opts.log : null;
    this._pathTimeoutMs = Number.isFinite(Number(opts.pathTimeoutMs)) && Number(opts.pathTimeoutMs) > 0
      ? Number(opts.pathTimeoutMs)
      : PATH_TIMEOUT_MS;
    this._digTimeoutMs = Number.isFinite(Number(opts.digTimeoutMs)) && Number(opts.digTimeoutMs) > 0
      ? Number(opts.digTimeoutMs)
      : DIG_TIMEOUT_MS;

    this._running = false;
    this._timer = null;
    this._bot = null;
    this._cfg = null;
    this._hooks = null;
    this._movementOwner = 'afk';
    this._busy = false;
    this._target = null;
    this._nextFindAt = 0;
    this._nextSellAt = 0;
    this._sellSentAt = 0;
    this._balanceRequestedAt = 0;
    this._balanceKnown = false;
    this._balance = null;
    this._depositSentAt = 0;
    this._failStreak = 0;
    this._emptyCycles = 0;
    this.stats = {
      blocksMined: 0,
      sellCycles: 0,
      totalDeposited: 0,
      startTime: 0,
    };
  }

  get running() { return this._running; }
  get movementOwner() { return this._movementOwner; }
  get balance() { return this._balance; }

  // Default-off. Calling start while running keeps the single timer and returns
  // true without loading or suspending anything twice.
  start(bot, cfg, hooks) {
    const config = normalizeAutomation(cfg);
    if (!config.mineAndSell || !bot) return false;
    if (this._running) return true;

    // Movement is single-owner. Refuse to start when this module cannot
    // suspend the AFK walker; mining and the walker would otherwise both drive
    // pathfinder. A caller that has already stopped AFK may assert it here.
    const source = hooks && typeof hooks === 'object' ? hooks : {};
    const ownsMovement = typeof source.syncMovementOwner === 'function'
      || (typeof source.suspendAfk === 'function' && typeof source.restoreAfk === 'function');
    if (!ownsMovement && source.afkActive !== false) {
      this._report(
        'warn',
        'mine and sell: refusing to start without a movement ownership hook '
        + '(suspendAfk+restoreAfk, syncMovementOwner, or hooks.afkActive === false)',
      );
      return false;
    }

    this._bot = bot;
    this._cfg = config;
    this._hooks = source;
    this._running = true;
    this._movementOwner = resolveMovementOwner({ miningEnabled: true, afkActive: true });
    this._failStreak = 0;
    this._emptyCycles = 0;
    this._resetCycle();
    this.stats = {
      blocksMined: 0,
      sellCycles: 0,
      totalDeposited: 0,
      startTime: Date.now(),
    };

    this._applyMovementOwner(this._movementOwner);
    this._loadDigging();

    this._timer = setInterval(() => {
      this.tick(Date.now()).catch(() => {});
    }, this._tickMs);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    return true;
  }

  stop() {
    if (!this._running) return;
    this._running = false;
    this._busy = false;

    if (this._timer) clearInterval(this._timer);
    this._timer = null;

    this._stopMovement();
    this._applyMovementOwner('afk');
    this._movementOwner = 'afk';
    this._resetCycle();
    this._bot = null;
    this._cfg = null;
    this._hooks = null;
    this._failStreak = 0;
  }

  // Chat is routed here by Task 7. Only a balance line requested by our own
  // `/balance` is consumed; stale or unrelated chat is ignored.
  onMessage(text) {
    if (!this._running) return false;
    if (!this._balanceRequestedAt || this._balanceKnown) return false;
    const amount = parseBalance(text);
    if (amount === null) return false;
    this._balance = amount;
    this._balanceKnown = true;
    return true;
  }

  async tick(now) {
    if (!this._running || !this._bot || this._busy) return 'wait';
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const raw = this._rawBot();
    if (!raw) return 'wait';

    // Finish the deposit cooldown before looking for work again. If the
    // inventory is still full after a complete sell-deposit cycle, back off
    // and stop after a bounded number of empty cycles instead of spamming
    // `/sell all` and `/bank deposit` forever.
    if (this._depositSentAt && at - this._depositSentAt >= DEPOSIT_SETTLE_MS) {
      const stillFull = this._inventoryFull(raw);
      this._resetCycle();
      if (stillFull) {
        this._emptyCycles += 1;
        if (this._emptyCycles >= MAX_EMPTY_CYCLES) {
          this._report(
            'warn',
            `mine and sell: stopping after ${this._emptyCycles} sell cycles without emptying`,
          );
          this.stop();
          return 'wait';
        }
        this._nextSellAt = at + SELL_CYCLE_BACKOFF_MS;
      } else {
        this._emptyCycles = 0;
      }
      return 'wait';
    }

    const inventoryFull = this._inventoryFull(raw);
    if (!inventoryFull) this._emptyCycles = 0;
    if (inventoryFull && this._nextSellAt && at < this._nextSellAt) return 'wait';

    if (this._target && !this._targetStillThere(raw)) this._target = null;
    if (!inventoryFull && !this._target && this._nextFindAt && at < this._nextFindAt) return 'wait';

    const hasTarget = Boolean(this._target);
    const atTarget = hasTarget && this._atTarget(raw);
    const step = nextMineStep({
      inventoryFull,
      sellSent: this._sellSentAt > 0,
      balanceKnown: this._balanceKnown && this._depositSentAt === 0,
      deposited: this._depositSentAt > 0,
      hasTarget,
      atTarget,
    });

    if (step === 'wait') {
      // After `/sell all`, wait for the server to finish before asking for the
      // balance. A missing balance reply falls back to `/bank deposit all`.
      if (this._sellSentAt && !this._balanceKnown) {
        if (at - this._sellSentAt >= SELL_SETTLE_MS) {
          if (!this._balanceRequestedAt) {
            this._requestBalance(at);
          } else if (at - this._balanceRequestedAt >= BALANCE_TIMEOUT_MS) {
            this._balanceKnown = true;
            this._balance = null;
          }
        }
      }
      return 'wait';
    }

    this._busy = true;
    try {
      switch (step) {
        case 'find':
          this._findTarget(raw, at);
          return 'find';
        case 'path':
          return (await this._walkToTarget(raw)) ? 'path' : 'wait';
        case 'dig':
          return await this._dig(raw);
        case 'sell':
          return this._sell(at);
        case 'deposit':
          return this._deposit(at);
        default:
          return 'wait';
      }
    } finally {
      this._busy = false;
    }
  }

  _loadDigging() {
    const raw = this._rawBot();
    if (raw && typeof raw.dig === 'function') return true;

    const hook = this._hooks && this._hooks.loadDiggingPlugin;
    try {
      if (typeof hook === 'function') {
        if (hook(this._bot) === false) {
          this._report('warn', 'mine and sell: digging plugin could not be loaded');
        }
        return true;
      }
      if (!loadDiggingPlugin(this._bot)) {
        this._report('warn', 'mine and sell: digging plugin could not be loaded');
      }
      return true;
    } catch (err) {
      this._report('warn', `mine and sell: digging plugin load failed: ${err.message || err}`);
      return false;
    }
  }

  // Movement owner handoff. Task 7 can inject either the explicit suspend and
  // restore hooks or its canonical `syncMovementOwner(bot, owner)` helper.
  _applyMovementOwner(owner) {
    const hooks = this._hooks || {};
    try {
      if (owner === 'mining') {
        if (typeof hooks.suspendAfk === 'function') hooks.suspendAfk(this._bot);
        else if (typeof hooks.syncMovementOwner === 'function') hooks.syncMovementOwner(this._bot, 'mining');
        return;
      }
      if (typeof hooks.restoreAfk === 'function') hooks.restoreAfk(this._bot);
      else if (typeof hooks.syncMovementOwner === 'function') hooks.syncMovementOwner(this._bot, 'afk');
    } catch (err) {
      this._report('warn', `mine and sell: movement handoff failed: ${err.message || err}`);
    }
  }

  _findTarget(raw, at) {
    this._target = null;
    this._nextFindAt = 0;
    if (typeof raw.findBlock !== 'function') return null;

    const wanted = blockName(this._cfg.mineBlock);
    let block = null;
    try {
      block = raw.findBlock({
        matching: (candidate) => Boolean(candidate) && blockName(candidate.name) === wanted,
        maxDistance: this._cfg.mineRadius,
        count: 1,
      });
    } catch (_) {
      block = null;
    }

    if (!block) {
      this._nextFindAt = at + NO_TARGET_RETRY_MS;
      return null;
    }
    this._target = block;
    return block;
  }

  _targetStillThere(raw) {
    const target = this._target;
    if (!target || !target.position) return false;
    if (typeof raw.blockAt !== 'function') return true;
    try {
      const current = raw.blockAt(target.position);
      if (!current) return false;
      if (Number(current.type) === 0) return false;
      return blockName(current.name) === blockName(target.name);
    } catch (_) {
      return false;
    }
  }

  _atTarget(raw) {
    const position = raw && raw.entity ? raw.entity.position : null;
    return distance(position, this._target && this._target.position) <= MINE_REACH;
  }

  async _walkToTarget(raw) {
    if (!this._target) return false;
    const hook = this._hooks && this._hooks.walkTo;

    if (typeof hook === 'function') {
      const coords = this._target.position;
      try {
        const ok = await this._bounded(
          () => hook(coords),
          this._pathTimeoutMs,
          'walkTo timeout',
        );
        if (ok === false) throw new Error('walkTo reported failure');
        if (!this._running) return false;
        this._ok();
        return true;
      } catch (err) {
        if (this._running) this._fail(`mine and sell: ${err.message || 'walkTo failed'}`);
        return false;
      }
    }

    return this._pathfinderWalk(raw);
  }

  _pathfinderWalk(raw) {
    if (!raw || !raw.pathfinder || typeof raw.pathfinder.setGoal !== 'function') {
      this._fail('mine and sell: no walkTo hook and no pathfinder');
      return Promise.resolve(false);
    }

    let lib;
    try {
      lib = require('mineflayer-pathfinder');
    } catch (_) {
      this._fail('mine and sell: mineflayer-pathfinder is unavailable');
      return Promise.resolve(false);
    }

    const target = this._target;
    if (!target || !target.position) return Promise.resolve(false);
    const { x, y, z } = target.position;

    try {
      if (typeof lib.Movements === 'function') {
        const movements = new lib.Movements(raw);
        movements.canDig = true;
        movements.allowParkour = true;
        movements.allowSprinting = true;
        if (typeof raw.pathfinder.setMovements === 'function') raw.pathfinder.setMovements(movements);
      }
    } catch (_) {
      // Keep pathfinder's existing movements; the goal below still works.
    }

    return this._bounded(() => new Promise((resolve) => {
      const listeners = [];
      let finished = false;
      const finish = (ok) => {
        if (finished) return;
        finished = true;
        for (const [event, handler] of listeners) {
          try { raw.removeListener(event, handler); } catch (_) {}
        }
        resolve(ok);
      };
      const onGoal = () => finish(true);
      const onPath = (result) => {
        if (result && (result.status === 'noPath' || result.status === 'timeout')) finish(false);
      };
      const onStop = () => finish(false);

      listeners.push(['goal_reached', onGoal], ['path_update', onPath], ['path_stop', onStop]);
      for (const [event, handler] of listeners) {
        try { raw.on(event, handler); } catch (_) {}
      }

      try {
        raw.pathfinder.setGoal(new lib.goals.GoalNear(x, y, z, 1));
      } catch (_) {
        finish(false);
      }
    }), this._pathTimeoutMs, 'path timeout').then((ok) => {
      if (ok === true) {
        this._ok();
      } else {
        this._stopMovement();
        // A block pathfinder cannot reach is dropped so the next tick can pick
        // a different one. Consecutive unreachable targets are bounded by the
        // failure streak instead of looping forever with AFK suspended.
        this._target = null;
        if (this._running) this._fail('mine and sell: target unreachable');
      }
      return ok;
    }).catch(() => {
      this._stopMovement();
      this._target = null;
      if (this._running) this._fail('mine and sell: pathfinding timed out');
      return false;
    });
  }

  async _dig(raw) {
    const target = this._target;
    if (!target) return 'find';
    if (typeof raw.dig !== 'function') {
      this._fail('mine and sell: digging plugin is not loaded');
      return 'wait';
    }

    let current = target;
    if (typeof raw.blockAt === 'function') {
      try { current = raw.blockAt(target.position); } catch (_) { current = null; }
    }
    if (!current || Number(current.type) === 0 || blockName(current.name) !== blockName(target.name)) {
      this._target = null;
      return 'find';
    }

    await this._equipBestTool(raw, current);

    try {
      if (typeof raw.lookAt === 'function') {
        const p = current.position || target.position;
        await this._bounded(
          () => raw.lookAt({ x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 }),
          5000,
          'lookAt timeout',
        );
      }
    } catch (_) {
      // Looking is best effort; dig() looks again when it starts.
    }

    try {
      await this._bounded(() => raw.dig(current), this._digTimeoutMs, 'dig timeout');
    } catch (err) {
      if (this._running) this._fail(`mine and sell: dig failed: ${err.message || err}`);
      return 'dig';
    }

    if (!this._running) return 'wait';
    this._ok();
    this.stats.blocksMined += 1;
    this._target = null;
    return 'dig';
  }

  async _equipBestTool(raw, block) {
    if (typeof raw.equip !== 'function') return false;
    const items = this._inventoryItems(raw);
    const slot = chooseTool(items, block);
    if (slot === null) return false;

    const item = items.find((candidate, index) => {
      if (!candidate || typeof candidate !== 'object') return false;
      const candidateSlot = Number.isInteger(candidate.slot) && candidate.slot >= 0 ? candidate.slot : index;
      return candidateSlot === slot;
    });
    if (!item) return false;

    try {
      await raw.equip(item, 'hand');
      return true;
    } catch (_) {
      // Mining continues with whatever is already in hand.
      return false;
    }
  }

  _sell(at) {
    if (!this._send('/sell all')) {
      this._nextSellAt = at + SELL_SETTLE_MS;
      this._fail('mine and sell: /sell all could not be sent');
      return 'sell';
    }
    this._sellSentAt = at;
    this._nextSellAt = 0;
    this.stats.sellCycles += 1;
    this._ok();
    return 'sell';
  }

  _requestBalance(at) {
    this._balanceRequestedAt = at;
    if (!this._send('/balance')) {
      this._balanceKnown = true;
      this._balance = null;
    } else {
      this._ok();
    }
  }

  _deposit(at) {
    const amount = this._balance;
    const command = amount !== null && amount !== undefined && amount > 0
      ? `/bank deposit ${amount}`
      : '/bank deposit all';

    if (!this._send(command)) {
      this._fail('mine and sell: bank deposit could not be sent');
      return 'deposit';
    }

    this._depositSentAt = at;
    if (amount !== null && amount !== undefined && amount > 0) {
      this.stats.totalDeposited += amount;
    }
    this._ok();
    return 'deposit';
  }

  _resetCycle() {
    this._target = null;
    this._nextFindAt = 0;
    this._nextSellAt = 0;
    this._sellSentAt = 0;
    this._balanceRequestedAt = 0;
    this._balanceKnown = false;
    this._balance = null;
    this._depositSentAt = 0;
  }

  _inventoryItems(raw) {
    if (!raw) return [];
    try {
      if (raw.inventory && typeof raw.inventory.items === 'function') {
        const items = raw.inventory.items();
        if (Array.isArray(items)) return items;
      }
      if (Array.isArray(raw.inventory)) return raw.inventory;
    } catch (_) {}
    return [];
  }

  _inventoryFull(raw) {
    try {
      if (raw && raw.inventory && typeof raw.inventory.emptySlotCount === 'function') {
        return Number(raw.inventory.emptySlotCount()) === 0;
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

  _send(text) {
    try {
      if (this._bot && typeof this._bot.sendChat === 'function') {
        const result = this._bot.sendChat(text);
        if (result !== false) return true;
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

  _stopMovement() {
    const raw = this._rawBot();
    if (!raw || !raw.pathfinder) return;
    try { if (typeof raw.pathfinder.setGoal === 'function') raw.pathfinder.setGoal(null); } catch (_) {}
    try { if (typeof raw.pathfinder.stop === 'function') raw.pathfinder.stop(); } catch (_) {}
  }

  _ok() {
    this._failStreak = 0;
  }

  _fail(message) {
    this._failStreak += 1;
    this._report('warn', message);
    if (this._failStreak >= MAX_FAIL_STREAK) {
      this._report('warn', `mine and sell: stopping after ${this._failStreak} failures`);
      this.stop();
    }
  }

  _report(level, message) {
    if (this._log) {
      try { this._log(level, message); } catch (_) {}
      return;
    }
    if (level === 'warn') {
      try { console.warn(message); } catch (_) {}
    }
  }

  // Bound every await that talks to the network. A timeout rejects; callers
  // convert it into a failure step instead of hanging the tick loop.
  async _bounded(fn, ms, label) {
    let timer = null;
    const attempt = Promise.resolve().then(fn);
    attempt.catch(() => {});
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    });

    try {
      return await Promise.race([attempt, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

module.exports = {
  TICK_MS,
  PATH_TIMEOUT_MS,
  DIG_TIMEOUT_MS,
  SELL_SETTLE_MS,
  BALANCE_TIMEOUT_MS,
  DEPOSIT_SETTLE_MS,
  NO_TARGET_RETRY_MS,
  SELL_CYCLE_BACKOFF_MS,
  MAX_EMPTY_CYCLES,
  MINE_REACH,
  MAX_FAIL_STREAK,
  chooseTool,
  parseBalance,
  nextMineStep,
  resolveMovementOwner,
  loadDiggingPlugin,
  MineAndSell,
};
