'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProfileManager } = require('../automation/profile-manager');

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcbot-profile-'));
  return path.join(dir, 'profiles.json');
}

test('ProfileManager saves and reloads named coordinates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcbot-profile-'));
  const pm = new ProfileManager(path.join(dir, 'profiles.json'));
  pm.save('main', { x: 1, y: 2, z: 3 });
  assert.deepEqual(pm.load('main'), { x: 1, y: 2, z: 3 });
  assert.deepEqual(pm.list(), ['main']);
  pm.delete('main');
  assert.equal(pm.load('main'), null);
});

test('ProfileManager persists across instances and sorts names', () => {
  const file = tempFile();
  const first = new ProfileManager(file);
  assert.equal(first.save('zeta', { x: 1, y: 2, z: 3 }), true);
  assert.equal(first.save('alpha', { x: 4, y: 5, z: 6 }), true);
  assert.deepEqual(first.list(), ['alpha', 'zeta']);

  const second = new ProfileManager(file);
  assert.deepEqual(second.load('alpha'), { x: 4, y: 5, z: 6 });
  assert.deepEqual(second.list(), ['alpha', 'zeta']);
});

test('ProfileManager overwrites and deletes idempotently', () => {
  const pm = new ProfileManager(tempFile());
  assert.equal(pm.save('main', { x: 1, y: 2, z: 3 }), true);
  assert.equal(pm.save('main', { x: 7, y: 8, z: 9 }), true);
  assert.deepEqual(pm.load('main'), { x: 7, y: 8, z: 9 });
  assert.equal(pm.delete('main'), true);
  assert.equal(pm.delete('main'), false);
  assert.equal(pm.load('main'), null);
});

test('ProfileManager rejects invalid names and coordinates', () => {
  const pm = new ProfileManager(tempFile());
  assert.equal(pm.save('', { x: 1, y: 2, z: 3 }), false);
  assert.equal(pm.save('   ', { x: 1, y: 2, z: 3 }), false);
  assert.equal(pm.save('main', null), false);
  assert.equal(pm.save('main', { x: 'nope', y: 2, z: 3 }), false);
  assert.equal(pm.save('main', { x: 1, y: 2 }), false);
  assert.equal(pm.save('__proto__', { x: 1, y: 2, z: 3 }), false);
  assert.deepEqual(pm.list(), []);
});

test('ProfileManager treats a missing or corrupt file as empty', () => {
  const file = tempFile();
  const pm = new ProfileManager(file);
  assert.deepEqual(pm.list(), []);
  assert.equal(pm.load('main'), null);

  fs.writeFileSync(file, '{not json');
  const corrupt = new ProfileManager(file);
  assert.deepEqual(corrupt.list(), []);
  assert.equal(corrupt.load('main'), null);
  assert.equal(corrupt.save('main', { x: 1, y: 2, z: 3 }), true);
  assert.deepEqual(corrupt.load('main'), { x: 1, y: 2, z: 3 });
});

test('ProfileManager ignores invalid entries read from disk', () => {
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({
    good: { x: 1, y: 2, z: 3 },
    bad: { x: 'no', y: 2, z: 3 },
    worse: null,
  }));
  const pm = new ProfileManager(file);
  assert.deepEqual(pm.list(), ['good']);
  assert.deepEqual(pm.load('good'), { x: 1, y: 2, z: 3 });
  assert.equal(pm.load('bad'), null);
});
