'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const automation = require('../automation');
const {
  AUTOMATION_DEFAULTS,
  normalizeAutomation,
  automationPublic,
  normalizeAutomationPatch,
  isAllowedScriptAction,
  isProtectedAutomationRoute,
} = automation;

const CANONICAL_KEYS = [
  'authMode', 'boneChest', 'boneCollector', 'boneDelayMs', 'boneSlot',
  'boneSpawner', 'botWebhook', 'guiManager', 'inventoryCleaner', 'mineAndSell',
  'mineBlock', 'mineRadius', 'scriptsEnabled', 'tpKillMode', 'tpKillTarget',
  'tpKiller',
];

test('automation index re-exports config.js only', () => {
  assert.equal(automation, require('../automation/config'));
  assert.deepEqual(Object.keys(automation).sort(), [
    'AUTOMATION_DEFAULTS',
    'automationPublic',
    'isAllowedScriptAction',
    'isProtectedAutomationRoute',
    'normalizeAutomation',
    'normalizeAutomationPatch',
  ]);
});

test('AUTOMATION_DEFAULTS is frozen with every canonical key and default off', () => {
  assert.ok(Object.isFrozen(AUTOMATION_DEFAULTS));
  assert.deepEqual(Object.keys(AUTOMATION_DEFAULTS).sort(), CANONICAL_KEYS);
  for (const key of ['boneCollector', 'mineAndSell', 'inventoryCleaner', 'tpKiller', 'guiManager', 'scriptsEnabled']) {
    assert.equal(AUTOMATION_DEFAULTS[key], false, key);
  }
  assert.equal(AUTOMATION_DEFAULTS.boneSpawner, null);
  assert.equal(AUTOMATION_DEFAULTS.boneChest, null);
  assert.equal(AUTOMATION_DEFAULTS.boneSlot, 13);
  assert.equal(AUTOMATION_DEFAULTS.boneDelayMs, 30000);
  assert.equal(AUTOMATION_DEFAULTS.mineBlock, 'stone');
  assert.equal(AUTOMATION_DEFAULTS.mineRadius, 12);
  assert.equal(AUTOMATION_DEFAULTS.tpKillTarget, '');
  assert.equal(AUTOMATION_DEFAULTS.tpKillMode, 'off');
  assert.equal(AUTOMATION_DEFAULTS.authMode, 'offline');
  assert.equal(AUTOMATION_DEFAULTS.botWebhook, '');
});

test('normalizeAutomation fills defaults and clamps values', () => {
  const c = normalizeAutomation({
    boneSlot: 99, boneDelayMs: 1, mineRadius: 999, tpKillMode: 'nonsense',
  });
  assert.equal(c.boneCollector, false);
  assert.equal(c.boneSlot, 53);
  assert.equal(c.boneDelayMs, 1000);
  assert.equal(c.mineRadius, 64);
  assert.equal(c.mineBlock, 'stone');
  assert.equal(c.tpKillMode, 'off');
});

test('normalizeAutomation always returns a fully populated config', () => {
  for (const raw of [undefined, null, {}, [], 'nope', 42]) {
    const c = normalizeAutomation(raw);
    assert.deepEqual(Object.keys(c).sort(), CANONICAL_KEYS);
    assert.deepEqual(c, AUTOMATION_DEFAULTS);
  }
  assert.deepEqual(normalizeAutomation(), AUTOMATION_DEFAULTS);
});

test('normalizeAutomation clamps numbers, enums and coords', () => {
  const c = normalizeAutomation({
    boneCollector: true,
    mineAndSell: 'true',
    inventoryCleaner: 1,
    boneSpawner: { x: 1, y: '2', z: 3 },
    boneChest: { x: 'nope', y: 2, z: 3 },
    boneSlot: -5,
    boneDelayMs: 999999,
    mineBlock: '  DIAMOND_ORE ',
    mineRadius: 0,
    tpKillTarget: '  Steve  ',
    tpKillMode: 'SEND',
    authMode: 'Microsoft',
    botWebhook: ' https://discord.com/api/webhooks/x ',
  });
  assert.equal(c.boneCollector, true);
  assert.equal(c.mineAndSell, true);
  assert.equal(c.inventoryCleaner, true);
  assert.deepEqual(c.boneSpawner, { x: 1, y: 2, z: 3 });
  assert.equal(c.boneChest, null);
  assert.equal(c.boneSlot, 0);
  assert.equal(c.boneDelayMs, 300000);
  assert.equal(c.mineBlock, 'diamond_ore');
  assert.equal(c.mineRadius, 1);
  assert.equal(c.tpKillTarget, 'Steve');
  assert.equal(c.tpKillMode, 'send');
  assert.equal(c.authMode, 'microsoft');
  assert.equal(c.botWebhook, 'https://discord.com/api/webhooks/x');
});

test('normalizeAutomation rejects non-boolean truthiness for module switches', () => {
  const c = normalizeAutomation({ boneCollector: 'yes', mineAndSell: {}, guiManager: [] });
  assert.equal(c.boneCollector, false);
  assert.equal(c.mineAndSell, false);
  assert.equal(c.guiManager, false);
});

test('automationPublic returns an independent UI-safe copy', () => {
  const cfg = normalizeAutomation({ boneSpawner: { x: 1, y: 2, z: 3 }, tpKillTarget: 'Alex' });
  const pub = automationPublic(cfg);
  assert.deepEqual(pub, cfg);
  assert.notEqual(pub, cfg);
  assert.notEqual(pub.boneSpawner, cfg.boneSpawner);
  pub.boneSpawner.x = 99;
  assert.equal(cfg.boneSpawner.x, 1);
  assert.deepEqual(Object.keys(pub).sort(), CANONICAL_KEYS);
});

test('normalizeAutomationPatch keeps only provided keys and clamps them', () => {
  const r = normalizeAutomationPatch({ boneSlot: 999, mineRadius: 0, tpKillMode: 'send', unknown: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.error, null);
  assert.deepEqual(r.patch, { boneSlot: 53, mineRadius: 1, tpKillMode: 'send' });
  assert.equal('boneCollector' in r.patch, false);
  assert.equal('unknown' in r.patch, false);
});

test('normalizeAutomationPatch rejects non-objects and connection/identity fields', () => {
  for (const bad of [undefined, null, 'x', 7, []]) {
    const r = normalizeAutomationPatch(bad);
    assert.equal(r.ok, false);
    assert.equal(typeof r.error, 'string');
  }
  for (const key of ['host', 'port', 'password', 'version', 'groupIds', 'name', 'id']) {
    const r = normalizeAutomationPatch({ [key]: 'x' });
    assert.equal(r.ok, false, key);
    assert.match(r.error, new RegExp(key));
  }
});

test('isAllowedScriptAction blocks dangerous meta commands', () => {
  for (const s of ['!quit', '!setlogin x', '!linkdc', '!reload']) {
    assert.equal(isAllowedScriptAction(s), false, s);
  }
  assert.equal(isAllowedScriptAction('Hi'), true);
  assert.equal(isAllowedScriptAction('/balance'), true);
  assert.equal(isAllowedScriptAction('!bones'), true);
});

test('isAllowedScriptAction blocks case and argument variants, not prefixes', () => {
  assert.equal(isAllowedScriptAction('  !Quit now '), false);
  assert.equal(isAllowedScriptAction('!SETLOGIN Bob pass'), false);
  assert.equal(isAllowedScriptAction('!reload;'), false);
  assert.equal(isAllowedScriptAction('!reloaded'), true);
  assert.equal(isAllowedScriptAction('!linkdcx'), true);
  assert.equal(isAllowedScriptAction(''), true);
  assert.equal(isAllowedScriptAction(null), false);
});

test('isProtectedAutomationRoute covers every new API family', () => {
  for (const p of [
    '/api/bots/b_1/automation', '/api/bots/b_1/scripts',
    '/api/bots/b_1/discord', '/api/aliases', '/api/payout', '/api/discord',
  ]) assert.equal(isProtectedAutomationRoute(p), true, p);
  assert.equal(isProtectedAutomationRoute('/api/health'), false);
});

test('isProtectedAutomationRoute covers subpaths and query strings only', () => {
  for (const p of [
    '/api/payout/events', '/api/payout/events?since=1', '/api/aliases/',
    '/api/bots/b_1/scripts/0/toggle', '/api/bots/b_1/discord/link',
    '/api/bots/b_1/automation?x=1',
  ]) assert.equal(isProtectedAutomationRoute(p), true, p);
  for (const p of [
    '/api/payouts', '/api/aliasesx', '/api/discordian', '/api/bots/b_1/terminal',
    '/api/bots/b_1/automations', '/api/automation', '/', '',
  ]) assert.equal(isProtectedAutomationRoute(p), false, p);
});
