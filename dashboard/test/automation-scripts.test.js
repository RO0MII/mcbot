'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { matchTrigger } = require('../automation/message-trigger');
const {
  makeIntervalScript,
  makeTriggerScript,
  shouldRunScript,
  ScriptManager,
} = require('../automation/script-manager');
const { resolveAlias, AliasManager } = require('../automation/alias-manager');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeBot() {
  const listeners = new Map();
  const sent = [];
  return {
    sent,
    chat(text) { sent.push(text); },
    sendChat(text) { sent.push(text); },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    removeListener(event, fn) {
      const list = listeners.get(event) || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    emit(event, ...args) {
      for (const fn of (listeners.get(event) || []).slice()) fn(...args);
    },
    listenerCount(event) {
      return (listeners.get(event) || []).length;
    },
  };
}

test('matchTrigger supports exact, contains, regex and source filtering', () => {
  assert.equal(matchTrigger({ matchType: 'exact', pattern: 'onna', source: 'chat' }, 'onna', 'chat'), true);
  assert.equal(matchTrigger({ matchType: 'contains', pattern: 'sell', source: 'all' }, '/sell all', 'chat'), true);
  assert.equal(matchTrigger({ matchType: 'regex', pattern: '^/pay \\d+$', source: 'system' }, '/pay 10', 'system'), true);
  assert.equal(matchTrigger({ matchType: 'exact', pattern: 'onna', source: 'system' }, 'onna', 'chat'), false);
});

test('matchTrigger handles startsWith, case folding and invalid regexes', () => {
  assert.equal(matchTrigger({ matchType: 'startsWith', pattern: 'hello' }, 'hello world', 'chat'), true);
  assert.equal(matchTrigger({ matchType: 'exact', pattern: 'HELLO' }, 'hello', 'chat'), true);
  assert.equal(matchTrigger({ matchType: 'exact', pattern: 'HELLO', ignoreCase: false }, 'hello', 'chat'), false);
  assert.equal(matchTrigger({ matchType: 'regex', pattern: '(' }, 'anything', 'chat'), false);
  assert.equal(matchTrigger({ matchType: 'exact', pattern: '' }, '', 'chat'), false);
  assert.equal(matchTrigger(null, 'anything', 'chat'), false);
});

test('script factories reject dangerous actions', () => {
  const bad = { action: { type: 'command', value: '!quit' } };
  assert.equal(makeIntervalScript({ interval: 5000, ...bad }), null);
  assert.equal(makeTriggerScript({ trigger: { pattern: 'sell' }, ...bad }), null);
  const s = makeIntervalScript({ interval: 5000, action: { type: 'command', value: '/balance' } });
  assert.equal(s.enabled, true);
  assert.equal(s.interval, 5000);
});

test('script factories reject every protected panel command and unsafe command text', () => {
  for (const value of ['!quit', '!setlogin x', '!linkdc', '!reload']) {
    assert.equal(makeIntervalScript({ interval: 5000, action: { type: 'chat', value } }), null);
    assert.equal(makeTriggerScript({ trigger: { pattern: 'x' }, action: { type: 'chat', value } }), null);
  }
  // A "command" action is an in-game slash command only. Panel automation
  // commands must never run from a script, even when otherwise allowed.
  assert.equal(makeIntervalScript({ interval: 5000, action: { type: 'command', value: '!bones' } }), null);
  assert.equal(makeIntervalScript({ interval: 5000, action: { type: 'chat', value: 'hi' } }).action.type, 'chat');
  const trigger = makeTriggerScript({ trigger: { pattern: 'sell' }, action: { type: 'command', value: '/sell all' } });
  assert.equal(trigger.type, 'message-trigger');
  assert.equal(trigger.trigger.matchType, 'contains');
  assert.equal(trigger.lastTriggered, 0);
});

test('shouldRunScript respects cooldown', () => {
  const s = { cooldown: 1000, lastTriggered: 500 };
  assert.equal(shouldRunScript(s, '', 'chat', 1000), false);
  assert.equal(shouldRunScript(s, '', 'chat', 1600), true);
});

test('shouldRunScript filters disabled scripts, triggers and interval timestamps', () => {
  assert.equal(shouldRunScript({ enabled: false }, '', 'chat', 1), false);
  const trigger = makeTriggerScript({
    trigger: { pattern: 'onna', matchType: 'exact', source: 'system' },
    action: { type: 'chat', value: 'hi' },
  });
  assert.equal(shouldRunScript(trigger, 'onna', 'chat', 1000), false);
  assert.equal(shouldRunScript(trigger, 'onna', 'system', 1000), true);
  assert.equal(shouldRunScript({ type: 'interval', cooldown: 1000, lastRunAt: 500 }, '', 'chat', 1000), false);
  assert.equal(shouldRunScript({ type: 'interval', cooldown: 1000, lastRunAt: 500 }, '', 'chat', 1500), true);
});

test('resolveAlias expands only safe aliases and preserves arguments', () => {
  const aliases = { '!c': '/balance' };
  assert.equal(resolveAlias('!c', aliases), '/balance');
  assert.equal(resolveAlias('!c 5', aliases), '/balance 5');
  assert.equal(resolveAlias('!quit', { '!quit': '!quit' }), '!quit');
});

test('resolveAlias leaves unknown input and dangerous targets untouched', () => {
  assert.equal(resolveAlias('!missing 5', { '!c': '/balance' }), '!missing 5');
  assert.equal(resolveAlias('hello', {}), 'hello');
  assert.equal(resolveAlias('!q 5', { '!q': '!reload' }), '!q 5');
  assert.equal(resolveAlias('!c  5', { '!c': '/balance' }), '/balance 5');
  assert.equal(resolveAlias('', { '!c': '/balance' }), '');
});

test('ScriptManager persists runtime scripts atomically and reloads them', () => {
  const dir = tempDir('mcbot-scripts-');
  const file = path.join(dir, 'scripts', 'b_1.json');
  const sm = new ScriptManager('b_1', { file });
  assert.deepEqual(sm.list(), []);
  assert.equal(fs.existsSync(file), false);

  const id = sm.register({
    type: 'interval',
    name: 'balance',
    interval: 5000,
    action: { type: 'command', value: '/balance' },
  });
  assert.equal(typeof id, 'string');
  assert.equal(sm.list().length, 1);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(`${file}.tmp`), false);

  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, id);

  const second = new ScriptManager('b_1', { file });
  assert.equal(second.list().length, 1);
  assert.equal(second.list()[0].action.value, '/balance');

  assert.equal(second.disable(id), true);
  assert.equal(second.list()[0].enabled, false);
  assert.equal(second.enable(id), true);
  assert.equal(second.list()[0].enabled, true);
  assert.equal(second.delete(id), true);
  assert.equal(second.list().length, 0);
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
});

test('ScriptManager rejects dangerous scripts and never writes them', () => {
  const file = path.join(tempDir('mcbot-scripts-'), 'scripts', 'b_2.json');
  const sm = new ScriptManager('b_2', { file });
  assert.equal(sm.register({ type: 'interval', interval: 1000, action: { type: 'chat', value: '!quit' } }), null);
  assert.equal(sm.register({ type: 'message-trigger', trigger: { pattern: 'x' }, action: { type: 'chat', value: '!reload' } }), null);
  assert.equal(sm.register({ type: 'bogus', action: { type: 'chat', value: 'hi' } }), null);
  assert.deepEqual(sm.list(), []);
  assert.equal(fs.existsSync(file), false);
});

test('ScriptManager runs message triggers only when enabled and off cooldown', () => {
  const file = path.join(tempDir('mcbot-scripts-'), 'scripts', 'b_3.json');
  const sm = new ScriptManager('b_3', { file });
  const bot = fakeBot();
  sm.register({
    type: 'message-trigger',
    name: 'pay reply',
    trigger: { pattern: '^/pay \\d+$', matchType: 'regex', source: 'system' },
    action: { type: 'chat', value: 'thanks {player}: {message}' },
    cooldown: 5000,
  });

  assert.equal(sm.start(bot), true);
  assert.equal(bot.listenerCount('messagestr'), 1);
  bot.emit('messagestr', '/pay 10', 'system');
  assert.deepEqual(bot.sent, ['thanks : /pay 10']);

  // Cooldown blocks the immediate second match.
  bot.emit('messagestr', '/pay 10', 'system');
  assert.equal(bot.sent.length, 1);
  // Source filter blocks a chat line with the same text.
  bot.emit('messagestr', '/pay 10', 'chat');
  assert.equal(bot.sent.length, 1);

  sm.destroy();
  assert.equal(bot.listenerCount('messagestr'), 0);
});

test('ScriptManager refuses script execution when scripts are disabled', () => {
  const file = path.join(tempDir('mcbot-scripts-'), 'scripts', 'b_4.json');
  const sm = new ScriptManager('b_4', { file });
  const bot = fakeBot();
  assert.equal(sm.start(bot, { scriptsEnabled: false }), false);
  assert.equal(bot.listenerCount('messagestr'), 0);
});

test('ScriptManager runs interval scripts through raw chat, never panel sendChat', () => {
  const file = path.join(tempDir('mcbot-scripts-'), 'scripts', 'b_5.json');
  const sm = new ScriptManager('b_5', { file });
  const sentChat = [];
  const sentPanel = [];
  const bot = {
    chat(text) { sentChat.push(text); },
    sendChat(text) { sentPanel.push(text); },
    on() {},
    removeListener() {},
  };
  sm.register({ type: 'interval', interval: 1000, action: { type: 'command', value: '/balance' } });
  assert.equal(sm.start(bot), true);
  assert.equal(sm.runDue(Date.now() + 60000), 1);
  assert.deepEqual(sentChat, ['/balance']);
  assert.deepEqual(sentPanel, []);
  sm.destroy();
});

test('AliasManager adds, lists, deletes and reloads safe aliases', () => {
  const file = path.join(tempDir('mcbot-aliases-'), 'aliases.json');
  const am = new AliasManager({ file });
  assert.deepEqual(am.list(), []);
  assert.equal(fs.existsSync(file), false);

  assert.equal(am.add('!c', '/balance'), true);
  assert.equal(am.add('!h', 'Hi there'), true);
  assert.deepEqual(am.list(), [
    { shortcut: '!c', command: '/balance' },
    { shortcut: '!h', command: 'Hi there' },
  ]);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
  assert.equal(am.resolve('!c 5'), '/balance 5');

  const second = new AliasManager(file);
  assert.equal(second.list().length, 2);
  assert.equal(second.delete('!c'), true);
  assert.equal(second.delete('!c'), false);
  assert.equal(second.resolve('!c 5'), '!c 5');

  fs.writeFileSync(file, JSON.stringify({ '!s': '/server lifesteal' }));
  second.reload();
  assert.deepEqual(second.list(), [{ shortcut: '!s', command: '/server lifesteal' }]);
});

test('AliasManager rejects dangerous and malformed aliases', () => {
  const file = path.join(tempDir('mcbot-aliases-'), 'aliases.json');
  const am = new AliasManager(file);
  assert.equal(am.add('!quit', '!quit'), false);
  assert.equal(am.add('!c', '!quit'), false);
  assert.equal(am.add('!reload', '/balance'), false);
  assert.equal(am.add('noBang', '/balance'), false);
  assert.equal(am.add('!', '/balance'), false);
  assert.equal(am.add('!c', ''), false);
  assert.equal(am.add('!c'), false);
  assert.deepEqual(am.list(), []);
  assert.equal(fs.existsSync(file), false);
});

test('AliasManager ignores corrupt files and dangerous on-disk aliases', () => {
  const file = path.join(tempDir('mcbot-aliases-'), 'aliases.json');
  fs.writeFileSync(file, '{not json');
  const corrupt = new AliasManager(file);
  assert.deepEqual(corrupt.list(), []);

  fs.writeFileSync(file, JSON.stringify({ '!c': '/balance', '!q': '!quit', bad: '/x' }));
  const loaded = new AliasManager(file);
  assert.deepEqual(loaded.list(), [{ shortcut: '!c', command: '/balance' }]);
  assert.equal(loaded.resolve('!q'), '!q');
});
