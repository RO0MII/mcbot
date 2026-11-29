'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const proxyPool = require('../proxy-pool');

function withPool(fn) {
  const saved = {
    alive: new Map(proxyPool.alive),
    assignments: new Map(proxyPool.assignments),
    names: new Map(proxyPool.names),
    inFlight: new Map(proxyPool.inFlight || []),
    enabled: proxyPool.opts.enabled,
    webshareEnabled: proxyPool.webshare.enabled,
    webshareUsername: proxyPool.webshare.username,
    save: proxyPool._save,
  };
  proxyPool._save = () => {};
  proxyPool.opts.enabled = true;
  proxyPool.webshare.enabled = false;
  proxyPool.webshare.username = '';
  proxyPool.alive.clear();
  proxyPool.assignments.clear();
  proxyPool.names.clear();
  if (proxyPool.inFlight) proxyPool.inFlight.clear();
  try {
    fn();
  } finally {
    proxyPool.alive.clear();
    saved.alive.forEach((v, k) => proxyPool.alive.set(k, v));
    proxyPool.assignments.clear();
    saved.assignments.forEach((v, k) => proxyPool.assignments.set(k, v));
    proxyPool.names.clear();
    saved.names.forEach((v, k) => proxyPool.names.set(k, v));
    if (proxyPool.inFlight) {
      proxyPool.inFlight.clear();
      saved.inFlight.forEach((v, k) => proxyPool.inFlight.set(k, v));
    }
    proxyPool.opts.enabled = saved.enabled;
    proxyPool.webshare.enabled = saved.webshareEnabled;
    proxyPool.webshare.username = saved.webshareUsername;
    proxyPool._save = saved.save;
  }
}

function addProxy(host, port) {
  const key = `${host}:${port}`;
  proxyPool.alive.set(key, {
    key, host, port, protocol: 'socks5', region: 'asia', latency: 20,
    successes: 0, fails: 0, failStreak: 0, quarantineUntil: 0, retired: false,
    source: 'user', checkedAt: Date.now(),
  });
  return proxyPool._public(proxyPool.alive.get(key));
}

test('parallel race reservations never give two bots the same egress IP', () => {
  withPool(() => {
    const candidates = [addProxy('a.test', 1001), addProxy('b.test', 1002), addProxy('c.test', 1003)];
    const first = proxyPool.reserveRace('bot-a', candidates);
    assert.equal(first.length, 3);
    const second = proxyPool.reserveRace('bot-b', candidates);
    assert.equal(second.length, 0);
    proxyPool.releaseRace('bot-a');
    const third = proxyPool.reserveRace('bot-b', candidates);
    assert.equal(third.length, 3);
  });
});

test('candidate selection skips egress IPs already reserved by another race', () => {
  withPool(() => {
    const a = addProxy('a.test', 1001);
    const b = addProxy('b.test', 1002);
    proxyPool.reserveRace('bot-a', [a, b]);
    const list = proxyPool.pickCandidates('bot-b', 'other', 4);
    assert.equal(list.length, 0);
  });
});
