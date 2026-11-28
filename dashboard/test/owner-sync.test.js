'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  resolveKillerOwner,
  syncMovementOwner,
  syncTpaOwner,
  loadDiggingPlugin,
} = require('../automation/owner-sync');

test('resolveKillerOwner requires a real mode and target', () => {
  assert.deepEqual(
    resolveKillerOwner({ tpKiller: true, tpKillMode: 'main', tpKillTarget: 'Bob' }),
    { enabled: true, reason: 'enabled' },
  );
  assert.deepEqual(
    resolveKillerOwner({ tpKiller: true, tpKillMode: 'send', tpKillTarget: '  Bob  ' }),
    { enabled: true, reason: 'enabled' },
  );
  assert.deepEqual(
    resolveKillerOwner({ tpKiller: true, tpKillMode: 'off', tpKillTarget: 'Bob' }),
    { enabled: false, reason: 'missing-mode' },
  );
  assert.deepEqual(
    resolveKillerOwner({ tpKiller: true, tpKillMode: 'status', tpKillTarget: 'Bob' }),
    { enabled: false, reason: 'missing-mode' },
  );
  assert.deepEqual(
    resolveKillerOwner({ tpKiller: true, tpKillMode: 'main', tpKillTarget: '' }),
    { enabled: false, reason: 'missing-target' },
  );
  assert.deepEqual(
    resolveKillerOwner({ tpKiller: true, tpKillMode: 'main', tpKillTarget: '   ' }),
    { enabled: false, reason: 'missing-target' },
  );
  assert.deepEqual(
    resolveKillerOwner({ tpKiller: false, tpKillMode: 'main', tpKillTarget: 'Bob' }),
    { enabled: false, reason: 'disabled' },
  );
  assert.deepEqual(resolveKillerOwner(null), { enabled: false, reason: 'disabled' });
});

test('resolveKillerOwner never enables the trusted TPA player as a target', () => {
  for (const target of ['RO0MII', 'ro0mii', '  Ro0Mii ']) {
    assert.deepEqual(
      resolveKillerOwner({ tpKiller: true, tpKillMode: 'main', tpKillTarget: target }),
      { enabled: false, reason: 'trusted-target' },
    );
    assert.deepEqual(
      resolveKillerOwner({ tpKiller: true, tpKillMode: 'send', tpKillTarget: target }),
      { enabled: false, reason: 'trusted-target' },
    );
  }
});

test('syncMovementOwner suspends AFK and restores it after mining', () => {
  const bot = { _afkWalkActive: true, _afkWalkPaused: false, _miningMovement: false, _atLearnedArena: () => true, _stayAtLearnedArena() { this.restored = true; } };
  syncMovementOwner(bot, 'mining');
  assert.equal(bot._miningMovement, true);
  assert.equal(bot._afkWalkPaused, true);
  assert.equal(bot._afkWalkActive, false);
  syncMovementOwner(bot, 'afk');
  assert.equal(bot._miningMovement, false);
  assert.equal(bot.restored, true);
});

test('syncMovementOwner cancels the pending AFK sequence before mining', () => {
  let cancelled = 0;
  const bot = {
    _miningMovement: false,
    _afkWalkPaused: false,
    _cancelAfkSequence() { cancelled += 1; },
  };
  syncMovementOwner(bot, 'mining');
  assert.equal(cancelled, 1);
  assert.equal(bot._miningMovement, true);
  assert.equal(bot._afkWalkPaused, true);
});

test('syncMovementOwner restores the AFK scheduler when the bot is away', () => {
  let scheduled = 0;
  const bot = {
    _miningMovement: true,
    _afkWalkPaused: true,
    _atLearnedArena: () => false,
    _stayAtLearnedArena() { throw new Error('must not stay'); },
    _scheduleAutoAfk() { scheduled += 1; },
  };
  syncMovementOwner(bot, 'afk');
  assert.equal(bot._miningMovement, false);
  assert.equal(bot._afkWalkPaused, false);
  assert.equal(scheduled, 1);
});

test('syncMovementOwner tolerates missing optional fields', () => {
  assert.doesNotThrow(() => syncMovementOwner({}, 'mining'));
  assert.doesNotThrow(() => syncMovementOwner({}, 'afk'));
  assert.doesNotThrow(() => syncMovementOwner(null, 'mining'));
});

test('syncTpaOwner blocks the trusted watcher for a killer bot', () => {
  const bot = { _tpaClickUntil: 123, _tpaPlacePending: true, _tpaPlaceTimer: {}, _tpaQueueBlocked: false, _awaitingTpaRestore: true };
  syncTpaOwner(bot, 'killer');
  assert.equal(bot._tpaQueueBlocked, true);
  assert.equal(bot._tpaClickUntil, 0);
  assert.equal(bot._tpaPlacePending, false);
  assert.equal(bot._tpaPlaceTimer, null);
  assert.equal(bot._awaitingTpaRestore, false);
});

test('syncTpaOwner clears every trusted-placement artefact for a killer bot', () => {
  const restoreTimer = setTimeout(() => {}, 60_000);
  const clickTimer = setTimeout(() => {}, 60_000);
  const placeTimer = setInterval(() => {}, 60_000);
  const bot = {
    _tpaClickUntil: 999,
    _tpaClickTimer: clickTimer,
    _tpaPlaceTimer: placeTimer,
    _tpaPlacePending: true,
    _tpaPlaceIsRestore: true,
    _awaitingTpaRestore: true,
    _tpaRestoreTimer: restoreTimer,
    _tpaQueueBlocked: false,
    _tpaOwner: 'trusted',
  };
  syncTpaOwner(bot, 'killer');
  assert.equal(bot._tpaOwner, 'killer');
  assert.equal(bot._tpaQueueBlocked, true);
  assert.equal(bot._tpaClickTimer, null);
  assert.equal(bot._tpaPlaceTimer, null);
  assert.equal(bot._tpaPlacePending, false);
  assert.equal(bot._tpaPlaceIsRestore, false);
  assert.equal(bot._awaitingTpaRestore, false);
  assert.equal(bot._tpaRestoreTimer, null);
});

test('syncTpaOwner unblocks only for the trusted owner and keeps none blocked', () => {
  const bot = { _tpaQueueBlocked: true, _tpaOwner: 'killer' };
  syncTpaOwner(bot, 'trusted');
  assert.equal(bot._tpaOwner, 'trusted');
  assert.equal(bot._tpaQueueBlocked, false);

  syncTpaOwner(bot, 'none');
  assert.equal(bot._tpaOwner, 'none');
  assert.equal(bot._tpaQueueBlocked, true);
});

test('loadDiggingPlugin is a no-op when the bot can already dig', () => {
  assert.equal(loadDiggingPlugin({ dig() {} }), true);
  assert.equal(loadDiggingPlugin({ bot: { dig() {} } }), true);
  assert.equal(loadDiggingPlugin(null), false);
});
