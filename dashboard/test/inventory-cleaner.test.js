'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldVaultItem,
  nextCleanStep,
  InventoryCleaner,
  GUI_OWNER,
} = require('../automation/inventory-cleaner');

test('shouldVaultItem keeps bamboo and vaults everything else', () => {
  assert.equal(shouldVaultItem({ name: 'bamboo' }), false);
  assert.equal(shouldVaultItem({ name: 'dirt' }), true);
  assert.equal(shouldVaultItem(null), false);
});

test('nextCleanStep opens, shifts, then closes', () => {
  assert.equal(nextCleanStep({ windowOpen: false, slots: [], attemptedAt: 0, now: 1000 }), 'open');
  assert.equal(nextCleanStep({ windowOpen: true, slots: [{ name: 'dirt' }], attemptedAt: 0, now: 2000 }), 'shift');
  assert.equal(nextCleanStep({ windowOpen: true, slots: [], attemptedAt: 2000, now: 3000 }), 'close');
  assert.equal(nextCleanStep({ windowOpen: false, slots: [], attemptedAt: 3000, now: 4000 }), 'wait');
});

test('shouldVaultItem treats empty and bamboo-variant items as not vaultable', () => {
  assert.equal(shouldVaultItem(undefined), false);
  assert.equal(shouldVaultItem({}), false);
  assert.equal(shouldVaultItem({ name: '' }), false);
  assert.equal(shouldVaultItem({ name: 'Bamboo_Block' }), false);
  assert.equal(shouldVaultItem({ name: 'stone', count: 0 }), false);
  assert.equal(shouldVaultItem({ name: 'stone', count: 1 }), true);
});

test('nextCleanStep waits for the cooldown, then opens again', () => {
  assert.equal(nextCleanStep({ windowOpen: false, slots: [], attemptedAt: 3000, now: 3000 + 25999 }), 'wait');
  assert.equal(nextCleanStep({ windowOpen: false, slots: [], attemptedAt: 3000, now: 3000 + 26000 }), 'open');
  assert.equal(nextCleanStep(null), 'open');
});

function fakeBot(overrides = {}) {
  const calls = { chat: [], clicks: [], closes: [] };
  const bot = {
    calls,
    _guiOwner: undefined,
    currentWindow: null,
    chat(text) { calls.chat.push(text); },
    clickWindow(slot, button, mode) {
      calls.clicks.push({ slot, button, mode });
      return Promise.resolve();
    },
    closeWindow(window) {
      calls.closes.push(window);
      if (bot.currentWindow === window) bot.currentWindow = null;
    },
    inventory: { items: () => [{ name: 'dirt', count: 3 }] },
    openWindow(window) {
      bot.currentWindow = window;
      return window;
    },
  };
  return Object.assign(bot, overrides);
}

test('InventoryCleaner stays off unless inventoryCleaner is enabled', () => {
  const bot = fakeBot();
  const cleaner = new InventoryCleaner();
  try {
    assert.equal(cleaner.start(bot, {}), false);
    assert.equal(cleaner._timer, null);
    assert.deepEqual(bot.calls.chat, []);
  } finally {
    cleaner.stop();
  }
});

test('start is idempotent and stop clears the interval', () => {
  const bot = fakeBot();
  const cleaner = new InventoryCleaner({ log: () => {} });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    const timer = cleaner._timer;
    assert.ok(timer, 'start creates an interval');
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    assert.equal(cleaner._timer, timer, 'second start does not replace the interval');
    assert.deepEqual(bot.calls.chat, ['/pv 1']);
  } finally {
    cleaner.stop();
  }
  assert.equal(cleaner._timer, null);
  assert.equal(cleaner._running, false);
});

test('InventoryCleaner never steals the GUI from another owner', async () => {
  const bot = fakeBot({ _guiOwner: 'tpKiller' });
  const cleaner = new InventoryCleaner({ log: () => {} });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    assert.deepEqual(bot.calls.chat, []);
    const window = { slots: [{ name: 'dirt' }] };
    bot.openWindow(window);
    assert.equal(cleaner.onWindowOpen(window), false);
    assert.equal(await cleaner.tick(Date.now() + 10), 'wait');
    assert.deepEqual(bot.calls.clicks, []);
    assert.equal(bot._guiOwner, 'tpKiller');
  } finally {
    cleaner.stop();
  }
  assert.equal(bot._guiOwner, 'tpKiller', 'stop leaves another owner alone');
});

test('InventoryCleaner does not open a vault when the inventory is only bamboo', () => {
  const bot = fakeBot({ inventory: { items: () => [{ name: 'bamboo', count: 64 }] } });
  const cleaner = new InventoryCleaner({ log: () => {} });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    assert.deepEqual(bot.calls.chat, []);
    assert.equal(bot._guiOwner, undefined);
  } finally {
    cleaner.stop();
  }
});

test('InventoryCleaner releases ownership when /pv 1 never opens', async () => {
  const bot = fakeBot();
  const cleaner = new InventoryCleaner({ log: () => {} });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    assert.equal(bot._guiOwner, GUI_OWNER);
    const t = Date.now();
    assert.equal(await cleaner.tick(t + 1000), 'wait');
    assert.equal(bot._guiOwner, GUI_OWNER, 'ownership is kept inside the timeout');
    assert.equal(await cleaner.tick(t + 6000), 'wait');
    assert.equal(bot._guiOwner, null, 'ownership is released after the timeout');
    assert.deepEqual(bot.calls.chat, ['/pv 1']);
  } finally {
    cleaner.stop();
  }
});

test('InventoryCleaner leaves items already in the vault container alone', async () => {
  const bot = fakeBot();
  const cleaner = new InventoryCleaner({ log: () => {} });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    const slots = [
      { name: 'dirt', count: 1 },
      ...new Array(53).fill(null),
      { name: 'stone', count: 2 },
    ];
    const window = { type: 'minecraft:generic_9x6', inventoryStart: 54, slots };
    bot.openWindow(window);
    assert.equal(cleaner.onWindowOpen(window), true);
    assert.equal(await cleaner.tick(Date.now() + 10), 'shift');
    assert.deepEqual(bot.calls.clicks, [{ slot: 54, button: 0, mode: 1 }]);
  } finally {
    cleaner.stop();
  }
});

test('InventoryCleaner adopts an owned window that appears without onWindowOpen', async () => {
  const bot = fakeBot();
  const cleaner = new InventoryCleaner({ log: () => {} });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    const window = {
      type: 'minecraft:generic_9x6',
      inventoryStart: 0,
      slots: [{ name: 'dirt', count: 1 }],
    };
    bot.openWindow(window);
    assert.equal(await cleaner.tick(Date.now() + 10), 'shift');
    assert.deepEqual(bot.calls.clicks, [{ slot: 0, button: 0, mode: 1 }]);
  } finally {
    cleaner.stop();
  }
});

test('InventoryCleaner releases a window the server already closed', async () => {
  const bot = fakeBot();
  const cleaner = new InventoryCleaner({ log: () => {} });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    const window = {
      type: 'minecraft:generic_9x6',
      inventoryStart: 0,
      slots: [{ name: 'dirt', count: 1 }],
    };
    bot.openWindow(window);
    assert.equal(cleaner.onWindowOpen(window), true);
    bot.currentWindow = null;
    assert.equal(await cleaner.tick(Date.now() + 10), 'wait');
    assert.equal(cleaner._window, null);
    assert.equal(bot._guiOwner, null);
    assert.deepEqual(bot.calls.chat, ['/pv 1']);
  } finally {
    cleaner.stop();
  }
});

test('InventoryCleaner counts and reports failed shift-clicks', async () => {
  const logs = [];
  const bot = fakeBot({ clickWindow: () => Promise.reject(new Error('click failed')) });
  const cleaner = new InventoryCleaner({
    log: (level, message) => logs.push({ level, message }),
  });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    const window = {
      type: 'minecraft:generic_9x6',
      inventoryStart: 0,
      slots: [{ name: 'dirt', count: 1 }],
    };
    bot.openWindow(window);
    assert.equal(cleaner.onWindowOpen(window), true);
    assert.equal(await cleaner.tick(Date.now() + 10), 'shift');
    assert.equal(cleaner._lastClickFailures, 1);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, 'warn');
  } finally {
    cleaner.stop();
  }
});

test('InventoryCleaner retries a failed close without losing ownership', async () => {
  let attempts = 0;
  const bot = fakeBot();
  bot.closeWindow = (window) => {
    attempts += 1;
    if (attempts === 1) throw new Error('close failed');
    bot.calls.closes.push(window);
    if (bot.currentWindow === window) bot.currentWindow = null;
  };
  const cleaner = new InventoryCleaner({ log: () => {} });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    const window = {
      type: 'minecraft:generic_9x6',
      inventoryStart: 0,
      slots: [{ name: 'dirt', count: 1 }],
    };
    bot.openWindow(window);
    assert.equal(cleaner.onWindowOpen(window), true);
    const t = Date.now();
    assert.equal(await cleaner.tick(t + 10), 'shift');
    assert.equal(await cleaner.tick(t + 400), 'close');
    assert.equal(cleaner._window, window, 'failed close keeps the window');
    assert.equal(bot._guiOwner, GUI_OWNER, 'failed close keeps ownership');
    assert.equal(await cleaner.tick(t + 800), 'close');
    assert.equal(attempts, 2);
    assert.equal(cleaner._window, null);
    assert.equal(bot._guiOwner, null);
  } finally {
    cleaner.stop();
  }
});

test('InventoryCleaner opens /pv 1, shift-clicks vaultable slots, then closes', async () => {
  const bot = fakeBot();
  const cleaner = new InventoryCleaner({ log: () => {} });
  try {
    assert.equal(cleaner.start(bot, { inventoryCleaner: true }), true);
    assert.deepEqual(bot.calls.chat, ['/pv 1']);
    assert.equal(bot._guiOwner, GUI_OWNER);

    const window = {
      type: 'minecraft:generic_9x6',
      inventoryStart: 0,
      slots: [{ name: 'dirt', count: 1 }, null, { name: 'bamboo', count: 64 }],
    };
    bot.openWindow(window);
    assert.equal(cleaner.onWindowOpen(window), true);

    const t = Date.now();
    assert.equal(await cleaner.tick(t + 10), 'shift');
    assert.deepEqual(bot.calls.clicks, [{ slot: 0, button: 0, mode: 1 }]);
    assert.equal(await cleaner.tick(t + 100), 'wait', 'waits for the shift-clicks to settle');
    assert.equal(await cleaner.tick(t + 400), 'close');
    assert.deepEqual(bot.calls.closes, [window]);
    assert.equal(bot._guiOwner, null);
  } finally {
    cleaner.stop();
  }
});
