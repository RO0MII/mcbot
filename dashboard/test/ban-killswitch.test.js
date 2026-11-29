'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const killSwitch = require('../ban-killswitch');

test('server ban kick text is recognised', () => {
  assert.equal(killSwitch.isBanReason('You have been permanently banned. Appeal at https://discord.gg/sgrcFUdjXU'), true);
  assert.equal(killSwitch.isBanReason('You are banned for 3 Days (Detected disallowed mod: Wurst Client)'), true);
  assert.equal(killSwitch.isBanReason('IP-banned by an operator.'), true);
});

test('ordinary kicks and rate limits are not bans', () => {
  assert.equal(killSwitch.isBanReason("Slow Down — You're connecting too quickly."), false);
  assert.equal(killSwitch.isBanReason('An internal error occurred in your connection'), false);
  assert.equal(killSwitch.isBanReason('This player is already online'), false);
  assert.equal(killSwitch.isBanReason(''), false);
});

test('a third-person ban in the kick text does not trip the fleet switch', () => {
  const text = 'CONSOLE banned lachith for 3 Days (Detected disallowed mod: Wurst Client)';
  assert.equal(killSwitch.isOwnBan(text, 'craftermc'), false);
  assert.equal(killSwitch.isOwnBan(text, 'lachith'), true);
  assert.equal(killSwitch.isOwnBan('You are banned for 3 Days', 'craftermc'), true);
});

test('shouldTrip needs both a ban and ownership', () => {
  assert.equal(killSwitch.shouldTrip('You are permanently banned', 'craftermc'), true);
  assert.equal(killSwitch.shouldTrip('CONSOLE banned lachith for 3 Days', 'craftermc'), false);
  assert.equal(killSwitch.shouldTrip('Slow Down — connecting too quickly', 'craftermc'), false);
});

test('trip records the source and clear resets the switch', () => {
  const at = 1795000000000;
  killSwitch.clear();
  const tripped = killSwitch.trip('craftermc', 'You are permanently banned', at);
  assert.equal(tripped.active, true);
  assert.equal(tripped.source, 'craftermc');
  assert.equal(tripped.reason, 'You are permanently banned');
  assert.equal(tripped.at, at);
  assert.equal(killSwitch.status().active, true);
  const cleared = killSwitch.clear();
  assert.equal(cleared.active, false);
  assert.equal(cleared.reason, '');
  assert.equal(killSwitch.status().active, false);
});
