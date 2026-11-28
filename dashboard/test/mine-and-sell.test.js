'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  chooseTool,
  parseBalance,
  nextMineStep,
  resolveMovementOwner,
  loadDiggingPlugin,
  MineAndSell,
  SELL_SETTLE_MS,
  SELL_CYCLE_BACKOFF_MS,
  MAX_EMPTY_CYCLES,
  BALANCE_TIMEOUT_MS,
  DEPOSIT_SETTLE_MS,
} = require('../automation/mine-and-sell');

test('chooseTool picks the fastest tool against the target block', () => {
  const block = { digTime: (item) => (item.name === 'diamond_pickaxe' ? 1 : 4) };
  const inv = [{ name: 'wooden_pickaxe' }, { name: 'diamond_pickaxe' }];
  assert.equal(chooseTool(inv, block), 1);
  assert.equal(chooseTool([], block), null);
});

test('chooseTool returns the real inventory slot and tolerates item types', () => {
  const block = { digTime: (item) => (item.name === 'diamond_pickaxe' ? 1 : 4) };
  const inv = [
    { name: 'wooden_pickaxe', slot: 36 },
    { name: 'diamond_pickaxe', slot: 40 },
  ];
  assert.equal(chooseTool(inv, block), 40);

  // Real prismarine blocks take the held item *type*, not the item object.
  const typeBlock = { digTime: (held) => (typeof held === 'number' ? (held === 257 ? 2 : 9) : NaN) };
  assert.equal(chooseTool([{ name: 'iron_pickaxe', type: 257 }], typeBlock), 0);

  assert.equal(chooseTool(null, block), null);
  assert.equal(chooseTool([{ name: 'hand' }], null), null);
  assert.equal(chooseTool([{ name: 'hand' }], { digTime: () => Infinity }), null);
});

test('chooseTool prefers the numeric item type even when object digTime is finite', () => {
  // Real prismarine blocks return a finite hand-speed fallback for an object,
  // so this used to make the first inventory item win.
  const block = {
    digTime: (held) => {
      if (typeof held !== 'number') return 0.5;
      return held === 257 ? 1 : 50;
    },
  };
  const inv = [
    { name: 'dirt', type: 1, slot: 36 },
    { name: 'diamond_pickaxe', type: 257, slot: 37 },
  ];
  assert.equal(chooseTool(inv, block), 37);
});

test('parseBalance reads balance chat only', () => {
  assert.equal(parseBalance('Balance: 12,500'), 12500);
  assert.equal(parseBalance('RO0MII: balance 100'), null);
});

test('parseBalance accepts the common economy formats', () => {
  assert.equal(parseBalance('Your balance is $1,234.50'), 1234.5);
  assert.equal(parseBalance('Money: 1,000'), 1000);
  assert.equal(parseBalance('You have $500'), 500);
  assert.equal(parseBalance('[Server] Balance: $0'), 0);
  assert.equal(parseBalance('balance: 7'), 7);
});

test('parseBalance rejects player chat, bare numbers and negatives', () => {
  assert.equal(parseBalance('RO0MII: balance 100'), null);
  assert.equal(parseBalance('SomePlayer: you have $500'), null);
  assert.equal(parseBalance('100'), null);
  assert.equal(parseBalance('My balance is 100'), null);
  assert.equal(parseBalance('Balance: -5'), null);
  assert.equal(parseBalance(''), null);
  assert.equal(parseBalance(null), null);
});

test('nextMineStep runs find, path, dig, sell, deposit, wait', () => {
  assert.equal(nextMineStep({ hasTarget: false }), 'find');
  assert.equal(nextMineStep({ hasTarget: true, atTarget: false }), 'path');
  assert.equal(nextMineStep({ hasTarget: true, atTarget: true }), 'dig');
  assert.equal(nextMineStep({ inventoryFull: true }), 'sell');
  assert.equal(nextMineStep({ inventoryFull: true, sellSent: true }), 'wait');
  assert.equal(nextMineStep({ balanceKnown: true }), 'deposit');
  assert.equal(nextMineStep({ deposited: true }), 'wait');
  assert.equal(nextMineStep(null), 'find');

  // A full inventory wins over a stale target.
  assert.equal(nextMineStep({ inventoryFull: true, hasTarget: true, atTarget: true }), 'sell');
  // The deposit step wins over everything except the post-deposit wait.
  assert.equal(nextMineStep({ balanceKnown: true, inventoryFull: true }), 'deposit');
});

test('resolveMovementOwner gives mining priority and restores AFK', () => {
  assert.equal(resolveMovementOwner({ miningEnabled: false, afkActive: true }), 'afk');
  assert.equal(resolveMovementOwner({ miningEnabled: true, afkActive: true }), 'mining');
  assert.equal(resolveMovementOwner({ miningEnabled: false, afkActive: false }), 'afk');
  assert.equal(resolveMovementOwner({ miningEnabled: true, afkActive: false }), 'mining');
  assert.equal(resolveMovementOwner(null), 'afk');
});

test('loadDiggingPlugin is safe without a usable bot', () => {
  assert.equal(loadDiggingPlugin(null), false);
  assert.equal(loadDiggingPlugin({}), false);
  assert.equal(loadDiggingPlugin({ dig() {} }), true);
});

function fakeBot(opts = {}) {
  const calls = {
    chat: [],
    digs: [],
    equips: [],
    goals: [],
    controls: [],
    looks: [],
  };
  const position = { x: 0, y: 64, z: 0 };
  const targetPosition = opts.targetPosition || { x: 1, y: 64, z: 0 };
  const target = {
    name: 'stone',
    type: 1,
    position: targetPosition,
    digTime: (item) => (item && item.name === 'diamond_pickaxe' ? 1 : 4),
  };
  const items = opts.items || [{ name: 'diamond_pickaxe', slot: 36, type: 257 }];

  const bot = {
    calls,
    entity: { position },
    inventory: {
      items: () => items,
      emptySlotCount: () => (opts.full ? 0 : 10),
    },
    findBlock: () => (opts.noTarget ? null : target),
    blockAt: (pos) => (opts.noTarget ? { name: 'air', type: 0, position: pos } : target),
    lookAt: async (point) => { calls.looks.push(point); },
    equip: async (item, dest) => { calls.equips.push({ item, dest }); },
    dig: async (block) => { calls.digs.push(block); },
    chat: (text) => { calls.chat.push(text); },
    setControlState: (...args) => { calls.controls.push(args); },
    pathfinder: {
      setGoal: (goal) => { calls.goals.push(goal); },
      stop: () => { calls.goals.push('stop'); },
    },
  };
  if (opts.digging === false) delete bot.dig;
  return bot;
}

function startModule(bot, opts = {}) {
  const hooks = {
    loadDiggingPlugin: opts.loadDiggingPlugin || (() => {}),
    suspendAfk: opts.suspendAfk || (() => {}),
    restoreAfk: opts.restoreAfk || (() => {}),
    walkTo: opts.walkTo,
  };
  const module = new MineAndSell({ tickMs: 1000000, log: opts.log });
  const started = module.start(bot, Object.assign({
    mineAndSell: true,
    mineBlock: 'stone',
    mineRadius: 8,
  }, opts.cfg), hooks);
  return { module, hooks, started };
}

test('a disabled module never starts, loads nothing or claims movement', () => {
  let loaded = 0;
  let suspended = 0;
  const bot = fakeBot();
  const module = new MineAndSell({ tickMs: 1000000 });
  const started = module.start(bot, { mineAndSell: false }, {
    loadDiggingPlugin() { loaded += 1; },
    suspendAfk() { suspended += 1; },
  });
  assert.equal(started, false);
  assert.equal(loaded, 0);
  assert.equal(suspended, 0);
  assert.equal(module.movementOwner, 'afk');
});

test('start refuses without movement ownership unless AFK is already off', () => {
  const logs = [];
  const bot = fakeBot();
  const module = new MineAndSell({ tickMs: 1000000, log: (level, message) => logs.push({ level, message }) });

  assert.equal(module.start(bot, { mineAndSell: true }, { loadDiggingPlugin() {} }), false);
  assert.equal(module.running, false);
  assert.equal(module.movementOwner, 'afk');
  assert.ok(logs.some((entry) => entry.level === 'warn' && /movement ownership/.test(entry.message)));

  // A suspend hook without a restore hook is not a complete ownership claim.
  const half = new MineAndSell({ tickMs: 1000000 });
  assert.equal(half.start(bot, { mineAndSell: true }, {
    loadDiggingPlugin() {},
    suspendAfk() {},
  }), false);

  const explicit = new MineAndSell({ tickMs: 1000000 });
  assert.equal(explicit.start(bot, { mineAndSell: true }, {
    loadDiggingPlugin() {},
    afkActive: false,
  }), true);
  assert.equal(explicit.movementOwner, 'mining');
  explicit.stop();
});

test('start loads digging once and suspends AFK; stop restores AFK', () => {
  const bot = fakeBot({ digging: false });
  let loaded = 0;
  let suspended = 0;
  let restored = 0;
  const { module } = startModule(bot, {
    loadDiggingPlugin(target) {
      loaded += 1;
      target.dig = async () => {};
    },
    suspendAfk() { suspended += 1; },
    restoreAfk() { restored += 1; },
  });

  assert.equal(loaded, 1);
  assert.equal(suspended, 1);
  assert.equal(module.movementOwner, 'mining');

  // Starting an already-running module must not load or suspend twice.
  assert.equal(module.start(bot, { mineAndSell: true }, {}), true);
  assert.equal(loaded, 1);
  assert.equal(suspended, 1);

  module.stop();
  assert.equal(restored, 1);
  assert.equal(module.movementOwner, 'afk');
  module.stop();
  assert.equal(restored, 1);
});

test('start can use syncMovementOwner instead of separate AFK hooks', () => {
  const bot = fakeBot();
  const owners = [];
  const module = new MineAndSell({ tickMs: 1000000 });
  assert.equal(module.start(bot, { mineAndSell: true }, {
    loadDiggingPlugin() {},
    syncMovementOwner(_bot, owner) { owners.push(owner); },
  }), true);
  assert.deepEqual(owners, ['mining']);
  module.stop();
  assert.deepEqual(owners, ['mining', 'afk']);
});

test('mining owns movement and never falls back to raw control state', async () => {
  const bot = fakeBot();
  const { module, hooks } = startModule(bot, {
    walkTo: async () => true,
  });
  assert.equal(await module.tick(1000), 'find');
  assert.equal(await module.tick(1001), 'dig');
  assert.equal(bot.calls.controls.length, 0);
  assert.equal(bot.calls.digs.length, 1);
  assert.deepEqual(bot.calls.equips[0], {
    item: { name: 'diamond_pickaxe', slot: 36, type: 257 },
    dest: 'hand',
  });
  assert.equal(module.stats.blocksMined, 1);
  module.stop();
  assert.equal(bot.calls.controls.length, 0);
});

test('tick paths to a distant block through the injected walkTo hook', async () => {
  const bot = fakeBot({ targetPosition: { x: 10, y: 64, z: 0 } });
  let walked = 0;
  const { module } = startModule(bot, {
    walkTo: async (target) => {
      walked += 1;
      bot.entity.position.x = target.x;
      return true;
    },
  });

  assert.equal(await module.tick(1000), 'find');
  assert.equal(await module.tick(1001), 'path');
  assert.equal(walked, 1);
  assert.equal(await module.tick(1002), 'dig');
  assert.equal(bot.calls.digs.length, 1);
  module.stop();
});

test('path falls back to mineflayer-pathfinder without a walkTo hook', async () => {
  const bot = fakeBot({ targetPosition: { x: 10, y: 64, z: 0 } });
  const handlers = new Map();
  bot.on = (event, handler) => { handlers.set(event, handler); };
  bot.removeListener = (event) => { handlers.delete(event); };
  bot.pathfinder.setGoal = (goal) => {
    bot.calls.goals.push(goal);
    if (goal) setImmediate(() => {
      const handler = handlers.get('goal_reached');
      if (handler) handler();
    });
  };

  const { module } = startModule(bot);
  assert.equal(await module.tick(1000), 'find');
  assert.equal(await module.tick(1001), 'path');
  assert.equal(bot.calls.goals.length, 1);
  assert.equal(bot.calls.goals[0].x, 10);
  assert.equal(bot.calls.controls.length, 0);
  module.stop();
});

test('a full inventory sells, reads balance and deposits', async () => {
  const bot = fakeBot({ full: true });
  const { module } = startModule(bot);
  const t0 = 1000;

  assert.equal(await module.tick(t0), 'sell');
  assert.deepEqual(bot.calls.chat, ['/sell all']);
  assert.equal(module.stats.sellCycles, 1);

  // Wait for the sale to settle before asking for the balance.
  assert.equal(await module.tick(t0 + 1), 'wait');
  assert.deepEqual(bot.calls.chat, ['/sell all']);

  assert.equal(await module.tick(t0 + SELL_SETTLE_MS), 'wait');
  assert.deepEqual(bot.calls.chat, ['/sell all', '/balance']);

  assert.equal(module.onMessage('Balance: 12,500'), true);
  assert.equal(await module.tick(t0 + SELL_SETTLE_MS + 1), 'deposit');
  assert.deepEqual(bot.calls.chat, ['/sell all', '/balance', '/bank deposit 12500']);
  assert.equal(module.stats.totalDeposited, 12500);

  // After the deposit settles the cycle resets but the inventory is still
  // full, so the module backs off before trying the sell cycle again.
  const afterDeposit = t0 + SELL_SETTLE_MS + 1 + DEPOSIT_SETTLE_MS;
  assert.equal(await module.tick(afterDeposit), 'wait');
  assert.equal(await module.tick(afterDeposit + 1), 'wait');
  assert.equal(await module.tick(afterDeposit + SELL_CYCLE_BACKOFF_MS), 'sell');
  module.stop();
});

test('a sell cycle that never empties backs off and then stops', async () => {
  const logs = [];
  const bot = fakeBot({ full: true });
  const { module } = startModule(bot, {
    log: (level, message) => logs.push({ level, message }),
  });

  const runCycle = async (start) => {
    assert.equal(await module.tick(start), 'sell');
    assert.equal(await module.tick(start + SELL_SETTLE_MS), 'wait');
    assert.equal(module.onMessage('Balance: 100'), true);
    assert.equal(await module.tick(start + SELL_SETTLE_MS + 1), 'deposit');
    return start + SELL_SETTLE_MS + 1;
  };

  let depositAt = await runCycle(1000);
  let settledAt = depositAt + DEPOSIT_SETTLE_MS;
  assert.equal(await module.tick(settledAt), 'wait');
  assert.equal(module.running, true);

  depositAt = await runCycle(settledAt + SELL_CYCLE_BACKOFF_MS);
  settledAt = depositAt + DEPOSIT_SETTLE_MS;
  assert.equal(await module.tick(settledAt), 'wait');
  assert.equal(module.running, true);

  depositAt = await runCycle(settledAt + SELL_CYCLE_BACKOFF_MS);
  settledAt = depositAt + DEPOSIT_SETTLE_MS;
  assert.equal(await module.tick(settledAt), 'wait');

  assert.equal(module.running, false);
  assert.ok(logs.some((entry) => /without emptying/.test(entry.message)));
});

test('an unreadable balance falls back to /bank deposit all', async () => {
  const bot = fakeBot({ full: true });
  const { module } = startModule(bot);
  const t0 = 1000;

  assert.equal(await module.tick(t0), 'sell');
  assert.equal(await module.tick(t0 + SELL_SETTLE_MS), 'wait'); // /balance sent
  assert.equal(module.onMessage('RO0MII: balance 100'), false);

  const timedOut = t0 + SELL_SETTLE_MS + BALANCE_TIMEOUT_MS;
  assert.equal(await module.tick(timedOut), 'wait');
  assert.equal(await module.tick(timedOut + 1), 'deposit');
  assert.deepEqual(bot.calls.chat, ['/sell all', '/balance', '/bank deposit all']);
  module.stop();
});

test('onMessage ignores balance chat outside a balance request', () => {
  const bot = fakeBot();
  const { module } = startModule(bot);
  assert.equal(module.onMessage('Balance: 50'), false);
  assert.equal(module.balance, null);
  module.stop();
  assert.equal(module.onMessage('Balance: 50'), false);
});

test('a missing target waits before searching again', async () => {
  const bot = fakeBot({ noTarget: true });
  const { module } = startModule(bot);
  assert.equal(await module.tick(1000), 'find');
  assert.equal(await module.tick(1500), 'wait');
  assert.equal(await module.tick(7000), 'find');
  module.stop();
});

test('the module stops mining and restores AFK after repeated failures', async () => {
  const logs = [];
  const bot = fakeBot();
  let restored = 0;
  const { module } = startModule(bot, {
    restoreAfk() { restored += 1; },
    log(level, message) { logs.push({ level, message }); },
  });
  bot.dig = async () => { throw new Error('boom'); };
  bot.blockAt = () => ({ name: 'stone', type: 1, position: { x: 1, y: 64, z: 0 }, digTime: () => 1 });

  await module.tick(1000); // find
  for (let i = 0; i < 6; i += 1) {
    await module.tick(1001 + i);
  }

  assert.equal(restored, 1);
  assert.equal(module.running, false);
  assert.ok(logs.some((entry) => entry.level === 'warn'));
  assert.equal(await module.tick(2000), 'wait');
});

test('failures are consecutive and a successful dig resets the streak', async () => {
  const bot = fakeBot();
  let digs = 0;
  bot.dig = async () => {
    digs += 1;
    if (digs !== 3) throw new Error('boom');
  };

  const { module } = startModule(bot);
  await module.tick(1000); // find
  assert.equal(await module.tick(1001), 'dig'); // failure 1
  assert.equal(await module.tick(1002), 'dig'); // failure 2
  assert.equal(await module.tick(1003), 'dig'); // success resets the streak
  assert.equal(module.running, true);
  assert.equal(module.stats.blocksMined, 1);

  await module.tick(1004); // find again
  assert.equal(await module.tick(1005), 'dig'); // failure 1
  assert.equal(await module.tick(1006), 'dig'); // failure 2
  assert.equal(module.running, true);

  assert.equal(await module.tick(1007), 'dig'); // failure 3 stops
  assert.equal(module.running, false);
  module.stop();
});

test('unreachable targets are counted and stop mining after the failure budget', async () => {
  const logs = [];
  const bot = fakeBot({ targetPosition: { x: 10, y: 64, z: 0 } });
  const handlers = new Map();
  bot.on = (event, handler) => { handlers.set(event, handler); };
  bot.removeListener = (event) => { handlers.delete(event); };
  bot.pathfinder.setGoal = (goal) => {
    bot.calls.goals.push(goal);
    if (!goal) return;
    setImmediate(() => {
      const handler = handlers.get('path_update');
      if (handler) handler({ status: 'noPath' });
    });
  };

  const { module } = startModule(bot, {
    log: (level, message) => logs.push({ level, message }),
  });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(await module.tick(1000 + attempt * 2), 'find');
    assert.equal(await module.tick(1001 + attempt * 2), 'wait');
  }

  assert.equal(module.running, false);
  assert.ok(logs.some((entry) => /unreachable/.test(entry.message)));
});

test('tick does nothing while stopped', async () => {
  const bot = fakeBot();
  const module = new MineAndSell({ tickMs: 1000000 });
  assert.equal(await module.tick(1000), 'wait');
  assert.deepEqual(bot.calls.chat, []);
  assert.deepEqual(bot.calls.digs, []);
});
