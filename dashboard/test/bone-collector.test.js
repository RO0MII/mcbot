'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  nextBoneStep,
  BoneCollector,
  GUI_OWNER,
  OPEN_TIMEOUT_MS,
} = require('../automation/bone-collector');

test('nextBoneStep follows spawner, loot, sell, chest, deposit, chat', () => {
  assert.equal(nextBoneStep({ atSpawner: false }), 'walk-spawner');
  assert.equal(nextBoneStep({ atSpawner: true, guiOpen: false }), 'activate');
  assert.equal(nextBoneStep({ atSpawner: true, guiOpen: true, bonesInSlot: true }), 'click-loot');
  assert.equal(nextBoneStep({ atSpawner: true, guiOpen: true, bonesInSlot: false, sold: false }), 'sell');
  assert.equal(nextBoneStep({ atSpawner: true, guiOpen: true, bonesInSlot: false, collectPending: true }), 'click-loot');
  assert.equal(nextBoneStep({ atChest: false, sold: true }), 'walk-chest');
  assert.equal(nextBoneStep({ atChest: true, deposited: false }), 'deposit');
  assert.equal(nextBoneStep({ atChest: true, deposited: true }), 'chat-sell');
  assert.equal(nextBoneStep({ failStreak: 3 }), 'stop');
});

test('nextBoneStep waits after chat and stops at three failures', () => {
  assert.equal(nextBoneStep({ atChest: true, deposited: true, chatSent: true }), 'wait');
  assert.equal(nextBoneStep({ failStreak: 2 }), 'walk-spawner');
  assert.equal(nextBoneStep({ failStreak: 3, atSpawner: true }), 'stop');
  assert.equal(nextBoneStep(null), 'walk-spawner');
});

function fakeBot(overrides = {}) {
  const calls = { chat: [], clicks: [], closes: [], activates: [] };
  const bot = {
    calls,
    _guiOwner: undefined,
    currentWindow: null,
    entity: {
      position: { x: -10, y: 64, z: 0 },
      onGround: true,
      yaw: 0,
    },
    sendChat(text) { calls.chat.push(text); },
    chat(text) { calls.chat.push(text); },
    clickWindow(slot, button, mode) {
      calls.clicks.push({ slot, button, mode });
      return Promise.resolve();
    },
    closeWindow(window) {
      calls.closes.push(window);
      if (bot.currentWindow === window) bot.currentWindow = null;
    },
    blockAt(pos) {
      return { name: pos && pos.x === 10 ? 'chest' : 'spawner', position: pos };
    },
    activateBlock(block) {
      calls.activates.push(block);
      if (block.name === 'spawner') {
        bot.openWindow({
          type: 'minecraft:generic_9x3',
          inventoryStart: 27,
          slots: [
            { name: 'bone', count: 2 },
            { name: 'arrow', count: 8 },
            ...new Array(25).fill(null),
            ...new Array(36).fill(null),
          ],
        });
      } else {
        bot.openWindow({
          type: 'minecraft:generic_9x6',
          inventoryStart: 54,
          slots: [
            ...new Array(54).fill(null),
            { name: 'bone', count: 2 },
            ...new Array(35).fill(null),
          ],
        });
      }
      return Promise.resolve();
    },
    inventory: {
      items: () => [],
      emptySlotCount: () => 20,
    },
    lookAt() { return Promise.resolve(); },
    setControlState() {},
    openWindow(window) {
      bot.currentWindow = window;
      return window;
    },
  };
  return Object.assign(bot, overrides);
}

function walkerFor(bot) {
  return async (coords) => {
    bot.entity.position = { x: coords.x, y: coords.y, z: coords.z };
  };
}

function enabledConfig(overrides = {}) {
  return Object.assign({
    boneCollector: true,
    boneSpawner: { x: 0, y: 64, z: 0 },
    boneChest: { x: 10, y: 64, z: 0 },
    boneSlot: 13,
    boneDelayMs: 1000,
  }, overrides);
}

test('BoneCollector stays off unless boneCollector is enabled', () => {
  const bot = fakeBot();
  const collector = new BoneCollector({ log: () => {} });
  try {
    assert.equal(collector.start(bot, {}), false);
    assert.equal(collector._timer, null);
    assert.deepEqual(bot.calls.chat, []);
  } finally {
    collector.stop();
  }
});

test('start is idempotent and stop clears the interval', () => {
  const bot = fakeBot();
  const collector = new BoneCollector({ log: () => {} });
  try {
    assert.equal(collector.start(bot, enabledConfig()), true);
    const timer = collector._timer;
    assert.ok(timer, 'start creates an interval');
    assert.equal(collector.start(bot, enabledConfig()), true);
    assert.equal(collector._timer, timer, 'second start does not replace the interval');
  } finally {
    collector.stop();
  }
  assert.equal(collector._timer, null);
  assert.equal(collector._running, false);
});

test('BoneCollector waits until both coordinates are set', async () => {
  const bot = fakeBot();
  const collector = new BoneCollector({ walkTo: walkerFor(bot), collectSettleMs: 0, log: () => {} });
  try {
    assert.equal(collector.start(bot, { boneCollector: true }), true);
    assert.equal(await collector.tick(1000), 'wait');
    assert.equal(collector.setCoords('spawner', { x: 0, y: 64, z: 0 }), true);
    assert.equal(await collector.tick(2000), 'wait', 'chest is still missing');
    assert.equal(collector.setCoords('chest', { x: 10, y: 64, z: 0 }), true);
    assert.equal(await collector.tick(3000), 'walk-spawner');
  } finally {
    collector.stop();
  }
});

test('setCoords validates names and coordinates', () => {
  const collector = new BoneCollector({ log: () => {} });
  try {
    assert.equal(collector.setCoords('spawner', { x: 1, y: 2, z: 3 }), true);
    assert.equal(collector.setCoords('chest', { x: '4', y: '5', z: '6' }), true);
    assert.deepEqual(collector._cfg.boneChest, { x: 4, y: 5, z: 6 });
    assert.equal(collector.setCoords('bogus', { x: 1, y: 2, z: 3 }), false);
    assert.equal(collector.setCoords('spawner', { x: 'nope', y: 2, z: 3 }), false);
    assert.equal(collector.setCoords('spawner', null), false);
  } finally {
    collector.stop();
  }
});

test('BoneCollector runs spawner, loot, sell, chest, deposit and chat in order', async () => {
  const bot = fakeBot();
  const collector = new BoneCollector({ walkTo: walkerFor(bot), collectSettleMs: 0, log: () => {} });
  try {
    assert.equal(collector.start(bot, enabledConfig()), true);

    assert.equal(await collector.tick(1000), 'walk-spawner');
    assert.deepEqual(bot.entity.position, { x: 0, y: 64, z: 0 });

    assert.equal(await collector.tick(1010), 'activate');
    assert.equal(bot._guiOwner, GUI_OWNER);
    assert.equal(bot.calls.activates.length, 1);

    assert.equal(await collector.tick(1020), 'click-loot');
    assert.deepEqual(
      bot.calls.clicks.slice(0, 2),
      [{ slot: 13, button: 0, mode: 0 }, { slot: 0, button: 0, mode: 1 }],
    );

    assert.equal(await collector.tick(1030), 'sell');
    assert.deepEqual(bot.calls.clicks[2], { slot: 53, button: 0, mode: 0 });
    assert.equal(bot.calls.closes.length, 1);
    assert.equal(bot._guiOwner, null);

    assert.equal(await collector.tick(1040), 'walk-chest');
    assert.deepEqual(bot.entity.position, { x: 10, y: 64, z: 0 });

    assert.equal(await collector.tick(1050), 'deposit');
    assert.equal(bot.calls.activates.length, 2);
    assert.deepEqual(bot.calls.clicks[3], { slot: 54, button: 0, mode: 1 });
    assert.equal(bot._guiOwner, null);

    assert.equal(await collector.tick(1060), 'chat-sell');
    assert.deepEqual(bot.calls.chat, ['/sell all']);

    assert.equal(await collector.tick(1070), 'wait');
    assert.equal(await collector.tick(3000), 'walk-spawner', 'cycle restarts after the delay');
  } finally {
    collector.stop();
  }
});

test('BoneCollector never steals the GUI from another owner', async () => {
  const bot = fakeBot({ _guiOwner: 'tpKiller' });
  const collector = new BoneCollector({ walkTo: walkerFor(bot), collectSettleMs: 0, log: () => {} });
  try {
    assert.equal(collector.start(bot, enabledConfig()), true);
    assert.equal(await collector.tick(1000), 'walk-spawner');
    assert.equal(await collector.tick(1010), 'wait');
    assert.equal(bot.calls.activates.length, 0);
    assert.equal(bot._guiOwner, 'tpKiller');
  } finally {
    collector.stop();
  }
  assert.equal(bot._guiOwner, 'tpKiller', 'stop leaves another owner alone');
});

test('BoneCollector releases ownership when the spawner never opens', async () => {
  const bot = fakeBot({
    activateBlock() { return Promise.resolve(); },
  });
  const collector = new BoneCollector({ walkTo: walkerFor(bot), collectSettleMs: 0, log: () => {} });
  try {
    assert.equal(collector.start(bot, enabledConfig()), true);
    assert.equal(await collector.tick(1000), 'walk-spawner');
    assert.equal(await collector.tick(1010), 'activate');
    assert.equal(bot._guiOwner, GUI_OWNER);
    assert.equal(await collector.tick(1020), 'wait');
    assert.equal(bot._guiOwner, GUI_OWNER, 'ownership is kept inside the timeout');
    assert.equal(await collector.tick(1010 + OPEN_TIMEOUT_MS + 10), 'wait');
    assert.equal(bot._guiOwner, null, 'ownership is released after the timeout');
    assert.equal(collector._failStreak, 1);
  } finally {
    collector.stop();
  }
});

test('BoneCollector stops after three failed clicks', async () => {
  const bot = fakeBot({
    clickWindow() { return Promise.reject(new Error('click failed')); },
  });
  const collector = new BoneCollector({ walkTo: walkerFor(bot), collectSettleMs: 0, log: () => {} });
  try {
    assert.equal(collector.start(bot, enabledConfig()), true);
    assert.equal(await collector.tick(1000), 'walk-spawner');
    assert.equal(await collector.tick(1010), 'activate');
    assert.equal(await collector.tick(1020), 'click-loot');
    assert.equal(collector._failStreak, 1);
    assert.equal(await collector.tick(1030), 'click-loot');
    assert.equal(collector._failStreak, 2);
    assert.equal(await collector.tick(1040), 'click-loot');
    assert.equal(collector._failStreak, 3);
    assert.equal(await collector.tick(1050), 'stop');
    assert.equal(collector._running, false);
    assert.equal(collector._timer, null);
  } finally {
    collector.stop();
  }
});

test('BoneCollector accepts an owned window that appears without onWindowOpen', async () => {
  const bot = fakeBot();
  const collector = new BoneCollector({ walkTo: walkerFor(bot), collectSettleMs: 0, log: () => {} });
  try {
    assert.equal(collector.start(bot, enabledConfig()), true);
    assert.equal(await collector.tick(1000), 'walk-spawner');
    assert.equal(await collector.tick(1010), 'activate');
    // The window is already open on the client; tick adopts it next time.
    assert.equal(await collector.tick(1020), 'click-loot');
  } finally {
    collector.stop();
  }
});

test('BoneCollector clicks collect first, then shift-clicks bones that appear afterwards', async () => {
  const bot = fakeBot();
  const window = {
    type: 'minecraft:generic_9x3',
    inventoryStart: 27,
    slots: new Array(63).fill(null),
  };
  bot.activateBlock = (block) => {
    bot.calls.activates.push(block);
    if (block.name === 'spawner') bot.openWindow(window);
    return Promise.resolve();
  };
  bot.clickWindow = (slot, button, mode) => {
    bot.calls.clicks.push({ slot, button, mode });
    // The collect button is what populates the container here.
    if (slot === 13 && button === 0 && mode === 0) {
      window.slots[0] = { name: 'bone', count: 2 };
    }
    return Promise.resolve();
  };

  const collector = new BoneCollector({ walkTo: walkerFor(bot), collectSettleMs: 0, log: () => {} });
  try {
    assert.equal(collector.start(bot, enabledConfig()), true);
    assert.equal(await collector.tick(1000), 'walk-spawner');
    assert.equal(await collector.tick(1010), 'activate');
    assert.equal(window.slots[0], null, 'no bone is visible before the collect click');
    assert.equal(collector._collectPending, true, 'a fresh spawner GUI still needs the collect click');

    assert.equal(await collector.tick(1020), 'click-loot');
    assert.deepEqual(bot.calls.clicks, [
      { slot: 13, button: 0, mode: 0 },
      { slot: 0, button: 0, mode: 1 },
    ], 'collect slot is clicked before the newly appeared bone slot');
    assert.equal(collector._collectPending, false);
    assert.equal(collector._looted, true);
  } finally {
    collector.stop();
  }
});

test('BoneCollector refuses manual walking unless explicitly opted in', async () => {
  const bot = fakeBot();
  const controls = [];
  bot.setControlState = (control, state) => controls.push({ control, state });
  const logs = [];
  const collector = new BoneCollector({
    log: (level, message) => logs.push({ level, message }),
  });
  try {
    assert.equal(collector.start(bot, enabledConfig()), true);
    assert.equal(await collector.tick(1000), 'walk-spawner');
    assert.equal(collector._failStreak, 1);
    assert.equal(collector._busy, false);
    assert.deepEqual(controls, [], 'no movement control is touched without a walker');
    assert.ok(
      logs.some((entry) => /walkTo hook/.test(entry.message)),
      'the missing walker is logged loudly',
    );
  } finally {
    collector.stop();
  }
});

test('BoneCollector bounds a walkTo hook that never resolves', async () => {
  const bot = fakeBot();
  const collector = new BoneCollector({
    walkTo: () => new Promise(() => {}),
    walkTimeoutMs: 25,
    log: () => {},
  });
  try {
    assert.equal(collector.start(bot, enabledConfig()), true);
    const started = Date.now();
    assert.equal(await collector.tick(1000), 'walk-spawner');
    assert.ok(Date.now() - started >= 15, 'tick waits for the bounded timeout');
    assert.equal(collector._failStreak, 1);
    assert.equal(collector._busy, false, 'a stuck hook cannot freeze the module');
    assert.equal(collector._running, true);
  } finally {
    collector.stop();
  }
});
