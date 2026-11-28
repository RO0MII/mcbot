'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  routeAutomationCommand,
  routePanelCommand,
  executeAutomationCommand,
  isTrustedTpaTarget,
  TRUSTED_TPA_PLAYER,
} = require('../automation/command-router');

function shape(handled, action, payload = {}) {
  return { handled, action, payload };
}

test('routeAutomationCommand dispatches quick actions', () => {
  assert.deepEqual(routeAutomationCommand('!invclean on', {}), { handled: true, action: 'invclean-on', payload: {} });
  assert.deepEqual(routeAutomationCommand('!profile save main', {}), { handled: true, action: 'profile-save', payload: { name: 'main' } });
  assert.deepEqual(routeAutomationCommand('hello', {}), { handled: false, action: null, payload: {} });
});

test('routeAutomationCommand covers every documented command family', () => {
  const cases = [
    ['!bones', 'bones-toggle'],
    ['!bones on', 'bones-on'],
    ['!bones off', 'bones-off'],
    ['!bones status', 'bones-status'],
    ['!invclean', 'invclean-toggle'],
    ['!invclean on', 'invclean-on'],
    ['!invclean off', 'invclean-off'],
    ['!stats', 'stats'],
    ['!reload', 'reload'],
    ['!gui', 'gui-show'],
    ['!click 15', 'gui-click'],
    ['!shift 3', 'gui-shift'],
    ['!close', 'gui-close'],
    ['!profile save main', 'profile-save'],
    ['!profile load main', 'profile-load'],
    ['!profile list', 'profile-list'],
    ['!profile delete main', 'profile-delete'],
    ['!mine', 'mine-toggle'],
    ['!mine on', 'mine-on'],
    ['!mine stone 16', 'mine-start'],
    ['!tpkill main Bob', 'tpkill-main'],
    ['!tpkill send Bob', 'tpkill-send'],
    ['!tpkill off', 'tpkill-off'],
    ['!tpkill status', 'tpkill-status'],
    ['!repeat hello there', 'repeat'],
    ['!trigger list', 'trigger-list'],
    ['!trigger add sold /sell all', 'trigger-add'],
    ['!trigger delete trigger_1', 'trigger-delete'],
    ['!alias list', 'alias-list'],
    ['!alias add !c /balance', 'alias-add'],
    ['!alias delete !c', 'alias-delete'],
    ['!alias reload', 'alias-reload'],
  ];
  for (const [text, action] of cases) {
    const result = routeAutomationCommand(text, {});
    assert.equal(result.handled, true, text);
    assert.equal(result.action, action, text);
  }
});

test('routeAutomationCommand carries payloads', () => {
  assert.deepEqual(routeAutomationCommand('!click 15', {}).payload, { slot: 15 });
  assert.deepEqual(routeAutomationCommand('!click confirm', {}).payload, { name: 'confirm' });
  assert.deepEqual(routeAutomationCommand('!shift 3', {}).payload, { slot: 3 });
  assert.deepEqual(routeAutomationCommand('!profile load main', {}).payload, { name: 'main' });
  assert.deepEqual(routeAutomationCommand('!mine stone 16', {}).payload, { block: 'stone', radius: 16 });
  assert.deepEqual(routeAutomationCommand('!tpkill main Bob', {}).payload, { target: 'Bob' });
  assert.deepEqual(routeAutomationCommand('!repeat hello there', {}).payload, { text: 'hello there' });
  assert.deepEqual(
    routeAutomationCommand('!alias add !c /balance', {}).payload,
    { shortcut: '!c', command: '/balance' },
  );
});

test('routePanelCommand is the explicit panel-only entry point', () => {
  assert.deepEqual(routePanelCommand('!invclean on', {}), shape(true, 'invclean-on'));
  assert.deepEqual(routePanelCommand('!stats', {}), shape(true, 'stats'));
  assert.deepEqual(routePanelCommand('plain chat', {}), shape(false, null));
});

test('dangerous meta commands are rejected instead of falling through to chat', () => {
  for (const text of ['!quit', '!quit now', '!SETLOGIN secret', '!linkdc']) {
    const result = routeAutomationCommand(text, {});
    assert.equal(result.handled, true, text);
    assert.equal(result.action, 'rejected', text);
  }
  // !reload is a panel reload, never a service restart.
  assert.equal(routeAutomationCommand('!reload', {}).action, 'reload');
});

test('dangerous commands nested in repeat and alias/trigger are rejected', () => {
  assert.equal(routeAutomationCommand('!repeat !quit', {}).action, 'rejected');
  assert.equal(routeAutomationCommand('!alias add !x !quit', {}).action, 'rejected');
  assert.equal(routeAutomationCommand('!trigger add ok !setlogin pw', {}).action, 'rejected');
});

test('malformed known commands are handled as invalid and never sent as chat', () => {
  for (const text of ['!profile save', '!profile load', '!click', '!shift', '!tpkill nonsense Bob', '!alias add !c']) {
    const result = routeAutomationCommand(text, {});
    assert.equal(result.handled, true, text);
    assert.equal(result.action, 'invalid', text);
  }
});

test('control characters cannot smuggle a second command through the router', () => {
  const result = routeAutomationCommand('!click 1\n!quit', {});
  assert.equal(result.handled, true);
  assert.equal(result.action, 'invalid');
});

test('unknown bang-prefixed text is left for ordinary chat', () => {
  assert.deepEqual(routeAutomationCommand('!notacommand', {}), shape(false, null));
});

test('the trusted TPA target cannot be used as a killer target', () => {
  assert.equal(TRUSTED_TPA_PLAYER, 'RO0MII');
  assert.equal(isTrustedTpaTarget('RO0MII'), true);
  assert.equal(isTrustedTpaTarget('ro0mii'), true);
  assert.equal(isTrustedTpaTarget('Someone'), false);
  assert.equal(isTrustedTpaTarget(''), false);
  assert.equal(routeAutomationCommand('!tpkill main RO0MII', {}).action, 'rejected');
  assert.equal(routeAutomationCommand('!tpkill send ro0mii', {}).action, 'rejected');
  assert.equal(routeAutomationCommand('!tpkill main Someone', {}).action, 'tpkill-main');
});

test('executeAutomationCommand refuses a killer target equal to RO0MII', async () => {
  const logs = [];
  const bot = {
    _automation: { tpKiller: false, tpKillMode: 'off', tpKillTarget: '' },
    _automationModules: {},
    addLog(level, message) { logs.push([level, message]); },
    _syncAutomation() { throw new Error('must not start killer mode'); },
  };
  // Defense in depth: even a hand-built routed object is refused.
  const routed = { handled: true, action: 'tpkill-main', payload: { target: 'ro0mii' } };
  const result = await executeAutomationCommand(bot, routed, {});
  assert.equal(result.ok, false);
  assert.equal(bot._automation.tpKiller, false);
  assert.ok(logs.some(([, message]) => /trusted/i.test(message)));
});
