'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseGuiCommand,
  findConfirmSlot,
  GuiManager,
} = require('../automation/gui-manager');

test('parseGuiCommand handles the quick buttons', () => {
  assert.deepEqual(parseGuiCommand('!click 15'), { action: 'click', slot: 15, name: null });
  assert.deepEqual(parseGuiCommand('!close'), { action: 'close', slot: null, name: null });
});

test('parseGuiCommand handles show, shift, click-by-name and invalid input', () => {
  assert.deepEqual(parseGuiCommand('!gui'), { action: 'show', slot: null, name: null });
  assert.deepEqual(parseGuiCommand('!shift 7'), { action: 'shift', slot: 7, name: null });
  assert.deepEqual(parseGuiCommand('  !CLICK diamond_sword  '), { action: 'click', slot: null, name: 'diamond_sword' });
  assert.deepEqual(parseGuiCommand('!click diamond sword'), { action: 'click', slot: null, name: 'diamond sword' });
  assert.equal(parseGuiCommand('!click'), null);
  assert.equal(parseGuiCommand('!click -1'), null);
  assert.equal(parseGuiCommand('!click 999'), null);
  assert.equal(parseGuiCommand('!shift'), null);
  assert.equal(parseGuiCommand('!bogus'), null);
  assert.equal(parseGuiCommand(null), null);
});

test('findConfirmSlot finds the Confirm label including small caps and lore', () => {
  const window = {
    slots: [
      null,
      { name: 'green_stained_glass_pane', displayName: 'ᴄᴏɴꜰɪʀᴍ' },
      { name: 'red_stained_glass_pane', displayName: 'Cancel' },
    ],
  };
  assert.equal(findConfirmSlot(window, 'confirm'), 1);
  assert.equal(findConfirmSlot(window, 'cancel'), 2);
  assert.equal(findConfirmSlot({ slots: [{ name: 'paper', lore: ['Click to Accept'] }] }, 'accept'), 0);
  assert.equal(findConfirmSlot({ slots: [{ name: 'stone' }] }, 'confirm'), null);
  assert.equal(findConfirmSlot(null, 'confirm'), null);
  assert.equal(findConfirmSlot({ slots: [] }, ''), null);
});

test('GuiManager stays off unless guiManager is enabled', () => {
  const bot = fakeBot();
  const gui = new GuiManager({ log: () => {} });
  try {
    assert.equal(gui.start(bot, {}), false);
    assert.equal(gui.running, false);
  } finally {
    gui.stop();
  }
});

test('GuiManager start is idempotent and stop clears the window reference', () => {
  const bot = fakeBot();
  const gui = new GuiManager({ log: () => {} });
  try {
    assert.equal(gui.start(bot, { guiManager: true }), true);
    assert.equal(gui.start(bot, { guiManager: true }), true);
    const window = bot.openWindow({ slots: [] });
    assert.equal(gui.onWindowOpen(window), true);
    assert.equal(gui._window, window);
  } finally {
    gui.stop();
  }
  assert.equal(gui.running, false);
  assert.equal(gui._window, null);
});

test('GuiManager shows the current window and its non-empty slots', () => {
  const logs = [];
  const bot = fakeBot();
  bot.openWindow({
    title: 'Chest',
    type: 'minecraft:generic_9x3',
    slots: [null, { name: 'diamond', count: 2 }],
  });
  const gui = new GuiManager({ log: (level, message) => logs.push({ level, message }) });
  try {
    gui.start(bot, { guiManager: true });
    assert.equal(gui.showWindow(), true);
    assert.ok(logs.some((l) => /Chest/.test(l.message)));
    assert.ok(logs.some((l) => /\[1\] diamond x2/.test(l.message)));
  } finally {
    gui.stop();
  }
  assert.equal(gui.showWindow(), false, 'show with no window reports false');
});

test('GuiManager clicks a valid slot with the left button', async () => {
  const bot = fakeBot();
  const window = bot.openWindow({ slots: [null, { name: 'stone' }] });
  const gui = new GuiManager({ log: () => {} });
  try {
    gui.start(bot, { guiManager: true });
    assert.equal(await gui.clickSlot(1), true);
    assert.deepEqual(bot.calls.clicks, [{ slot: 1, button: 0, mode: 0 }]);
    assert.equal(await gui.clickSlot(9), false, 'out of range slot is rejected');
    assert.equal(await gui.clickSlot('x'), false);
    assert.equal(bot.calls.clicks.length, 1);
    assert.equal(bot.currentWindow, window, 'click never closes the window');
  } finally {
    gui.stop();
  }
});

test('GuiManager rejects empty and whitespace slot values', async () => {
  const bot = fakeBot();
  bot.openWindow({ slots: [{ name: 'stone' }, { name: 'dirt' }] });
  const gui = new GuiManager({ log: () => {} });
  try {
    gui.start(bot, { guiManager: true });
    assert.equal(await gui.clickSlot(''), false);
    assert.equal(await gui.clickSlot('   '), false);
    assert.equal(await gui.clickSlot(null), false);
    assert.equal(await gui.shiftClick(''), false);
    assert.equal(await gui.shiftClick('   '), false);
    assert.equal(await gui.shiftClick(null), false);
    assert.deepEqual(bot.calls.clicks, []);
  } finally {
    gui.stop();
  }
});

test('GuiManager shift-clicks with mode 1 and clicks items by name', async () => {
  const bot = fakeBot();
  bot.openWindow({
    slots: [
      { name: 'stone' },
      { name: 'diamond_sword', displayName: 'Sharp Diamond Sword' },
    ],
  });
  const gui = new GuiManager({ log: () => {} });
  try {
    gui.start(bot, { guiManager: true });
    assert.equal(await gui.shiftClick(0), true);
    assert.deepEqual(bot.calls.clicks[0], { slot: 0, button: 0, mode: 1 });
    assert.equal(await gui.clickItem('sharp diamond'), true);
    assert.deepEqual(bot.calls.clicks[1], { slot: 1, button: 0, mode: 0 });
    assert.equal(await gui.clickItem('missing'), false);
  } finally {
    gui.stop();
  }
});

test('GuiManager closes the current window', () => {
  const bot = fakeBot();
  const window = bot.openWindow({ slots: [] });
  const gui = new GuiManager({ log: () => {} });
  try {
    gui.start(bot, { guiManager: true });
    assert.equal(gui.closeWindow(), true);
    assert.deepEqual(bot.calls.closes, [window]);
    assert.equal(bot.currentWindow, null);
    assert.equal(gui.closeWindow(), false, 'a second close reports no window');
  } finally {
    gui.stop();
  }
});

test('GuiManager never acts on a GUI owned by another module', async () => {
  const bot = fakeBot({ _guiOwner: 'tpKiller' });
  bot.openWindow({ slots: [{ name: 'stone' }] });
  const gui = new GuiManager({ log: () => {} });
  try {
    gui.start(bot, { guiManager: true });
    assert.equal(await gui.clickSlot(0), false);
    assert.equal(await gui.shiftClick(0), false);
    assert.equal(await gui.clickItem('stone'), false);
    assert.equal(gui.closeWindow(), false);
    assert.deepEqual(bot.calls.clicks, []);
    assert.deepEqual(bot.calls.closes, []);
    assert.equal(bot._guiOwner, 'tpKiller');
    assert.equal(gui.showWindow(), true, 'read-only inspection is still allowed');
  } finally {
    gui.stop();
  }
  assert.equal(bot._guiOwner, 'tpKiller', 'stop leaves another owner alone');
});

test('GuiManager onWindowOpen ignores a foreign owner and tracks its own window', () => {
  const bot = fakeBot({ _guiOwner: 'inventoryCleaner' });
  const gui = new GuiManager({ log: () => {} });
  const foreign = { slots: [] };
  try {
    assert.equal(gui.start(bot, { guiManager: true }), true);
    assert.equal(gui.onWindowOpen(foreign), false);
    assert.equal(gui._window, null);
    bot._guiOwner = null;
    const own = { slots: [] };
    assert.equal(gui.onWindowOpen(own), true);
    assert.equal(gui._window, own);
  } finally {
    gui.stop();
  }
});

test('GuiManager rejects clicks when no window is open or the click fails', async () => {
  const logs = [];
  const bot = fakeBot({ clickWindow: () => Promise.reject(new Error('click failed')) });
  const gui = new GuiManager({ log: (level, message) => logs.push({ level, message }) });
  try {
    gui.start(bot, { guiManager: true });
    assert.equal(await gui.clickSlot(0), false);
    bot.openWindow({ slots: [{ name: 'stone' }] });
    assert.equal(await gui.clickSlot(0), false);
    assert.ok(logs.some((l) => l.level === 'err' && /click failed/.test(l.message)));
  } finally {
    gui.stop();
  }
});

test('GuiManager handle executes parsed quick commands', async () => {
  const bot = fakeBot();
  bot.openWindow({ slots: [{ name: 'stone' }, { name: 'emerald' }] });
  const gui = new GuiManager({ log: () => {} });
  try {
    gui.start(bot, { guiManager: true });
    assert.equal(await gui.handle('!gui'), true);
    assert.equal(await gui.handle('!click 1'), true);
    assert.equal(await gui.handle('!shift 0'), true);
    assert.equal(await gui.handle('!click emerald'), true);
    assert.equal(await gui.handle('!click missing'), false);
    assert.equal(await gui.handle('!not-a-command'), false);
    assert.deepEqual(bot.calls.clicks.map((c) => c.slot), [1, 0, 1]);
  } finally {
    gui.stop();
  }
});

test('GuiManager unwraps a ManagedBot while keeping ownership on the wrapper', async () => {
  const raw = fakeBot();
  raw.openWindow({ slots: [{ name: 'stone' }] });
  const wrapper = { _guiOwner: null, bot: raw };
  const gui = new GuiManager({ log: () => {} });
  try {
    assert.equal(gui.start(wrapper, { guiManager: true }), true);
    assert.equal(await gui.clickSlot(0), true);
    assert.deepEqual(raw.calls.clicks, [{ slot: 0, button: 0, mode: 0 }]);
    raw._guiOwner = 'tpKiller';
    assert.equal(await gui.clickSlot(0), false, 'raw-bot ownership also blocks clicks');
  } finally {
    gui.stop();
  }
});

function fakeBot(overrides = {}) {
  const calls = { clicks: [], closes: [] };
  const bot = {
    calls,
    _guiOwner: undefined,
    currentWindow: null,
    on() {},
    removeListener() {},
    clickWindow(slot, button, mode) {
      calls.clicks.push({ slot, button, mode });
      return Promise.resolve();
    },
    closeWindow(window) {
      calls.closes.push(window);
      if (bot.currentWindow === window) bot.currentWindow = null;
    },
    openWindow(window) {
      bot.currentWindow = window;
      return window;
    },
  };
  return Object.assign(bot, overrides);
}
