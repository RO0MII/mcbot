'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const connectGate = require('../connect-gate');

test('two bots on different proxy IPs can connect at the same time', () => {
  connectGate.reset();
  assert.equal(connectGate.take('1.1.1.1', 1000), 0);
  assert.equal(connectGate.take('2.2.2.2', 1000), 0);
});

test('two bots on the same proxy IP are spaced out', () => {
  connectGate.reset();
  assert.equal(connectGate.take('1.1.1.1', 1000), 0);
  const second = connectGate.take('1.1.1.1', 1000);
  assert.ok(second >= connectGate.IP_GAP_MS, `second wait was ${second}ms`);
});

test('waitFor reports a busy IP without consuming its slot', () => {
  connectGate.reset();
  connectGate.take('1.1.1.1', 1000);
  assert.equal(connectGate.waitFor('2.2.2.2', 1000), 0);
  assert.ok(connectGate.waitFor('1.1.1.1', 1000) >= connectGate.IP_GAP_MS);
  assert.ok(connectGate.take('1.1.1.1', 1000) >= connectGate.IP_GAP_MS);
});

test('a server block delays every IP', () => {
  connectGate.reset();
  connectGate.block(5000, 1000);
  assert.equal(connectGate.waitFor('1.1.1.1', 1000), 5000);
  assert.equal(connectGate.take('1.1.1.1', 1000), 5000);
});

test('bots waking from the same block still get staggered on one IP', () => {
  connectGate.reset();
  connectGate.block(5000, 1000);
  assert.equal(connectGate.take('1.1.1.1', 6000), 0);
  assert.ok(connectGate.take('1.1.1.1', 6000) >= connectGate.IP_GAP_MS);
});

test('a server rate limit on one proxy IP does not park every bot', () => {
  connectGate.reset();
  connectGate.blockIp('1.1.1.1', 5000, 1000);
  assert.equal(connectGate.waitFor('1.1.1.1', 1000), 5000);
  assert.equal(connectGate.waitFor('2.2.2.2', 1000), 0);
  assert.equal(connectGate.take('2.2.2.2', 1000), 0);
});

test('clearing an IP block lets that route reconnect', () => {
  connectGate.reset();
  connectGate.blockIp('1.1.1.1', 5000, 1000);
  connectGate.clearIpBlock('1.1.1.1');
  assert.equal(connectGate.waitFor('1.1.1.1', 1000), 0);
});

test('server throttle waits are seconds and never minutes', () => {
  for (let hits = 1; hits <= 20; hits++) {
    assert.ok(connectGate.rateLimitDelay(hits) <= 30000, `hit ${hits} was ${connectGate.rateLimitDelay(hits)}ms`);
  }
  assert.equal(connectGate.rateLimitDelay(1), 5000);
  assert.equal(connectGate.rateLimitDelay(20), 30000);
});
