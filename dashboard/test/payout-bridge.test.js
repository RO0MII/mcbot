'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildSetupEmbed,
  claimModalFields,
  PayoutBridge,
} = require('../payout-bridge');

// ── Brief Step-1 assertions ─────────────────────────────────────────────────

test('claimModalFields includes verify and claim custom ids', () => {
  assert.deepEqual(claimModalFields(), ['banana_verify', 'banana_claim_modal']);
});

test('buildSetupEmbed shows payout amount', () => {
  const e = buildSetupEmbed({ balance: 1000, payoutAmount: '50M' });
  assert.match(e.description, /1000/);
  assert.match(e.description, /50M/);
});

// ── Pure embed / modal helpers ──────────────────────────────────────────────

test('buildSetupEmbed is a plain object with balance, amount and remaining slots', () => {
  const e = buildSetupEmbed({ balance: 1000, payoutAmount: '50' });
  assert.equal(typeof e, 'object');
  assert.equal(typeof e.description, 'string');
  assert.ok(Array.isArray(e.fields));
  assert.match(e.description, /1000/);
  assert.match(e.description, /`50`/);
  assert.match(e.description, /Remaining Slots.*`20`/);
  const slots = e.fields.find((field) => /Remaining Slots/.test(field.name));
  assert.equal(slots.value, '`20`');
  assert.match(e.fields.find((field) => /Status/.test(field.name)).value, /Available/);
});

test('buildSetupEmbed degrades safely without a configured amount', () => {
  const e = buildSetupEmbed({ balance: 1000, payoutAmount: 'nope' });
  assert.match(e.description, /1000/);
  assert.match(e.description, /Not configured/);
  assert.match(e.description, /Remaining Slots.*`0`/);
  assert.match(e.fields.find((field) => /Status/.test(field.name)).value, /Depleted/);
});

test('buildSetupEmbed formats numeric payout amounts with K/M/B', () => {
  const e = buildSetupEmbed({ balance: 100000000, payoutAmount: '50000000' });
  assert.match(e.description, /50M/);
  const smaller = buildSetupEmbed({ balance: 10000, payoutAmount: '1.5k' });
  assert.match(smaller.description, /1\.5K/);
  assert.match(smaller.description, /Remaining Slots.*`6`/);
});

test('buildSetupEmbed tolerates a missing store and string balance', () => {
  const empty = buildSetupEmbed();
  assert.match(empty.description, /`0`/);
  assert.match(empty.description, /Not configured/);
  const stringy = buildSetupEmbed({ balance: '1000', payoutAmount: '50' });
  assert.match(stringy.description, /Remaining Slots.*`20`/);
});

// ── Fake Discord objects ────────────────────────────────────────────────────

function fakeClient() {
  const handlers = new Map();
  return {
    user: { id: 'payout-bot-user' },
    handlers,
    on(event, fn) {
      const list = handlers.get(event) || [];
      list.push(fn);
      handlers.set(event, list);
    },
    once(event, fn) {
      const list = handlers.get(event) || [];
      list.push(fn);
      handlers.set(event, list);
    },
    off(event, fn) {
      const list = handlers.get(event) || [];
      handlers.set(event, list.filter((entry) => entry !== fn));
    },
  };
}

function makeStore(overrides = {}) {
  return {
    payoutBotId: 'payout_bot',
    balance: 100000000,
    payoutAmount: '50M',
    totalPaid: 0,
    discord: { token: '', guildId: '', channelId: '', enabled: false },
    perBotDiscord: {},
    claims: [],
    ...overrides,
  };
}

function adminPermissions() {
  return { has: (flag) => flag === 8n || flag === 8 || flag === 'Administrator' };
}

function noPermissions() {
  return { has: () => false };
}

function baseInteraction(overrides = {}) {
  const interaction = {
    user: { id: 'discord-1', username: 'user', tag: 'user#0001' },
    memberPermissions: null,
    replied: false,
    deferred: false,
    replies: [],
    edits: [],
    modals: [],
    isRepliable: () => true,
    isChatInputCommand: () => false,
    isButton: () => false,
    isModalSubmit: () => false,
    async reply(payload) {
      this.replied = true;
      this.replies.push(payload);
      return payload;
    },
    async deferReply(payload) {
      this.deferred = true;
      this.deferPayload = payload;
      return payload;
    },
    async editReply(payload) {
      this.edits.push(payload);
      return payload;
    },
    async showModal(modal) {
      this.modals.push(modal);
      return modal;
    },
  };
  return Object.assign(interaction, overrides);
}

function commandInteraction(sent, permissions = adminPermissions()) {
  return baseInteraction({
    isChatInputCommand: () => true,
    commandName: 'setup-panel',
    memberPermissions: permissions,
    channel: {
      async send(payload) {
        sent.push(payload);
        return payload;
      },
    },
  });
}

function verifyInteraction(overrides = {}) {
  return baseInteraction({
    isButton: () => true,
    customId: 'banana_verify',
    ...overrides,
  });
}

function modalInteraction(mcName, overrides = {}) {
  return baseInteraction({
    isModalSubmit: () => true,
    customId: 'banana_claim_modal',
    fields: {
      getTextInputValue(id) {
        return id === 'mc_username' ? mcName : '';
      },
    },
    ...overrides,
  });
}

function startBridge(store, sendPay, options) {
  const client = fakeClient();
  const bridge = new PayoutBridge(options);
  bridge.start(client, store, sendPay);
  return { bridge, client };
}

function assertQueuedGuidance(content) {
  assert.match(content, /stays queued/i);
  assert.match(content, /when the payout bot is available/i);
  assert.match(content, /do not submit another claim/i);
}

// ── start / stop ────────────────────────────────────────────────────────────

test('start attaches one interactionCreate listener and stop removes it', () => {
  const client = fakeClient();
  let destroyed = false;
  client.destroy = () => { destroyed = true; };
  const bridge = new PayoutBridge();

  bridge.start(client, makeStore(), () => true);
  assert.equal(client.handlers.get('interactionCreate').length, 1);

  bridge.stop();
  assert.equal(client.handlers.get('interactionCreate').length, 0);
  assert.equal(destroyed, false, 'an injected client is never destroyed');

  bridge.stop();
  assert.equal(client.handlers.get('interactionCreate').length, 0);
});

test('start validates its injected dependencies', () => {
  const bridge = new PayoutBridge();
  assert.throws(() => bridge.start(null, makeStore(), () => true), TypeError);
  assert.throws(() => bridge.start(fakeClient(), makeStore(), null), TypeError);
});

test('registerSlashCommand skips lazily when token or guild is missing', async () => {
  const bridge = new PayoutBridge();
  bridge.client = { user: { id: 'payout-bot-user' } };
  bridge.store = makeStore();
  assert.equal(await bridge.registerSlashCommand(), false);
});

// ── /setup-panel ────────────────────────────────────────────────────────────

test('/setup-panel requires administrator permission', async () => {
  const sent = [];
  const { bridge } = startBridge(makeStore(), () => true);
  const interaction = commandInteraction(sent, noPermissions());

  await bridge.handleInteraction(interaction);

  assert.equal(sent.length, 0);
  assert.equal(interaction.replies.length, 1);
  assert.equal(interaction.replies[0].ephemeral, true);
  assert.match(interaction.replies[0].content, /Administrator/i);
});

test('/setup-panel sends the panel embed and verify button to the channel', async () => {
  const sent = [];
  const { bridge } = startBridge(makeStore(), () => true);
  const interaction = commandInteraction(sent);

  await bridge.handleInteraction(interaction);

  assert.equal(sent.length, 1);
  assert.match(sent[0].embeds[0].description, /1000/);
  assert.match(sent[0].embeds[0].description, /50M/);
  const row = sent[0].components[0];
  assert.equal(row.type, 1);
  assert.equal(row.components[0].custom_id, 'banana_verify');
  assert.equal(row.components[0].type, 2);

  assert.equal(interaction.replies[0].ephemeral, true);
  assert.match(interaction.replies[0].content, /sent/i);
});

test('/setup-panel reports a channel send failure without throwing', async () => {
  const { bridge } = startBridge(makeStore(), () => true);
  const interaction = commandInteraction([]);
  interaction.channel.send = async () => { throw new Error('missing permissions'); };

  await bridge.handleInteraction(interaction);

  assert.equal(interaction.replies.length, 1);
  assert.match(interaction.replies[0].content, /could not send/i);
});

// ── Verify button ───────────────────────────────────────────────────────────

test('verify rejects when the payout amount is not configured', async () => {
  const { bridge } = startBridge(makeStore({ payoutAmount: 'nope' }), () => true);
  const interaction = verifyInteraction();

  await bridge.handleInteraction(interaction);

  assert.equal(interaction.modals.length, 0);
  assert.match(interaction.replies[0].content, /not configured/i);
  assert.equal(interaction.replies[0].ephemeral, true);
});

test('verify rejects when the payout pool cannot cover one claim', async () => {
  const { bridge } = startBridge(makeStore({ balance: 49 }), () => true);
  const interaction = verifyInteraction();

  await bridge.handleInteraction(interaction);

  assert.equal(interaction.modals.length, 0);
  assert.match(interaction.replies[0].content, /empty|later/i);
});

test('verify rejects an active duplicate through createClaim', async () => {
  const store = makeStore({
    claims: [{ id: 'c1', discordId: 'discord-1', mcName: 'Alice', amount: 1, status: 'queued' }],
  });
  const { bridge } = startBridge(store, () => true);
  const interaction = verifyInteraction();

  await bridge.handleInteraction(interaction);

  assert.equal(interaction.modals.length, 0);
  assert.match(interaction.replies[0].content, /already claimed/i);
});

test('verify allows a user whose previous claim was paid or reverted', async () => {
  for (const status of ['paid', 'reverted']) {
    const store = makeStore({
      claims: [{ id: `c-${status}`, discordId: 'discord-1', mcName: 'Alice', amount: 1, status }],
    });
    const { bridge } = startBridge(store, () => true);
    const interaction = verifyInteraction();

    await bridge.handleInteraction(interaction);

    assert.equal(interaction.modals.length, 1, status);
  }
});

test('verify opens the real BananaMoney claim modal', async () => {
  const { bridge } = startBridge(makeStore(), () => true);
  const interaction = verifyInteraction();

  await bridge.handleInteraction(interaction);

  assert.equal(interaction.modals.length, 1);
  const modal = interaction.modals[0];
  assert.equal(modal.custom_id, 'banana_claim_modal');
  assert.equal(modal.title, 'BananaSMP Payout Claim');
  assert.equal(modal.components[0].components[0].custom_id, 'mc_username');
  assert.equal(modal.components[0].components[0].required, true);
});

// ── Claim modal submission ──────────────────────────────────────────────────

test('modal submit creates one claim and pays through the injected sendPay', async () => {
  const store = makeStore();
  const calls = [];
  const { bridge } = startBridge(store, (mcName, amount, claim) => {
    calls.push({ mcName, amount, claim });
    return true;
  });
  const interaction = modalInteraction('Alice');

  await bridge.handleInteraction(interaction);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].mcName, 'Alice');
  assert.equal(calls[0].amount, 50000000);
  assert.equal(store.claims.length, 1);
  assert.equal(store.claims[0].status, 'paid');
  assert.equal(store.claims[0].mcName, 'Alice');
  assert.equal(interaction.deferPayload.ephemeral, true);
  assert.match(interaction.edits[0].embeds[0].description, /Alice/);
  assert.match(interaction.edits[0].embeds[0].description, /50M/);
});

test('modal submit awaits a thenable sendPay without double-sending', async () => {
  const store = makeStore();
  let calls = 0;
  const { bridge } = startBridge(store, async () => {
    calls += 1;
    return true;
  });
  const interaction = modalInteraction('Bob');

  await bridge.handleInteraction(interaction);

  assert.equal(calls, 1);
  assert.equal(store.claims[0].status, 'paid');
});

test('modal submit keeps the claim queued when sendPay returns false', async () => {
  const store = makeStore();
  const { bridge } = startBridge(store, () => false);
  const interaction = modalInteraction('Alice');

  await bridge.handleInteraction(interaction);

  assert.equal(store.claims.length, 1);
  assert.equal(store.claims[0].status, 'queued');
  assert.equal(store.claims[0].lastError, 'send-failed');
  assertQueuedGuidance(interaction.edits[0].content);
});

test('modal submit keeps the claim queued when sendPay throws', async () => {
  const store = makeStore();
  const { bridge } = startBridge(store, () => { throw new Error('offline'); });
  const interaction = modalInteraction('Alice');

  await bridge.handleInteraction(interaction);

  assert.equal(store.claims[0].status, 'queued');
  assert.equal(store.claims[0].lastError, 'offline');
  assertQueuedGuidance(interaction.edits[0].content);
});

test('modal submit with no designated payer queues without sending', async () => {
  const store = makeStore({ payoutBotId: null });
  let calls = 0;
  const { bridge } = startBridge(store, () => { calls += 1; return true; });
  const interaction = modalInteraction('Alice');

  await bridge.handleInteraction(interaction);

  assert.equal(calls, 0);
  assert.equal(store.claims[0].status, 'queued');
  assertQueuedGuidance(interaction.edits[0].content);
});

test('modal submit never reverts a failed claim and reports an active duplicate', async () => {
  const store = makeStore({
    claims: [{ id: 'c1', discordId: 'discord-1', mcName: 'Alice', amount: 1, status: 'queued' }],
  });
  let calls = 0;
  const { bridge } = startBridge(store, () => { calls += 1; return true; });
  const interaction = modalInteraction('Other');

  await bridge.handleInteraction(interaction);

  assert.equal(calls, 0);
  assert.equal(store.claims.length, 1);
  assert.equal(store.claims[0].status, 'queued');
  assert.match(interaction.edits[0].content, /already claimed/i);
});

test('modal submit rejects a duplicate Minecraft username without sending', async () => {
  const store = makeStore({
    claims: [{ id: 'c1', discordId: 'someone-else', mcName: 'Alice', amount: 1, status: 'queued' }],
  });
  let calls = 0;
  const { bridge } = startBridge(store, () => { calls += 1; return true; });
  const interaction = modalInteraction('alice');

  await bridge.handleInteraction(interaction);

  assert.equal(calls, 0);
  assert.equal(store.claims.length, 1);
  assert.match(interaction.edits[0].content, /already has an active claim/i);
});

test('modal submit rejects an empty or overlong Minecraft username', async () => {
  for (const mcName of ['', '   ', 'a'.repeat(33)]) {
    const store = makeStore();
    let calls = 0;
    const { bridge } = startBridge(store, () => { calls += 1; return true; });
    const interaction = modalInteraction(mcName);

    await bridge.handleInteraction(interaction);

    assert.equal(calls, 0, JSON.stringify(mcName));
    assert.equal(store.claims.length, 0, JSON.stringify(mcName));
    assert.match(interaction.edits[0].content, /valid Minecraft username/i);
  }
});

test('modal submit rechecks the configured amount and pool balance', async () => {
  const noAmount = makeStore({ payoutAmount: 'nope' });
  const noAmountBridge = startBridge(noAmount, () => true).bridge;
  const first = modalInteraction('Alice');
  await noAmountBridge.handleInteraction(first);
  assert.equal(noAmount.claims.length, 0);
  assert.match(first.edits[0].content, /not configured/i);

  const emptyPool = makeStore({ balance: 1 });
  const emptyBridge = startBridge(emptyPool, () => true).bridge;
  const second = modalInteraction('Bob');
  await emptyBridge.handleInteraction(second);
  assert.equal(emptyPool.claims.length, 0);
  assert.match(second.edits[0].content, /empty|later/i);
});

test('a successful claim notifies the optional onChange persistence hook', async () => {
  const store = makeStore();
  let changes = 0;
  const { bridge } = startBridge(store, () => true, {
    onChange: () => { changes += 1; },
  });
  const interaction = modalInteraction('Alice');

  await bridge.handleInteraction(interaction);

  assert.ok(changes >= 1);
});

// ── Listener error handling ─────────────────────────────────────────────────

test('the interaction listener reports unexpected errors ephemerally', async () => {
  const client = fakeClient();
  const bridge = new PayoutBridge();
  bridge.start(client, makeStore(), () => true);
  const listener = client.handlers.get('interactionCreate')[0];

  const interaction = verifyInteraction();
  interaction.showModal = async () => { throw new Error('boom'); };
  listener(interaction);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(interaction.replies.length, 1);
  assert.equal(interaction.replies[0].ephemeral, true);
  assert.match(interaction.replies[0].content, /something went wrong/i);
});
