'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '../public');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');

test('UI declares every new view and action', () => {
  for (const v of ['automation', 'scripts', 'payout']) assert.match(html, new RegExp(`data-view="${v}"`));
  for (const a of ['automation-toggle', 'automation-save', 'script-add', 'payout-update', 'discord-link']) {
    assert.match(app, new RegExp(`'${a}'|"${a}"`));
  }
});

test('UI declares deploy fields, grouped rendering and disruption toasts', () => {
  for (const s of ['authMode', 'botWebhook', 'groupIds', 'running', 'sorted']) assert.match(app, new RegExp(s));
  for (const q of ['!bones', '!invclean', '!stats', '!gui', '!click', '!shift', '!close']) {
    assert.match(app, new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  for (const e of ['kick', 'disconnect', 'death', 'crash']) assert.match(app, new RegExp(e));
  for (const t of ['automation', 'script', 'payout', 'disruption']) assert.match(app, new RegExp(`'${t}'|"${t}"`));
});

test('UI renders payout after load and uses CSP-safe forms', () => {
  assert.doesNotMatch(app, /onsubmit=/);
  assert.match(app, /function patchPayout\(\)[\s\S]*?payoutBodyHtml\(state\.payout\)/);
});
