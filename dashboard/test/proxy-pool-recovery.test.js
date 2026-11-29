'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const proxyPool = require('../proxy-pool');

function seed(key, fields = {}) {
  const at = key.indexOf(':');
  const host = key.slice(0, at);
  const port = Number(key.slice(at + 1));
  proxyPool.alive.set(key, {
    key, host, port, protocol: 'socks5', region: '', latency: 20,
    okAt: Date.now(), source: 'list', fails: 0, failStreak: 0,
    probeFails: 0, probeFailStreak: 0, successes: 0,
    retired: false, quarantineUntil: 0, ...fields,
  });
}

function withCleanPool() {
  const saved = {
    alive: new Map(proxyPool.alive),
    assignments: new Map(proxyPool.assignments),
    names: new Map(proxyPool.names),
    enabled: proxyPool.opts.enabled,
    maxPerIp: proxyPool.opts.maxPerIp,
    maxPool: proxyPool.opts.maxPool,
    webshare: { enabled: proxyPool.webshare.enabled, username: proxyPool.webshare.username },
    file: proxyPool.file,
    log: proxyPool.log,
    save: proxyPool._save,
    botIds: proxyPool._botIds,
    saveTimer: proxyPool._saveTimer,
  };
  proxyPool.alive.clear();
  proxyPool.assignments.clear();
  proxyPool.names.clear();
  proxyPool.opts.enabled = true;
  proxyPool.opts.maxPerIp = 1;
  proxyPool.webshare.enabled = false;
  proxyPool.webshare.username = '';
  proxyPool.file = null;
  proxyPool._botIds = null;
  proxyPool.log = () => {};
  proxyPool._save = () => {};
  proxyPool._saveTimer = null;
  return () => {
    if (proxyPool._saveTimer) { clearTimeout(proxyPool._saveTimer); proxyPool._saveTimer = null; }
    proxyPool.alive.clear();
    saved.alive.forEach((v, k) => proxyPool.alive.set(k, v));
    proxyPool.assignments.clear();
    saved.assignments.forEach((v, k) => proxyPool.assignments.set(k, v));
    proxyPool.names.clear();
    saved.names.forEach((v, k) => proxyPool.names.set(k, v));
    proxyPool.opts.enabled = saved.enabled;
    proxyPool.opts.maxPerIp = saved.maxPerIp;
    proxyPool.opts.maxPool = saved.maxPool;
    proxyPool.webshare.enabled = saved.webshare.enabled;
    proxyPool.webshare.username = saved.webshare.username;
    proxyPool.file = saved.file;
    proxyPool.log = saved.log;
    proxyPool._save = saved.save;
    proxyPool._botIds = saved.botIds;
    if (saved.saveTimer) proxyPool._saveTimer = saved.saveTimer;
  };
}

test('a freshly discovered route is allowed back after endpoint retirement', () => {
  const restore = withCleanPool();
  try {
    seed('retired.test:1', {
      retired: true,
      quarantineUntil: 0,
      probeFails: 5,
      probeFailStreak: 5,
      fails: 2,
      failStreak: 2,
    });
    const rec = proxyPool._upsert({
      host: 'retired.test', port: 1, latency: 35, source: 'list', okAt: Date.now(),
    }, true);
    assert.equal(rec.retired, false);
    assert.equal(rec.quarantineUntil, 0);
    assert.equal(rec.probeFails, 0);
    assert.equal(rec.probeFailStreak, 0);
    assert.equal(proxyPool.pick('bot-under-test').key, 'retired.test:1');
  } finally {
    restore();
  }
});

test('retired unassigned routes are evicted so the pool cap can accept fresh routes', () => {
  const restore = withCleanPool();
  try {
    proxyPool.opts.maxPool = 2;
    seed('dead.test:1', { retired: true });
    seed('pinned.test:2', { retired: true });
    proxyPool.assignments.set('b-pinned', 'pinned.test:2');
    proxyPool._evictRetired();
    assert.equal(proxyPool.alive.has('dead.test:1'), false);
    assert.equal(proxyPool.alive.has('pinned.test:2'), true);
    const added = proxyPool._upsert({
      host: 'fresh.test', port: 3, latency: 25, source: 'list', okAt: Date.now(),
    }, true);
    assert.ok(added);
    assert.equal(added.key, 'fresh.test:3');
  } finally {
    restore();
  }
});
