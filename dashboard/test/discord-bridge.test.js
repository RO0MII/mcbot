'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  channelNameFor,
  shouldRelayLine,
  shouldMirrorLog,
  BotDiscordBridge,
} = require('../automation/discord-bridge');

// ── Fakes ───────────────────────────────────────────────────────────────────

function fakeChannel(id = 'disc-1', name = 'banana-alice') {
  const channel = { id, name, sent: [] };
  channel.send = (content) => {
    channel.sent.push(typeof content === 'string' ? content : content.content);
    return Promise.resolve({ id: String(channel.sent.length) });
  };
  return channel;
}

function fakeClient({ channel = null, guild = null } = {}) {
  const listeners = new Map();
  const client = {
    listeners,
    user: { id: 'discord-bot' },
    channels: {
      cache: new Map(channel ? [[channel.id, channel]] : []),
      fetch(id) {
        return Promise.resolve(this.cache.get(id) || null);
      },
    },
    guilds: { cache: new Map(guild ? [[guild.id, guild]] : []) },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    off(event, fn) {
      const list = listeners.get(event) || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    destroy() {
      client.destroyed = true;
    },
  };
  return client;
}

function fakeGuild(channel = null) {
  const created = [];
  return {
    id: 'g1',
    created,
    channels: {
      cache: new Map(channel ? [[channel.id, channel]] : []),
      create(options) {
        created.push(options);
        return Promise.resolve(fakeChannel('created-1', options.name));
      },
    },
  };
}

function fakeBot(username = 'Alice') {
  return {
    username,
    sent: [],
    sendChat(text) {
      this.sent.push(text);
    },
    _automation: undefined,
    _automationModules: {},
    _lastPanelCommand: '',
  };
}

function fakeAliases(resolve = (text) => text) {
  return {
    resolve,
    list: () => [],
    reload() {},
  };
}

function cfgFor(extra = {}) {
  return Object.assign({
    token: 'per-bot-token',
    enabled: true,
    guildId: 'g1',
    channelId: 'disc-1',
    aliases: fakeAliases(),
    profiles: null,
    save() {},
  }, extra);
}

function makeBridge(t, options = {}) {
  const bridge = new BotDiscordBridge(Object.assign({ flushIntervalMs: 60000 }, options));
  t.after(() => {
    try { bridge.stop(); } catch (_) { /* cleanup only */ }
  });
  return bridge;
}

// ── Brief Step 1 ────────────────────────────────────────────────────────────

test('channelNameFor lowercases and prefixes username', () => {
  assert.equal(channelNameFor('Alice'), 'banana-alice');
});

test('shouldRelayLine skips blank lines', () => {
  assert.equal(shouldRelayLine(''), false);
  assert.equal(shouldRelayLine('Logged in'), true);
});

// ── Pure helpers ────────────────────────────────────────────────────────────

test('channelNameFor normalizes whitespace and empty names', () => {
  assert.equal(channelNameFor('Bob_99'), 'banana-bob_99');
  assert.equal(channelNameFor('  John Doe  '), 'banana-john-doe');
  assert.equal(channelNameFor(''), 'banana-bot');
  assert.equal(channelNameFor(null), 'banana-bot');
});

test('shouldRelayLine strips colour codes and skips server noise', () => {
  assert.equal(shouldRelayLine('§aLogged in'), true);
  assert.equal(shouldRelayLine('§a§l'), false);
  assert.equal(shouldRelayLine('   '), false);
  assert.equal(shouldRelayLine(null), false);
  assert.equal(shouldRelayLine('VOTE TODAY for the server'), false);
  assert.equal(shouldRelayLine('vote.example.net'), false);
  assert.equal(shouldRelayLine('Entities will be cleared in 10s'), false);
  assert.equal(shouldRelayLine('CLEANER ▶ starting'), false);
  assert.equal(shouldRelayLine('TP REQUEST from Bob'), false);
  assert.equal(shouldRelayLine('TRADE REQUEST from Bob'), false);
  assert.equal(shouldRelayLine('TELEPORT REQUEST from Bob'), false);
  assert.equal(shouldRelayLine('Alice ▶ hello'), true);
});

test('shouldMirrorLog allowlists ordinary bot log kinds only', () => {
  for (const kind of ['chat', 'info', 'ok', 'warn', 'err']) {
    assert.equal(shouldMirrorLog(kind, 'Alice ▶ hello'), true, kind);
  }
  for (const kind of ['auth', 'sent', 'tick', 'disruption', 'log', '', null, undefined]) {
    assert.equal(shouldMirrorLog(kind, 'Alice ▶ hello'), false, String(kind));
  }
  assert.equal(shouldMirrorLog('chat', ''), false);
  assert.equal(shouldMirrorLog('chat', '   '), false);
  assert.equal(shouldMirrorLog('chat', 'VOTE TODAY for the server'), false);
  assert.equal(shouldMirrorLog('info', '§a§l'), false);
});

// ── Lifecycle ───────────────────────────────────────────────────────────────

test('start refuses without a token or without enabled === true', async (t) => {
  const client = fakeClient({ channel: fakeChannel() });
  const bridge = makeBridge(t);

  assert.equal(await bridge.start(client, fakeBot(), cfgFor({ token: '' })), false);
  assert.equal(await bridge.start(client, fakeBot(), cfgFor({ token: '   ' })), false);
  assert.equal(await bridge.start(client, fakeBot(), cfgFor({ enabled: false })), false);
  assert.equal(await bridge.start(client, fakeBot(), cfgFor({ enabled: undefined })), false);
  assert.equal((client.listeners.get('messageCreate') || []).length, 0);
  assert.equal(bridge._timer, null);
});

test('start attaches one listener, uses the configured channel and stop cleans up', async (t) => {
  const channel = fakeChannel('disc-1');
  const client = fakeClient({ channel });
  const bridge = makeBridge(t);
  const cfg = cfgFor();

  assert.equal(await bridge.start(client, fakeBot(), cfg), true);
  assert.equal((client.listeners.get('messageCreate') || []).length, 1);
  assert.equal(bridge.channelId, 'disc-1');
  assert.equal(bridge.channel, channel);
  assert.notEqual(bridge._timer, null);

  // Starting again must not stack listeners.
  assert.equal(await bridge.start(client, fakeBot(), cfg), true);
  assert.equal((client.listeners.get('messageCreate') || []).length, 1);

  bridge.stop();
  assert.equal((client.listeners.get('messageCreate') || []).length, 0);
  assert.equal(bridge._timer, null);
  assert.equal(bridge._started, false);
  assert.equal(client.destroyed, undefined, 'injected client is never destroyed');
  assert.deepEqual(channel.sent, [], 'stop sends no offline notice');
});

test('start stops after a slow channel resolve when isCurrent turns false', async (t) => {
  const channel = fakeChannel('disc-1');
  const client = fakeClient();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  client.channels.fetch = async () => {
    await gate;
    return channel;
  };
  const bridge = makeBridge(t);
  let current = true;

  const starting = bridge.start(client, fakeBot(), cfgFor({ isCurrent: () => current }));
  current = false;
  release();

  assert.equal(await starting, false);
  assert.equal((client.listeners.get('messageCreate') || []).length, 0);
  assert.equal(bridge._timer, null);
  assert.equal(bridge._started, false);
});

test('start continues when isCurrent returns true after channel resolution', async (t) => {
  const channel = fakeChannel('disc-1');
  const client = fakeClient({ channel });
  const bridge = makeBridge(t);
  let calls = 0;

  assert.equal(await bridge.start(client, fakeBot(), cfgFor({
    isCurrent: () => { calls += 1; return true; },
  })), true);
  assert.equal(calls, 1);
  assert.equal((client.listeners.get('messageCreate') || []).length, 1);
  assert.notEqual(bridge._timer, null);
});

test('start finds or creates banana-<username> when channelId is absent', async (t) => {
  const existing = fakeChannel('existing-1', 'banana-alice');
  const guild = fakeGuild(existing);
  const client = fakeClient({ guild });
  const bridge = makeBridge(t);

  assert.equal(await bridge.start(client, fakeBot('Alice'), cfgFor({ channelId: '' })), true);
  assert.equal(bridge.channel, existing);
  assert.equal(bridge.channelId, 'existing-1');
  assert.equal(guild.created.length, 0);

  const emptyGuild = fakeGuild();
  const secondClient = fakeClient({ guild: emptyGuild });
  const second = makeBridge(t);
  assert.equal(await second.start(secondClient, fakeBot('Bob'), cfgFor({ channelId: '' })), true);
  assert.equal(emptyGuild.created.length, 1);
  assert.equal(emptyGuild.created[0].name, 'banana-bob');
  assert.equal(second.channelId, 'created-1');
});

test('a disabled or blank restart stops the previous instance before the gate', async (t) => {
  const channel = fakeChannel('disc-1');
  const client = fakeClient({ channel });
  const bridge = makeBridge(t);
  const bot = fakeBot();

  assert.equal(await bridge.start(client, bot, cfgFor()), true);
  const listener = (client.listeners.get('messageCreate') || [])[0];
  assert.equal((client.listeners.get('messageCreate') || []).length, 1);
  assert.notEqual(bridge._timer, null);

  assert.equal(await bridge.start(client, bot, cfgFor({ enabled: false, token: '' })), false);
  assert.equal((client.listeners.get('messageCreate') || []).length, 0);
  assert.equal(bridge._timer, null);
  assert.equal(bridge._started, false);

  const message = fakeMessage({ content: 'hello' });
  await bridge.onMessage(message);
  assert.deepEqual(bot.sent, [], 'the public path no longer relays');
  assert.deepEqual(message.reacts, [], 'no reaction is attempted after stop');

  // Even a stale captured listener reference must not relay a message.
  if (listener) listener(message);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(bot.sent, []);
});

// ── Queue and flush ─────────────────────────────────────────────────────────

test('queueLine strips colours, drops noise, batches and flushes once', async (t) => {
  const channel = fakeChannel('disc-1');
  const client = fakeClient({ channel });
  const bridge = makeBridge(t);
  await bridge.start(client, fakeBot(), cfgFor());

  assert.equal(bridge.queueLine(''), false);
  assert.equal(bridge.queueLine('   '), false);
  assert.equal(bridge.queueLine('VOTE TODAY for us'), false);
  assert.equal(bridge.queueLine('Entities will be cleared in 10s'), false);
  assert.equal(bridge.queueLine('TP REQUEST from Bob'), false);
  assert.equal(bridge.queueLine('§aHello §cworld'), true);
  assert.equal(channel.sent.length, 0, 'normal lines wait for the batch');

  await bridge.flush();
  assert.deepEqual(channel.sent, ['Hello world']);
  assert.equal(bridge._buffer.length, 0);

  await bridge.flush();
  assert.equal(channel.sent.length, 1, 'empty flush is a no-op');
});

test('game lines flush buffered chat first and send promptly', async (t) => {
  const channel = fakeChannel('disc-1');
  const client = fakeClient({ channel });
  const bridge = makeBridge(t);
  await bridge.start(client, fakeBot(), cfgFor());

  bridge.queueLine('normal chat');
  bridge.queueLine('CHATGAMES');
  bridge.queueLine('The first to answer wins!');

  assert.deepEqual(channel.sent, [
    'normal chat',
    'CHATGAMES',
    'The first to answer wins!',
  ]);
});

test('flush clears before sending, swallows throws/rejections and never loops', async (t) => {
  let calls = 0;
  const channel = {
    id: 'disc-1',
    send() {
      calls += 1;
      throw new Error('discord is down');
    },
  };
  const client = fakeClient({ channel });
  const bridge = makeBridge(t);
  await bridge.start(client, fakeBot(), cfgFor());

  bridge.queueLine('line one');
  await assert.doesNotReject(bridge.flush());
  assert.equal(calls, 1);
  assert.equal(bridge._buffer.length, 0, 'buffer is cleared before the send');

  await assert.doesNotReject(bridge.flush());
  assert.equal(calls, 1, 'a failed send is not retried in a loop');

  let rejected = 0;
  const rejecting = {
    id: 'disc-1',
    send() {
      rejected += 1;
      return Promise.reject(new Error('nope'));
    },
  };
  const secondClient = fakeClient({ channel: rejecting });
  const second = makeBridge(t);
  await second.start(secondClient, fakeBot(), cfgFor());
  second.queueLine('line two');
  await assert.doesNotReject(second.flush());
  assert.equal(rejected, 1);
  assert.equal(second._buffer.length, 0);
});

test('flush keeps each Discord message at or under 1900 characters', async (t) => {
  const channel = fakeChannel('disc-1');
  const client = fakeClient({ channel });
  const bridge = makeBridge(t);
  await bridge.start(client, fakeBot(), cfgFor());

  for (let i = 0; i < 120; i += 1) bridge.queueLine(`line ${i} ${'x'.repeat(20)}`);
  bridge.queueLine('y'.repeat(5000));
  await bridge.flush();

  assert.ok(channel.sent.length > 1);
  for (const message of channel.sent) assert.ok(message.length <= 1900, message.length);
  assert.equal(channel.sent[channel.sent.length - 1].length, 1900);
});

// ── Incoming Discord messages ───────────────────────────────────────────────

function fakeMessage({ content = 'hello', channelId = 'disc-1', bot = false } = {}) {
  const message = {
    content,
    channelId,
    author: { bot, username: 'Dave', id: 'd-1' },
    reacts: [],
    react(emoji) {
      this.reacts.push(emoji);
      return Promise.resolve();
    },
  };
  return message;
}

async function startedBridge(t, cfgExtra = {}) {
  const channel = fakeChannel('disc-1');
  const client = fakeClient({ channel });
  const bot = fakeBot();
  const bridge = makeBridge(t);
  const cfg = cfgFor(cfgExtra);
  await bridge.start(client, bot, cfg);
  return { bridge, client, channel, bot, cfg };
}

test('onMessage ignores bots, other channels and empty content', async (t) => {
  const { bridge, bot } = await startedBridge(t);

  await bridge.onMessage(fakeMessage({ bot: true }));
  await bridge.onMessage(fakeMessage({ channelId: 'other' }));
  await bridge.onMessage(fakeMessage({ content: '   ' }));
  await bridge.onMessage(null);

  assert.deepEqual(bot.sent, []);
});

test('plain Discord messages become in-game chat and get the relay reaction', async (t) => {
  const { bridge, bot } = await startedBridge(t);
  const message = fakeMessage({ content: '  hello world  ' });

  await bridge.onMessage(message);
  assert.deepEqual(bot.sent, ['hello world']);
  assert.deepEqual(message.reacts, ['📨']);
});

test('handled ! commands execute without falling through to sendChat', async (t) => {
  const saveCalls = [];
  const { bridge, bot } = await startedBridge(t, { save: () => saveCalls.push(1) });
  const message = fakeMessage({ content: '!mine on' });

  await bridge.onMessage(message);

  assert.deepEqual(bot.sent, [], 'handled command never reaches game chat');
  assert.equal(bot._automation.mineAndSell, true);
  assert.equal(saveCalls.length, 1, 'deps.save is the panel save callback');
  assert.equal(bot._lastPanelCommand, '!mine on');
  assert.deepEqual(message.reacts, ['⚙️']);
});

test('dangerous meta commands are rejected by the router and never sent as chat', async (t) => {
  const { bridge, bot } = await startedBridge(t);
  const message = fakeMessage({ content: '!quit' });

  await bridge.onMessage(message);

  assert.deepEqual(bot.sent, []);
  assert.deepEqual(message.reacts, ['⚙️']);
});

test('aliases resolve before routing, mirroring the panel action', async (t) => {
  const calls = [];
  const aliases = fakeAliases((text) => {
    calls.push(text);
    return text === '!s' ? '!stats' : text;
  });
  const { bridge, bot } = await startedBridge(t, { aliases });
  const message = fakeMessage({ content: '!s' });

  await bridge.onMessage(message);

  assert.deepEqual(calls, ['!s']);
  assert.deepEqual(bot.sent, []);
  assert.equal(bot._lastPanelCommand, '!s');
  assert.deepEqual(message.reacts, ['⚙️']);
});

test('unhandled messages and alias failures still relay as chat', async (t) => {
  const aliases = fakeAliases(() => { throw new Error('alias store broke'); });
  const { bridge, bot } = await startedBridge(t, { aliases });
  const message = fakeMessage({ content: 'plain text' });

  await bridge.onMessage(message);

  assert.deepEqual(bot.sent, ['plain text']);
  assert.deepEqual(message.reacts, ['📨']);
});

test('reaction failures are swallowed', async (t) => {
  const { bridge, bot } = await startedBridge(t);
  const message = fakeMessage({ content: 'hello' });
  message.react = () => Promise.reject(new Error('missing permissions'));

  await assert.doesNotReject(bridge.onMessage(message));
  assert.deepEqual(bot.sent, ['hello']);
});

test('sendChat failures are swallowed after a relayed message', async (t) => {
  const { bridge, bot } = await startedBridge(t);
  bot.sendChat = () => { throw new Error('not logged in'); };
  const message = fakeMessage({ content: 'hello' });

  await assert.doesNotReject(bridge.onMessage(message));
  assert.deepEqual(message.reacts, ['📨']);
});
