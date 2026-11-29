'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const proxyPool = require('../proxy-pool');

function withCleanPool(fn) {
  const saved = {
    alive: new Map(proxyPool.alive),
    assignments: new Map(proxyPool.assignments),
    save: proxyPool._save,
    log: proxyPool.log,
  };
  proxyPool._save = () => {};
  proxyPool.log = () => {};
  proxyPool.alive.clear();
  proxyPool.assignments.clear();
  try {
    fn();
  } finally {
    proxyPool.alive.clear();
    saved.alive.forEach((v, k) => proxyPool.alive.set(k, v));
    proxyPool.assignments.clear();
    saved.assignments.forEach((v, k) => proxyPool.assignments.set(k, v));
    proxyPool._save = saved.save;
    proxyPool.log = saved.log;
  }
}

function provenProxy() {
  const key = 'proven.test:1';
  proxyPool.alive.set(key, {
    key, host: 'proven.test', port: 1, protocol: 'socks5', latency: 20,
    successes: 5, fails: 0, failStreak: 0, quarantineUntil: 0, retired: false,
    bestUptimeMs: 20 * 60 * 1000, source: 'user', checkedAt: Date.now(),
  });
  return proxyPool._public(proxyPool.alive.get(key));
}

test('a proven route is released after three failed handshakes in a row', () => {
  withCleanPool(() => {
    const px = provenProxy();
    proxyPool.assignments.set('bot-under-test', px.key);
    proxyPool.handleHandshakeFailure('bot-under-test', px);
    proxyPool.handleHandshakeFailure('bot-under-test', px);
    assert.equal(proxyPool.assignments.has('bot-under-test'), true);
    proxyPool.handleHandshakeFailure('bot-under-test', px);
    assert.equal(proxyPool.assignments.has('bot-under-test'), false);
  });
});

test('a real spawn clears the failed-handshake streak', () => {
  withCleanPool(() => {
    const px = provenProxy();
    proxyPool.assignments.set('bot-under-test', px.key);
    proxyPool.handleHandshakeFailure('bot-under-test', px);
    proxyPool.handleHandshakeFailure('bot-under-test', px);
    proxyPool.reportOk(px);
    proxyPool.handleHandshakeFailure('bot-under-test', px);
    assert.equal(proxyPool.assignments.has('bot-under-test'), true);
  });
});
