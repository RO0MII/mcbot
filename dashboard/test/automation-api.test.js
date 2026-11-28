'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  automationApiResponse,
  makePayoutSender,
  payoutPublic,
} = require('../automation/api');

// ── Brief Step-1 assertions (verbatim) ─────────────────────────────────────

test('automationApiResponse rejects unknown actions and dangerous patches', () => {
  const ctx = { manager: { bots: new Map() }, payoutStore: {}, sendPay() {} };
  assert.equal(automationApiResponse('/api/bots/b_1/automation', 'POST', { patch: { boneSlot: 999 } }, ctx).code, 200);
  assert.equal(automationApiResponse('/api/payout', 'POST', { action: 'unknown' }, ctx).code, 400);
  assert.equal(automationApiResponse('/api/aliases', 'PUT', { alias: '!quit', text: '!quit' }, ctx).code, 400);
  assert.equal(automationApiResponse('/api/bots/b_1/discord', 'GET', {}, ctx).code, 200);
});

// ── Fixtures ───────────────────────────────────────────────────────────────

function fakeBot(id, overrides = {}) {
  return Object.assign({
    id,
    name: id,
    status: 'offline',
    _automation: {},
    chats: [],
    updateConfig(patch) {
      if (patch && patch.automation) {
        this._automation = Object.assign({}, this._automation, patch.automation);
      }
    },
    public() { return { id: this.id, name: this.name, status: this.status }; },
    _syncAutomation() { this.syncedCount = (this.syncedCount || 0) + 1; },
    sendChat(text) { this.chats.push(text); },
  }, overrides);
}

function fakeStore(overrides = {}) {
  return Object.assign({
    payoutBotId: null,
    balance: 0,
    payoutAmount: '50M',
    totalPaid: 0,
    discord: { token: '', guildId: '', channelId: '', enabled: false },
    perBotDiscord: {},
    claims: [],
  }, overrides);
}

function fakeAliases(initial = {}) {
  const state = Object.assign({}, initial);
  return {
    state,
    list() { return Object.keys(state).sort().map((shortcut) => ({ shortcut, command: state[shortcut] })); },
    add(shortcut, command) { state[shortcut] = command; return true; },
    delete(shortcut) {
      if (!Object.prototype.hasOwnProperty.call(state, shortcut)) return false;
      delete state[shortcut];
      return true;
    },
    reload() { return this.list(); },
  };
}

function fakeScripts(items = []) {
  const manager = {
    items,
    running: false,
    list() { return manager.items.slice(); },
    register(body) {
      if (!body || body.type !== 'interval') return null;
      const id = 's_1';
      manager.items.push({ id, type: 'interval' });
      return id;
    },
    enable(id) { return manager.items.some((s) => s.id === id); },
    disable(id) { return manager.items.some((s) => s.id === id); },
    delete(id) {
      const before = manager.items.length;
      manager.items = manager.items.filter((s) => s.id !== id);
      return manager.items.length !== before;
    },
    reload() { return manager.list(); },
    start() { manager.running = true; return true; },
    stop() { manager.running = false; return true; },
  };
  return manager;
}

// ── Automation ─────────────────────────────────────────────────────────────

test('automation GET returns canonical defaults for an existing bot', () => {
  const bot = fakeBot('b_1');
  const ctx = { manager: { bots: new Map([['b_1', bot]]) } };
  const res = automationApiResponse('/api/bots/b_1/automation', 'GET', {}, ctx);
  assert.equal(res.code, 200);
  assert.equal(res.payload.automation.boneSlot, 13);
  assert.equal(res.payload.automation.boneCollector, false);
});

test('automation POST clamps numbers, saves, syncs and broadcasts', () => {
  const bot = fakeBot('b_1');
  const events = [];
  let saves = 0;
  const ctx = {
    manager: { bots: new Map([['b_1', bot]]) },
    save() { saves += 1; },
    broadcast(type, payload) { events.push([type, payload]); },
  };
  const res = automationApiResponse(
    '/api/bots/b_1/automation',
    'POST',
    { automation: { boneSlot: 999, mineRadius: 0 } },
    ctx,
  );
  assert.equal(res.code, 200);
  assert.equal(bot._automation.boneSlot, 53);
  assert.equal(bot._automation.mineRadius, 1);
  assert.equal(saves, 1);
  assert.equal(bot.syncedCount, 1);
  assert.equal(events[0][0], 'automation');
  assert.equal(events[0][1].automation.boneSlot, 53);
});

test('automation POST accepts the patch object directly and rejects protected keys', () => {
  const bot = fakeBot('b_1');
  const ctx = { manager: { bots: new Map([['b_1', bot]]) } };
  assert.equal(
    automationApiResponse('/api/bots/b_1/automation', 'POST', { boneCollector: true }, ctx).code,
    200,
  );
  assert.equal(bot._automation.boneCollector, true);
  const rejected = automationApiResponse('/api/bots/b_1/automation', 'POST', { host: 'evil' }, ctx);
  assert.equal(rejected.code, 400);
  assert.match(rejected.payload.error, /host/);
});

test('automation POST on a missing bot still accepts a valid patch', () => {
  const ctx = { manager: { bots: new Map() } };
  const res = automationApiResponse('/api/bots/gone/automation', 'POST', { boneSlot: 2 }, ctx);
  assert.equal(res.code, 200);
  assert.equal(res.payload.automation.boneSlot, 2);
});

test('automation GET on a missing bot is a 404', () => {
  const ctx = { manager: { bots: new Map() } };
  assert.equal(automationApiResponse('/api/bots/gone/automation', 'GET', {}, ctx).code, 404);
});

// ── Scripts ────────────────────────────────────────────────────────────────

test('scripts GET lists and POST registers through the shared per-bot manager', () => {
  const scripts = fakeScripts([{ id: 's_0', type: 'interval' }]);
  const bot = fakeBot('b_1', { _automationModules: { scripts } });
  const events = [];
  const ctx = {
    manager: { bots: new Map([['b_1', bot]]) },
    broadcast(type, payload) { events.push([type, payload]); },
  };

  const list = automationApiResponse('/api/bots/b_1/scripts', 'GET', {}, ctx);
  assert.equal(list.code, 200);
  assert.equal(list.payload.scripts.length, 1);

  const added = automationApiResponse(
    '/api/bots/b_1/scripts',
    'POST',
    { type: 'interval', interval: 5000, action: { type: 'chat', value: 'hi' } },
    ctx,
  );
  assert.equal(added.code, 200);
  assert.equal(added.payload.id, 's_1');
  assert.equal(events[0][0], 'script');
});

test('scripts actions enable, disable, delete, reload, start and stop', () => {
  const scripts = fakeScripts([{ id: 's_1', type: 'interval' }]);
  const bot = fakeBot('b_1', { _automationModules: { scripts } });
  const ctx = { manager: { bots: new Map([['b_1', bot]]) } };

  for (const action of ['enable', 'disable']) {
    const res = automationApiResponse(`/api/bots/b_1/scripts/${action}`, 'POST', { id: 's_1' }, ctx);
    assert.equal(res.code, 200, action);
  }
  const reload = automationApiResponse('/api/bots/b_1/scripts/reload', 'POST', {}, ctx);
  assert.equal(reload.code, 200);
  const start = automationApiResponse('/api/bots/b_1/scripts/start', 'POST', {}, ctx);
  assert.equal(start.code, 200);
  assert.equal(scripts.running, true);
  const stop = automationApiResponse('/api/bots/b_1/scripts/stop', 'POST', {}, ctx);
  assert.equal(stop.code, 200);
  assert.equal(scripts.running, false);
  const del = automationApiResponse('/api/bots/b_1/scripts/delete', 'POST', { id: 's_1' }, ctx);
  assert.equal(del.code, 200);
  assert.equal(scripts.items.length, 0);
});

test('scripts actions reject unknown actions and missing scripts', () => {
  const scripts = fakeScripts([]);
  const bot = fakeBot('b_1', { _automationModules: { scripts } });
  const ctx = { manager: { bots: new Map([['b_1', bot]]) } };
  assert.equal(automationApiResponse('/api/bots/b_1/scripts/nope', 'POST', {}, ctx).code, 400);
  assert.equal(automationApiResponse('/api/bots/b_1/scripts/enable', 'POST', { id: 's_1' }, ctx).code, 404);
});

// ── Aliases ────────────────────────────────────────────────────────────────

test('aliases GET lists, PUT adds, deletes and reloads', () => {
  const aliases = fakeAliases({ '!b': '!bones' });
  const events = [];
  const ctx = { aliases, broadcast(type) { events.push(type); } };

  const list = automationApiResponse('/api/aliases', 'GET', {}, ctx);
  assert.equal(list.code, 200);
  assert.deepEqual(list.payload.aliases, [{ shortcut: '!b', command: '!bones' }]);

  const added = automationApiResponse('/api/aliases', 'PUT', { alias: '!c', text: '!click 15' }, ctx);
  assert.equal(added.code, 200);
  assert.equal(aliases.state['!c'], '!click 15');

  const removed = automationApiResponse('/api/aliases', 'PUT', { action: 'delete', alias: '!c' }, ctx);
  assert.equal(removed.code, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(aliases.state, '!c'), false);

  const reloaded = automationApiResponse('/api/aliases', 'PUT', { action: 'reload' }, ctx);
  assert.equal(reloaded.code, 200);
  assert.ok(events.length >= 3);
});

test('aliases reject dangerous targets and protected shortcuts', () => {
  const aliases = fakeAliases();
  const ctx = { aliases };
  for (const dangerous of ['!quit', '!setlogin x', '!linkdc', '!reload']) {
    assert.equal(
      automationApiResponse('/api/aliases', 'PUT', { alias: '!safe', text: dangerous }, ctx).code,
      400,
      dangerous,
    );
  }
  assert.equal(
    automationApiResponse('/api/aliases', 'PUT', { alias: '!linkdc', text: 'hello' }, ctx).code,
    400,
  );
});

// ── Payout state / update / link ───────────────────────────────────────────

test('payout GET masks the global and per-bot Discord tokens and includes claims', () => {
  const store = fakeStore({
    payoutBotId: 'b_1',
    balance: 500,
    totalPaid: 250,
    discord: { token: 'global-secret', guildId: 'g1', channelId: 'c1', enabled: true },
    perBotDiscord: { b_2: { token: '', guildId: 'g2', channelId: 'c2', enabled: false } },
    claims: [{ id: 'c_1', mcName: 'Alice', amount: 50, status: 'paid' }],
  });
  const bot = fakeBot('b_1', { _automation: { authMode: 'microsoft' } });
  const ctx = { manager: { bots: new Map([['b_1', bot]]) }, payoutStore: store };
  const res = automationApiResponse('/api/payout', 'GET', {}, ctx);
  assert.equal(res.code, 200);
  assert.equal(res.payload.payout.discord.token, '********');
  assert.equal(res.payload.payout.perBotDiscord.b_2.token, '');
  assert.equal(res.payload.payout.authMode, 'microsoft');
  assert.equal(res.payload.payout.claims.length, 1);
  assert.equal(JSON.stringify(res.payload).includes('global-secret'), false);
});

test('payout update saves fields, keeps a masked token and applies authMode', () => {
  const store = fakeStore({
    payoutBotId: 'b_1',
    discord: { token: 'secret', guildId: 'g1', channelId: 'c1', enabled: true },
  });
  const bot = fakeBot('b_1');
  let saves = 0;
  const events = [];
  const ctx = {
    manager: { bots: new Map([['b_1', bot]]) },
    payoutStore: store,
    save() {},
    savePayout() { saves += 1; },
    broadcast(type) { events.push(type); },
  };
  const res = automationApiResponse('/api/payout', 'POST', {
    action: 'update',
    balance: 900,
    totalPaid: 100,
    payoutAmount: '25M',
    authMode: 'microsoft',
    discord: { token: '********', guildId: 'g2', enabled: false },
  }, ctx);
  assert.equal(res.code, 200);
  assert.equal(store.balance, 900);
  assert.equal(store.totalPaid, 100);
  assert.equal(store.payoutAmount, '25M');
  assert.equal(store.discord.token, 'secret');
  assert.equal(store.discord.guildId, 'g2');
  assert.equal(store.discord.enabled, false);
  assert.equal(bot._automation.authMode, 'microsoft');
  assert.equal(saves, 1);
  assert.ok(events.includes('payout'));
});

test('payout update rejects an invalid amount and authMode', () => {
  const store = fakeStore();
  const ctx = { manager: { bots: new Map() }, payoutStore: store };
  assert.equal(
    automationApiResponse('/api/payout', 'POST', { action: 'update', payoutAmount: 'bogus' }, ctx).code,
    400,
  );
  assert.equal(
    automationApiResponse('/api/payout', 'POST', { action: 'update', authMode: 'hacked' }, ctx).code,
    400,
  );
});

test('payout update validates every field before mutating the store', () => {
  const store = fakeStore({ payoutBotId: 'b_1', balance: 5, totalPaid: 7, payoutAmount: '50M' });
  const bot = fakeBot('b_1');
  const ctx = { manager: { bots: new Map([['b_1', bot]]) }, payoutStore: store };

  const badAmount = automationApiResponse('/api/payout', 'POST', {
    action: 'update',
    payoutBotId: 'b_2',
    balance: 99,
    totalPaid: 99,
    payoutAmount: 'bogus',
  }, ctx);
  assert.equal(badAmount.code, 400);
  assert.equal(store.payoutBotId, 'b_1');
  assert.equal(store.balance, 5);
  assert.equal(store.totalPaid, 7);
  assert.equal(store.payoutAmount, '50M');

  const badMode = automationApiResponse('/api/payout', 'POST', {
    action: 'update',
    payoutBotId: 'b_2',
    authMode: 'hacked',
  }, ctx);
  assert.equal(badMode.code, 400);
  assert.equal(store.payoutBotId, 'b_1');
  assert.notEqual(store.authMode, 'hacked');
  assert.notEqual(bot._automation.authMode, 'hacked');
});

test('payout link updates the global Discord config and restarts the bridge', () => {
  const store = fakeStore({ discord: { token: '', guildId: '', channelId: '', enabled: false } });
  const restarts = [];
  let saves = 0;
  const ctx = {
    manager: { bots: new Map() },
    payoutStore: store,
    restartDiscord(kind) { restarts.push(kind); },
    savePayout() { saves += 1; },
  };
  const res = automationApiResponse('/api/payout', 'POST', {
    action: 'link',
    token: 'new-secret',
    guildId: 'g1',
    channelId: 'c1',
    enabled: true,
  }, ctx);
  assert.equal(res.code, 200);
  assert.equal(store.discord.token, 'new-secret');
  assert.equal(res.payload.discord.token, '********');
  assert.deepEqual(restarts, [null]);
  assert.equal(saves, 1);
});

test('payout link cannot enable without a token', () => {
  const store = fakeStore();
  const ctx = { manager: { bots: new Map() }, payoutStore: store };
  assert.equal(
    automationApiResponse('/api/payout', 'POST', { action: 'link', enabled: true, token: '' }, ctx).code,
    400,
  );
});

// ── Payout pay ─────────────────────────────────────────────────────────────

test('payout pay online sends once through the injected sendPay and credits exactly once', () => {
  const store = fakeStore({ payoutBotId: 'b_1', balance: 100000000, totalPaid: 10 });
  const bot = fakeBot('b_1', { status: 'online' });
  const manager = { bots: new Map([['b_1', bot]]) };
  const sends = [];
  const ctx = {
    manager,
    payoutStore: store,
    sendPay(name, amount) { sends.push([name, amount]); return true; },
    savePayout() {},
  };
  const res = automationApiResponse('/api/payout', 'POST', {
    action: 'pay', mcName: 'Alice', amount: '50M',
  }, ctx);
  assert.equal(res.code, 200);
  assert.equal(res.payload.paid, true);
  assert.deepEqual(sends, [['Alice', 50000000]]);
  assert.equal(store.balance, 50000000);
  assert.equal(store.totalPaid, 50000010);
  assert.equal(store.claims.length, 0);
});

test('payout pay uses the designated payer bot and formats the game command', () => {
  const store = fakeStore({ payoutBotId: 'b_1', balance: 100000000 });
  const payer = fakeBot('b_1', { status: 'online' });
  const other = fakeBot('b_2', { status: 'online' });
  const manager = { bots: new Map([['b_1', payer], ['b_2', other]]) };
  const sendPay = makePayoutSender({ getManager: () => manager, getStore: () => store });
  const res = automationApiResponse('/api/payout', 'POST', {
    action: 'pay', mcName: 'Alice', amount: 50000000,
  }, { manager, payoutStore: store, sendPay });
  assert.equal(res.code, 200);
  assert.deepEqual(payer.chats, ['/pay Alice 50M']);
  assert.deepEqual(other.chats, []);
});

test('payout pay queues when the payer is offline', () => {
  const store = fakeStore({ payoutBotId: 'b_1', balance: 100 });
  const bot = fakeBot('b_1', { status: 'offline' });
  let saves = 0;
  const ctx = {
    manager: { bots: new Map([['b_1', bot]]) },
    payoutStore: store,
    sendPay() { throw new Error('must not send while offline'); },
    savePayout() { saves += 1; },
  };
  const res = automationApiResponse('/api/payout', 'POST', {
    action: 'pay', mcName: 'Bob', amount: '10',
  }, ctx);
  assert.equal(res.code, 202);
  assert.equal(res.payload.queued, true);
  assert.equal(store.claims.length, 1);
  assert.equal(store.claims[0].status, 'queued');
  assert.equal(store.balance, 100);
  assert.equal(saves, 1);
});

test('payout pay queues on a send failure instead of crediting', () => {
  const store = fakeStore({ payoutBotId: 'b_1', balance: 100 });
  const bot = fakeBot('b_1', { status: 'online' });
  const ctx = {
    manager: { bots: new Map([['b_1', bot]]) },
    payoutStore: store,
    sendPay() { return false; },
    savePayout() {},
  };
  const res = automationApiResponse('/api/payout', 'POST', {
    action: 'pay', mcName: 'Cara', amount: '10',
  }, ctx);
  assert.equal(res.code, 202);
  assert.equal(res.payload.queued, true);
  assert.equal(store.claims.length, 1);
  assert.equal(store.claims[0].status, 'queued');
  assert.equal(store.balance, 100);
  assert.equal(store.totalPaid, 0);
});

test('payout pay rejects an insufficient balance before sending', () => {
  const store = fakeStore({ payoutBotId: 'b_1', balance: 10 });
  const bot = fakeBot('b_1', { status: 'online' });
  let sends = 0;
  const ctx = {
    manager: { bots: new Map([['b_1', bot]]) },
    payoutStore: store,
    sendPay() { sends += 1; return true; },
  };
  const res = automationApiResponse('/api/payout', 'POST', {
    action: 'pay', mcName: 'Alice', amount: 50,
  }, ctx);
  assert.equal(res.code, 400);
  assert.equal(res.payload.error, 'Insufficient balance.');
  assert.equal(sends, 0);
  assert.equal(store.balance, 10);
  assert.equal(store.claims.length, 0);
});

test('payout pay refuses a second payment while a claim is pending', () => {
  const pending = { id: 'c_pending', mcName: 'Alice', mcUsername: 'Alice', amount: 10, status: 'queued' };
  const store = fakeStore({ payoutBotId: 'b_1', balance: 100, claims: [pending] });
  const bot = fakeBot('b_1', { status: 'online' });
  let sends = 0;
  const ctx = {
    manager: { bots: new Map([['b_1', bot]]) },
    payoutStore: store,
    sendPay() { sends += 1; return true; },
  };
  const res = automationApiResponse('/api/payout', 'POST', {
    action: 'pay', mcName: 'alice', amount: 5,
  }, ctx);
  assert.equal(res.code, 409);
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.error, 'pending-claim');
  assert.equal(res.payload.claim.id, 'c_pending');
  assert.equal(sends, 0);
  assert.equal(store.claims.length, 1);
  assert.equal(store.claims[0].status, 'queued');
  assert.equal(store.balance, 100);
});

test('payout pay rejects invalid names and amounts', () => {
  const store = fakeStore({ payoutBotId: 'b_1' });
  const ctx = { manager: { bots: new Map() }, payoutStore: store, sendPay() {} };
  assert.equal(
    automationApiResponse('/api/payout', 'POST', { action: 'pay', mcName: '', amount: 5 }, ctx).code,
    400,
  );
  assert.equal(
    automationApiResponse('/api/payout', 'POST', { action: 'pay', mcName: 'Alice', amount: -1 }, ctx).code,
    400,
  );
});

// ── Per-bot Discord ────────────────────────────────────────────────────────

test('per-bot discord GET returns masked defaults for a missing bot', () => {
  const ctx = { manager: { bots: new Map() }, payoutStore: fakeStore() };
  const res = automationApiResponse('/api/bots/b_404/discord', 'GET', {}, ctx);
  assert.equal(res.code, 200);
  assert.deepEqual(res.payload.discord, { token: '', guildId: '', channelId: '', enabled: false });
});

test('per-bot discord never falls back to the global payout token', () => {
  const store = fakeStore({
    discord: { token: 'global-secret', guildId: 'g', channelId: 'c', enabled: true },
  });
  const ctx = { manager: { bots: new Map() }, payoutStore: store };
  const res = automationApiResponse('/api/bots/b_1/discord', 'GET', {}, ctx);
  assert.equal(res.payload.discord.token, '');
});

test('per-bot discord POST updates config, masks the token and restarts the bot bridge', () => {
  const store = fakeStore();
  const bot = fakeBot('b_1');
  const restarts = [];
  let saves = 0;
  const events = [];
  const ctx = {
    manager: { bots: new Map([['b_1', bot]]) },
    payoutStore: store,
    restartDiscord(botId) { restarts.push(botId); },
    savePayout() { saves += 1; },
    broadcast(type) { events.push(type); },
  };
  const res = automationApiResponse('/api/bots/b_1/discord', 'POST', {
    token: 'bot-secret', guildId: 'g1', channelId: 'c1', enabled: true,
  }, ctx);
  assert.equal(res.code, 200);
  assert.deepEqual(store.perBotDiscord.b_1, {
    token: 'bot-secret', guildId: 'g1', channelId: 'c1', enabled: true,
  });
  assert.equal(res.payload.discord.token, '********');
  assert.deepEqual(restarts, ['b_1']);
  assert.equal(saves, 1);
  assert.ok(events.includes('discord'));
  assert.equal(JSON.stringify(res.payload).includes('bot-secret'), false);
});

test('per-bot discord POST requires a bot and a token to enable', () => {
  const store = fakeStore();
  const ctx = { manager: { bots: new Map() }, payoutStore: store };
  assert.equal(
    automationApiResponse('/api/bots/missing/discord', 'POST', { token: 'x' }, ctx).code,
    404,
  );
  const bot = fakeBot('b_1');
  const withBot = { manager: { bots: new Map([['b_1', bot]]) }, payoutStore: store };
  assert.equal(
    automationApiResponse('/api/bots/b_1/discord', 'POST', { enabled: true, token: '' }, withBot).code,
    400,
  );
});

// ── Payout sender ──────────────────────────────────────────────────────────

test('makePayoutSender returns true only after the designated payer sends /pay', () => {
  const store = fakeStore({ payoutBotId: 'b_1' });
  const payer = fakeBot('b_1', { status: 'online' });
  const other = fakeBot('b_2', { status: 'online' });
  const manager = { bots: new Map([['b_1', payer], ['b_2', other]]) };
  const sendPay = makePayoutSender({ getManager: () => manager, getStore: () => store });

  assert.equal(sendPay('Bob', 1500, { amount: 1500 }), true);
  assert.deepEqual(payer.chats, ['/pay Bob 1.5K']);
  assert.deepEqual(other.chats, []);

  payer.status = 'offline';
  assert.equal(sendPay('Bob', 1500, { amount: 1500 }), false);

  payer.status = 'online';
  store.payoutBotId = null;
  assert.equal(sendPay('Bob', 1500, { amount: 1500 }), false);

  store.payoutBotId = 'missing';
  assert.equal(sendPay('Bob', 1500, { amount: 1500 }), false);
});

// ── Routing / masking helpers ──────────────────────────────────────────────

test('unknown automation routes and methods return 404', () => {
  const ctx = { manager: { bots: new Map() }, payoutStore: fakeStore() };
  assert.equal(automationApiResponse('/api/nope', 'GET', {}, ctx).code, 404);
  assert.equal(automationApiResponse('/api/payout', 'DELETE', {}, ctx).code, 404);
});

test('payoutPublic returns defaults without a store', () => {
  const state = payoutPublic(null, {});
  assert.equal(state.balance, 0);
  assert.equal(state.payoutAmount, '50M');
  assert.deepEqual(state.claims, []);
  assert.deepEqual(state.discord, { token: '', guildId: '', channelId: '', enabled: false });
});
