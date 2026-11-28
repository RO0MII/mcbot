'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseTpKillCommand,
  isTpRequestFor,
  shouldAttack,
  resolveTpaOwner,
  TpKiller,
  GUI_OWNER,
  SWORD_TIERS,
} = require('../automation/tp-killer');

test('parseTpKillCommand accepts the documented modes', () => {
  assert.deepEqual(parseTpKillCommand('!tpkill main RO0MII'), { mode: 'main', target: 'RO0MII' });
  assert.deepEqual(parseTpKillCommand('!tpkill status RO0MII'), { mode: 'status', target: 'RO0MII' });
  assert.deepEqual(parseTpKillCommand('!tpkill off'), { mode: 'off', target: '' });
  assert.equal(parseTpKillCommand('!tpkill nonsense RO0MII'), null);
});

test('parseTpKillCommand handles casing, optional targets and bad input', () => {
  assert.deepEqual(parseTpKillCommand('  !TPKILL MAIN ro0mii  '), { mode: 'main', target: 'ro0mii' });
  assert.deepEqual(parseTpKillCommand('!tpkill status'), { mode: 'status', target: '' });
  assert.deepEqual(parseTpKillCommand('!tpkill off RO0MII'), { mode: 'off', target: '' });
  assert.equal(parseTpKillCommand('!tpkill main'), null);
  assert.equal(parseTpKillCommand('!tpkill main RO0MII extra'), null);
  assert.equal(parseTpKillCommand('!tpkill main bad name'), null);
  assert.equal(parseTpKillCommand('tpkill main RO0MII'), null);
  assert.equal(parseTpKillCommand('!tpkill send RO0MII;quit'), null);
  assert.equal(parseTpKillCommand(null), null);
});

test('resolveTpaOwner allows only one TPA controller', () => {
  assert.equal(resolveTpaOwner({ trustedEnabled: true, killerEnabled: false }), 'trusted');
  assert.equal(resolveTpaOwner({ trustedEnabled: false, killerEnabled: true }), 'killer');
  assert.equal(resolveTpaOwner({ trustedEnabled: false, killerEnabled: false }), 'none');
});

test('resolveTpaOwner lets the explicit killer win a conflicting config', () => {
  assert.equal(resolveTpaOwner({ trustedEnabled: true, killerEnabled: true }), 'killer');
  assert.equal(resolveTpaOwner(null), 'none');
  assert.equal(resolveTpaOwner({ trustedEnabled: 1, killerEnabled: 0 }), 'none');
});

test('shouldAttack uses 3.5 block reach', () => {
  assert.equal(shouldAttack(3.4), true);
  assert.equal(shouldAttack(3.6), false);
  assert.equal(shouldAttack(3.5), true);
  assert.equal(shouldAttack(NaN), false);
  assert.equal(shouldAttack(-1), false);
  assert.equal(shouldAttack(Infinity), false);
});

test('isTpRequestFor matches real teleport wording for the exact target only', () => {
  assert.equal(isTpRequestFor('RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'RO0MII'), true);
  assert.equal(isTpRequestFor('RO0MII has requested to teleport to you.', 'ro0mii'), true);
  assert.equal(isTpRequestFor('ro0mii wants to teleport to you', 'RO0MII'), true);
  assert.equal(isTpRequestFor('RO0MII would like to teleport to you', 'RO0MII'), true);
  assert.equal(isTpRequestFor('RO0MIIx has requested to teleport to you', 'RO0MII'), false);
  assert.equal(isTpRequestFor('Someone has requested to teleport to you', 'RO0MII'), false);
  assert.equal(isTpRequestFor('RO0MII: teleport me please', 'RO0MII'), false);
  assert.equal(isTpRequestFor('<RO0MII> teleport me', 'RO0MII'), false);
  assert.equal(isTpRequestFor('You have requested RO0MII to teleport to you', 'RO0MII'), false);
  assert.equal(isTpRequestFor('', 'RO0MII'), false);
  assert.equal(isTpRequestFor('RO0MII has requested to teleport to you', ''), false);
});

test('isTpRequestFor handles small-caps server labels', () => {
  assert.equal(isTpRequestFor('RO0MII ꜱᴇɴᴛ you a tpa request', 'RO0MII'), true);
});

test('TpKiller stays off unless tpKiller is enabled', () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {} });
  try {
    assert.equal(killer.start(bot, {}), false);
    assert.equal(killer.running, false);
    assert.deepEqual(bot.calls.chat, []);
    assert.equal(bot.calls.listeners, 0);
  } finally {
    killer.stop();
  }
});

test('TpKiller starts no active mode when the configured mode is off', () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {} });
  try {
    assert.equal(killer.start(bot, { tpKiller: true, tpKillMode: 'off', tpKillTarget: 'RO0MII' }), true);
    assert.equal(killer.mode, null);
    assert.equal(killer.running, true);
    assert.deepEqual(bot.calls.chat, []);
    assert.equal(bot.calls.listeners, 0);
  } finally {
    killer.stop();
  }
});

test('TpKiller main mode equips a sword and accepts with /tpaaccept <target>', () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, clickDelayMs: 0 });
  try {
    assert.equal(killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' }), true);
    assert.equal(killer.mode, 'main');
    assert.equal(bot.calls.equips[0].item.name, 'diamond_sword');

    bot.emit('messagestr', 'RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'chat');
    assert.deepEqual(bot.calls.chat, ['/tpaaccept RO0MII']);
    assert.equal(bot._guiOwner, GUI_OWNER);
  } finally {
    killer.stop();
  }
});

test('TpKiller never sends the plain /tpaccept command', () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {} });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII wants to teleport to you', 'chat');
    assert.ok(bot.calls.chat.every((line) => !/^\/tpaccept\b/.test(line)));
    assert.deepEqual(bot.calls.chat, ['/tpaaccept RO0MII']);
  } finally {
    killer.stop();
  }
});

test('TpKiller ignores requests from other players and own request echoes', () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {} });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'OtherPlayer has requested to teleport to you', 'chat');
    bot.emit('messagestr', 'You have requested RO0MII to teleport to you', 'chat');
    bot.emit('messagestr', 'RO0MII: teleport me', 'chat');
    assert.deepEqual(bot.calls.chat, []);
    assert.equal(bot._guiOwner, undefined);
  } finally {
    killer.stop();
  }
});

test('TpKiller does not accept or steal a GUI owned by another module', () => {
  const bot = fakeBot({ _guiOwner: 'inventoryCleaner' });
  const killer = new TpKiller({ log: () => {} });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'chat');
    assert.deepEqual(bot.calls.chat, []);
    assert.equal(bot._guiOwner, 'inventoryCleaner');
  } finally {
    killer.stop();
  }
  assert.equal(bot._guiOwner, 'inventoryCleaner', 'stop leaves another owner alone');
});

test('TpKiller clicks the Confirm slot and releases GUI ownership', async () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, clickDelayMs: 0 });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'chat');
    const window = {
      title: 'Teleport Request',
      slots: [null, { name: 'green_stained_glass_pane', displayName: 'ᴄᴏɴꜰɪʀᴍ' }],
    };
    bot.openWindow(window);
    assert.equal(await killer.onWindowOpen(window), true);
    assert.deepEqual(bot.calls.clicks, [{ slot: 1, button: 0, mode: 0 }]);
    assert.equal(bot._guiOwner, null);
  } finally {
    killer.stop();
  }
});

test('TpKiller leaves a non-confirmation window alone while armed', async () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, clickDelayMs: 0 });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'chat');
    const window = { title: 'Chest', slots: [{ name: 'stone' }] };
    bot.openWindow(window);
    assert.equal(await killer.onWindowOpen(window), false);
    assert.deepEqual(bot.calls.clicks, []);
    assert.equal(bot._guiOwner, GUI_OWNER, 'ownership is kept until the confirm timeout');
  } finally {
    killer.stop();
  }
});

test('TpKiller never clicks an accept slot in a foreign non-TPA GUI', async () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, clickDelayMs: 0 });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'chat');
    const window = {
      title: 'Shop — Accept offer',
      slots: [null, { name: 'paper', displayName: 'Accept offer' }],
    };
    bot.openWindow(window);
    assert.equal(await killer.onWindowOpen(window), false);
    assert.deepEqual(bot.calls.clicks, [], 'shop accept is not a TPA confirmation');
    assert.equal(bot._guiOwner, GUI_OWNER);
  } finally {
    killer.stop();
  }
});

test('TpKiller prefers green-glass Confirm over a weaker plain-text match', async () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, clickDelayMs: 0 });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'chat');
    const window = {
      title: 'Teleport Request',
      slots: [
        { name: 'paper', displayName: 'Confirm' },
        { name: 'green_stained_glass_pane', displayName: 'ᴄᴏɴꜰɪʀᴍ' },
      ],
    };
    bot.openWindow(window);
    assert.equal(await killer.onWindowOpen(window), true);
    assert.deepEqual(bot.calls.clicks, [{ slot: 1, button: 0, mode: 0 }]);
  } finally {
    killer.stop();
  }
});

test('TpKiller cancels a pending confirm click when a shop GUI replaces the TPA window', async () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, clickDelayMs: 40 });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'chat');

    const tpa = {
      title: 'Teleport Request',
      slots: [null, { name: 'paper', displayName: 'Confirm' }],
    };
    bot.openWindow(tpa);
    assert.equal(await killer.onWindowOpen(tpa), true);

    const shop = {
      title: 'Shop — Accept offer',
      slots: [null, { name: 'paper', displayName: 'Accept offer' }],
    };
    bot.openWindow(shop);
    assert.equal(await killer.onWindowOpen(shop), false);

    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(bot.calls.clicks, [], 'the pending TPA click must not land on the shop');
  } finally {
    killer.stop();
  }
});

test('TpKiller re-validates the current window at confirm-click time', async () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, clickDelayMs: 40 });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'chat');

    const tpa = {
      title: 'Teleport Request',
      slots: [null, { name: 'green_stained_glass_pane', displayName: 'Confirm' }],
    };
    bot.openWindow(tpa);
    assert.equal(await killer.onWindowOpen(tpa), true);

    // Simulate the server replacing the window without a forwarded event.
    bot.currentWindow = {
      title: 'Shop — Accept offer',
      slots: [null, { name: 'paper', displayName: 'Accept offer' }],
    };
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(bot.calls.clicks, [], 'identity is re-checked before the click');
    assert.equal(bot._guiOwner, null, 'aborted click releases ownership');
  } finally {
    killer.stop();
  }
});

test('TpKiller coalesces two windows inside the click delay to one click', async () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, clickDelayMs: 40 });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII sent you a tpa request. (CLICK TO ACCEPT)', 'chat');

    const first = {
      title: 'Teleport Request',
      slots: [{ name: 'paper', displayName: 'Confirm' }],
    };
    const second = {
      title: 'Teleport Request',
      slots: [null, { name: 'green_stained_glass_pane', displayName: 'Confirm' }],
    };
    bot.openWindow(first);
    assert.equal(await killer.onWindowOpen(first), true);
    bot.openWindow(second);
    assert.equal(await killer.onWindowOpen(second), true);

    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(bot.calls.clicks, [{ slot: 1, button: 0, mode: 0 }],
      'the replaced window timer never fires a second click');
    assert.equal(bot._guiOwner, null);
  } finally {
    killer.stop();
  }
});

test('TpKiller stop clears listeners, intervals and ownership', () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, clickDelayMs: 0 });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    bot.emit('messagestr', 'RO0MII sent you a tpa request', 'chat');
    assert.equal(bot._guiOwner, GUI_OWNER);
    killer.stop();
    assert.equal(killer.running, false);
    assert.equal(killer.mode, null);
    assert.equal(bot._guiOwner, null);
    assert.equal(bot.calls.listeners, 0);
    assert.equal(killer._attackTimer, null);
    bot.emit('messagestr', 'RO0MII sent you a tpa request', 'chat');
    assert.deepEqual(bot.calls.chat, ['/tpaaccept RO0MII']);
  } finally {
    killer.stop();
  }
});

test('TpKiller send mode sends /tpa <target> and repeats on its interval', () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {}, sendIntervalMs: 5000 });
  try {
    assert.equal(killer.start(bot, { tpKiller: true, tpKillMode: 'send', tpKillTarget: 'MainBot' }), true);
    assert.equal(killer.mode, 'send');
    assert.deepEqual(bot.calls.chat, ['/tpa MainBot']);
    assert.ok(killer._sendTimer, 'send mode arms its interval');
    assert.equal(bot._guiOwner, undefined, 'send mode never claims the GUI');
    killer.sendTpa();
    assert.deepEqual(bot.calls.chat, ['/tpa MainBot', '/tpa MainBot']);
  } finally {
    killer.stop();
  }
});

test('TpKiller attacks the target only inside sword reach', async () => {
  const bot = fakeBot();
  bot.players = { RO0MII: { entity: { position: { x: 3, y: 64, z: 0 } } } };
  const killer = new TpKiller({ log: () => {} });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    assert.equal(await killer.tryAttackTarget(), true);
    assert.equal(bot.calls.attacks.length, 1);
    assert.equal(bot.calls.looks.length, 1);
    assert.equal(bot.calls.looks[0].y, 65.6, 'looks at head height');

    bot.players.RO0MII.entity.position = { x: 10, y: 64, z: 0 };
    assert.equal(await killer.tryAttackTarget(), false);
    assert.equal(bot.calls.attacks.length, 1);
  } finally {
    killer.stop();
  }
});

test('TpKiller reports status and stops through applyCommand("off")', () => {
  const bot = fakeBot();
  const killer = new TpKiller({ log: () => {} });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    assert.match(killer.getStatus(), /MAIN mode/);
    assert.match(killer.getStatus(), /RO0MII/);
    assert.equal(killer.applyCommand({ mode: 'off', target: '' }), true);
    assert.equal(killer.getStatus(), 'TP Kill: OFF');
  } finally {
    killer.stop();
  }
});

test('TpKiller accepts a case-insensitive player lookup', () => {
  const bot = fakeBot();
  bot.players = { ro0mii: { entity: { position: { x: 100, y: 64, z: 0 } } } };
  const killer = new TpKiller({ log: () => {} });
  try {
    killer.start(bot, { tpKiller: true, tpKillMode: 'main', tpKillTarget: 'RO0MII' });
    assert.ok(killer._findPlayer());
  } finally {
    killer.stop();
  }
});

function fakeBot(overrides = {}) {
  const calls = {
    chat: [],
    clicks: [],
    closes: [],
    equips: [],
    looks: [],
    attacks: [],
    listeners: 0,
  };
  const handlers = new Map();
  const bot = {
    calls,
    _guiOwner: undefined,
    currentWindow: null,
    entity: { position: { x: 0, y: 64, z: 0 } },
    players: {},
    inventory: {
      items: () => [
        { name: 'wooden_sword', slot: 10 },
        { name: 'diamond_sword', slot: 36, displayName: 'Diamond Sword' },
      ],
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
      calls.listeners += 1;
    },
    removeListener(event, fn) {
      const set = handlers.get(event);
      if (!set) return;
      if (set.delete(fn)) calls.listeners -= 1;
    },
    emit(event, ...args) {
      const set = handlers.get(event);
      if (!set) return;
      for (const fn of Array.from(set)) fn(...args);
    },
    chat(text) { calls.chat.push(text); },
    clickWindow(slot, button, mode) {
      calls.clicks.push({ slot, button, mode });
      return Promise.resolve();
    },
    closeWindow(window) {
      calls.closes.push(window);
      if (bot.currentWindow === window) bot.currentWindow = null;
    },
    equip(item, destination) {
      calls.equips.push({ item, destination });
      return Promise.resolve();
    },
    lookAt(position) {
      calls.looks.push(position);
      return Promise.resolve();
    },
    attack(entity) { calls.attacks.push(entity); },
    openWindow(window) {
      bot.currentWindow = window;
      return window;
    },
  };
  return Object.assign(bot, overrides);
}

test('SWORD_TIERS is ordered best to worst', () => {
  assert.deepEqual(SWORD_TIERS.slice(0, 3), ['netherite_sword', 'diamond_sword', 'iron_sword']);
  assert.equal(SWORD_TIERS.at(-1), 'wooden_sword');
});
