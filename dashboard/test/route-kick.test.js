'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseIpBlock, isPlayerBanReason } = require('../route-kick');

test('parses the server egress-IP banishment kick', () => {
  const result = parseIpBlock('Your address has been blocked by suspected invasion. Remaining banishment time: 11m 9s');
  assert.ok(result);
  assert.equal(result.ms, 11 * 60 * 1000 + 9 * 1000);
  assert.ok(result.until > Date.now());
});

test('parses hours and days in a banishment message', () => {
  assert.equal(parseIpBlock('Address banned. Banishment time: 1d 2h 3m').ms,
    24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000 + 3 * 60 * 1000);
});

test('ordinary kicks and player bans are not egress-IP blocks', () => {
  assert.equal(parseIpBlock('You are banned for 3 Days (Detected disallowed mod: Wurst Client)'), null);
  assert.equal(parseIpBlock("Slow Down — You're connecting too quickly."), null);
  assert.equal(parseIpBlock('An internal error occurred in your connection'), null);
  assert.equal(parseIpBlock(''), null);
});

test('an egress-IP block must not be reported as a player ban', () => {
  assert.equal(isPlayerBanReason('Your address has been blocked by suspected invasion. Remaining banishment time: 11m 9s'), false);
  assert.equal(isPlayerBanReason('You are permanently banned. Appeal at https://discord.gg/sgrcFUdjXU'), true);
});
