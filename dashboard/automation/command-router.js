'use strict';

/*
 * Panel command router.
 *
 * `routeAutomationCommand()` and `routePanelCommand()` are pure parsers. They
 * never send chat, never touch a bot and never execute anything. The server's
 * panel chat action calls `routePanelCommand()` before `bot.sendChat()` and
 * runs the returned action through `executeAutomationCommand()`.
 *
 * This split is important: in-game player chat must never reach this router.
 * `_onMessage()` may not call either function.
 *
 * Commands:
 *   !bones [on|off|status|spawner x y z|chest x y z|slot n|delay ms]
 *   !invclean [on|off|status]
 *   !stats
 *   !reload                     (scripts/aliases/config; never a service restart)
 *   !gui | !click <slot|name> | !shift <slot|name> | !close
 *   !profile [save|load|delete <name> | list]
 *   !mine [on|off|status | <block> [radius]]
 *   !tpkill main|send|off|status [player]
 *   !repeat [text]
 *   !trigger [list|add <pattern> <action>|delete|enable|disable <id>]
 *   !alias [list|add <shortcut> <command>|delete <shortcut>|reload]
 *
 * Dangerous meta commands (!quit, !setlogin, !linkdc) are swallowed with the
 * `rejected` action so the panel cannot accidentally forward them as chat.
 * `!reload` is explicitly allowed and only reloads runtime data.
 */

const { isAllowedScriptAction, normalizeAutomation } = require('./config');
const { parseGuiCommand } = require('./gui-manager');
const { parseTpKillCommand } = require('./tp-killer');
const { cleanName: cleanProfileName } = require('./profile-manager');
const { cleanAlias, resolveAlias } = require('./alias-manager');

const TRUSTED_TPA_PLAYER = 'RO0MII';
const DANGEROUS_META = /^!(?:quit|setlogin|linkdc)(?:\s|$)/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const COMMAND_RE = /^!([a-z]+)(?:\s+([\s\S]*))?$/i;
const BLOCK_NAME = /^[a-z0-9_:.-]{1,64}$/;
const SCRIPT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_REPEAT_DEPTH = 3;

function emptyResult() {
  return { handled: false, action: null, payload: {} };
}

function handled(action, payload = {}) {
  return { handled: true, action, payload };
}

function rejected() {
  return handled('rejected', {});
}

function invalid() {
  return handled('invalid', {});
}

function isTrustedTpaTarget(target) {
  return typeof target === 'string' && target.trim().toLowerCase() === TRUSTED_TPA_PLAYER.toLowerCase();
}

function splitCommand(text) {
  const match = COMMAND_RE.exec(text.trim());
  if (!match) return null;
  return { name: match[1].toLowerCase(), rest: (match[2] || '').trim() };
}

function parts(rest) {
  return rest ? rest.split(/\s+/).filter(Boolean) : [];
}

function integer(value, min, max) {
  if (!/^\d+$/.test(String(value || ''))) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function coords(values) {
  if (!values || values.length !== 3) return null;
  const out = {};
  for (let i = 0; i < 3; i += 1) {
    const value = Number(values[i]);
    if (!Number.isFinite(value)) return null;
    out[['x', 'y', 'z'][i]] = value;
  }
  return out;
}

function routeBones(rest) {
  if (!rest) return handled('bones-toggle');
  const args = parts(rest);
  const sub = args[0].toLowerCase();

  if (['on', 'off', 'status'].includes(sub)) {
    if (args.length !== 1) return invalid();
    return handled(`bones-${sub}`);
  }

  if (sub === 'spawner' || sub === 'chest') {
    const point = coords(args.slice(1));
    if (!point) return invalid();
    return handled(`bones-${sub}`, { coords: point });
  }

  if (sub === 'slot') {
    const slot = integer(args[1], 0, 53);
    if (slot == null || args.length !== 2) return invalid();
    return handled('bones-slot', { slot });
  }

  if (sub === 'delay') {
    const delayMs = integer(args[1], 1000, 300000);
    if (delayMs == null || args.length !== 2) return invalid();
    return handled('bones-delay', { delayMs });
  }

  return invalid();
}

function routeInvclean(rest) {
  if (!rest) return handled('invclean-toggle');
  const args = parts(rest);
  if (args.length !== 1) return invalid();
  const sub = args[0].toLowerCase();
  if (!['on', 'off', 'status'].includes(sub)) return invalid();
  return handled(`invclean-${sub}`);
}

function routeMine(rest) {
  if (!rest) return handled('mine-toggle');
  const args = parts(rest);
  const sub = args[0].toLowerCase();

  if (['on', 'off', 'status'].includes(sub)) {
    if (args.length !== 1) return invalid();
    return handled(`mine-${sub}`);
  }

  const block = args[0].toLowerCase();
  if (!BLOCK_NAME.test(block)) return invalid();
  if (args.length > 2) return invalid();

  if (args.length === 2) {
    const radius = integer(args[1], 1, 64);
    if (radius == null) return invalid();
    return handled('mine-start', { block, radius });
  }
  return handled('mine-start', { block });
}

function routeProfile(rest) {
  const args = parts(rest);
  if (!args.length || args[0].toLowerCase() === 'list') {
    if (args.length > 1) return invalid();
    return handled('profile-list');
  }

  const sub = args[0].toLowerCase();
  if (!['save', 'load', 'delete'].includes(sub)) return invalid();
  if (args.length !== 2) return invalid();

  const name = cleanProfileName(args[1]);
  if (!name) return invalid();
  return handled(`profile-${sub}`, { name });
}

function routeTpkill(rest) {
  const command = parseTpKillCommand(`!tpkill${rest ? ` ${rest}` : ''}`);
  if (!command) return invalid();
  if ((command.mode === 'main' || command.mode === 'send') && isTrustedTpaTarget(command.target)) {
    return rejected();
  }
  return handled(`tpkill-${command.mode}`, { target: command.target });
}

function routeRepeat(rest) {
  if (DANGEROUS_META.test(rest)) return rejected();
  return handled('repeat', { text: rest || '' });
}

function routeTrigger(rest) {
  const args = parts(rest);
  if (!args.length || args[0].toLowerCase() === 'list') {
    if (args.length > 1) return invalid();
    return handled('trigger-list');
  }

  const sub = args[0].toLowerCase();
  if (sub === 'add') {
    if (args.length < 3) return invalid();
    const pattern = args[1];
    const action = args.slice(2).join(' ');
    if (!pattern || pattern.length > 500) return invalid();
    if (!isAllowedScriptAction(action)) return rejected();
    return handled('trigger-add', {
      pattern,
      action: { type: action.startsWith('/') ? 'command' : 'chat', value: action },
    });
  }

  if (!['delete', 'enable', 'disable'].includes(sub)) return invalid();
  if (args.length !== 2 || !SCRIPT_ID.test(args[1])) return invalid();
  return handled(`trigger-${sub}`, { id: args[1] });
}

function routeAlias(rest) {
  const args = parts(rest);
  if (!args.length || args[0].toLowerCase() === 'list') {
    if (args.length > 1) return invalid();
    return handled('alias-list');
  }

  const sub = args[0].toLowerCase();
  if (sub === 'reload') {
    if (args.length !== 1) return invalid();
    return handled('alias-reload');
  }

  if (sub === 'add') {
    if (args.length < 3) return invalid();
    const shortcut = cleanAlias(args[1]);
    const command = args.slice(2).join(' ');
    if (!shortcut) return invalid();
    if (!isAllowedScriptAction(command)) return rejected();
    return handled('alias-add', { shortcut, command });
  }

  if (sub === 'delete' || sub === 'remove') {
    if (args.length !== 2) return invalid();
    const shortcut = cleanAlias(args[1]);
    if (!shortcut) return invalid();
    return handled('alias-delete', { shortcut });
  }

  return invalid();
}

function routeCommand(text) {
  if (typeof text !== 'string') return emptyResult();
  const trimmed = text.trim();
  if (!trimmed.startsWith('!')) return emptyResult();
  if (CONTROL_CHARS.test(trimmed)) return invalid();
  if (DANGEROUS_META.test(trimmed)) return rejected();

  const command = splitCommand(trimmed);
  if (!command) return emptyResult();

  switch (command.name) {
    case 'bones':
      return routeBones(command.rest);
    case 'invclean':
      return routeInvclean(command.rest);
    case 'stats':
      return command.rest ? invalid() : handled('stats');
    case 'reload':
      return command.rest ? invalid() : handled('reload');
    case 'gui':
    case 'click':
    case 'shift':
    case 'close': {
      const gui = parseGuiCommand(trimmed);
      if (!gui) return invalid();
      if (gui.action === 'show') return handled('gui-show');
      if (gui.action === 'close') return handled('gui-close');
      const payload = gui.slot != null ? { slot: gui.slot } : { name: gui.name };
      return handled(gui.action === 'click' ? 'gui-click' : 'gui-shift', payload);
    }
    case 'profile':
      return routeProfile(command.rest);
    case 'mine':
      return routeMine(command.rest);
    case 'tpkill':
      return routeTpkill(command.rest);
    case 'repeat':
      return routeRepeat(command.rest);
    case 'trigger':
      return routeTrigger(command.rest);
    case 'alias':
      return routeAlias(command.rest);
    default:
      return emptyResult();
  }
}

// Panel-only entry point. Kept as a separate name so the server/API path is
// explicit and an `_onMessage()` caller would be an obvious mistake.
function routePanelCommand(text) {
  return routeCommand(text);
}

// General-purpose entry point used by tests and by non-chat callers that need
// the same grammar (never in-game player chat).
function routeAutomationCommand(text) {
  return routeCommand(text);
}

function logTo(bot, level, message) {
  try {
    if (bot && typeof bot.addLog === 'function') bot.addLog(level, message);
  } catch (_) {}
}

function result(ok, message) {
  return { ok, message: message || '' };
}

function fail(bot, message) {
  logTo(bot, 'warn', message);
  return result(false, message);
}

function ok(bot, message, level = 'info') {
  if (message) logTo(bot, level, message);
  return result(true, message);
}

function botPosition(bot) {
  try {
    const raw = bot && bot.bot;
    const p = raw && raw.entity ? raw.entity.position : null;
    if (!p) return null;
    const x = Number(p.x);
    const y = Number(p.y);
    const z = Number(p.z);
    if (![x, y, z].every(Number.isFinite)) return null;
    return { x, y, z };
  } catch (_) {
    return null;
  }
}

function automationConfig(bot) {
  if (!bot._automation || typeof bot._automation !== 'object' || Array.isArray(bot._automation)) {
    bot._automation = normalizeAutomation({});
  }
  return bot._automation;
}

function syncModules(bot) {
  if (typeof bot._syncAutomation === 'function') bot._syncAutomation();
}

function persist(deps) {
  if (deps && typeof deps.save === 'function') {
    try { deps.save(); } catch (_) {}
  }
}

function setToggle(bot, cfg, key, on) {
  cfg[key] = on;
  syncModules(bot);
}

function reportStatus(bot, name, running) {
  return ok(bot, `${name}: ${running ? 'on' : 'off'}`);
}

function guiModule(bot) {
  return bot._automationModules && bot._automationModules.guiManager;
}

function scriptsModule(bot) {
  return bot._automationModules && bot._automationModules.scripts;
}

function executeProfile(bot, routed, deps, cfg) {
  const profiles = deps && deps.profiles;
  if (!profiles) return fail(bot, 'Profile store is unavailable.');
  const name = routed.payload.name;

  switch (routed.action) {
    case 'profile-save': {
      const coords = botPosition(bot);
      if (!coords) return fail(bot, 'Profile save needs the bot to be spawned.');
      if (!profiles.save(name, coords)) return fail(bot, `Could not save profile "${name}".`);
      cfg.boneSpawner = { x: coords.x, y: coords.y, z: coords.z };
      const bone = bot._automationModules && bot._automationModules.boneCollector;
      if (bone && typeof bone.setCoords === 'function') bone.setCoords('spawner', coords);
      persist(deps);
      return ok(bot, `Profile "${name}" saved at ${coords.x.toFixed(1)}, ${coords.y.toFixed(1)}, ${coords.z.toFixed(1)}.`);
    }
    case 'profile-load': {
      const coords = profiles.load(name);
      if (!coords) return fail(bot, `Profile "${name}" was not found.`);
      cfg.boneSpawner = { x: coords.x, y: coords.y, z: coords.z };
      const bone = bot._automationModules && bot._automationModules.boneCollector;
      if (bone && typeof bone.setCoords === 'function') bone.setCoords('spawner', coords);
      persist(deps);
      return ok(bot, `Profile "${name}" loaded.`);
    }
    case 'profile-list': {
      const names = profiles.list();
      return ok(bot, names.length ? `Profiles: ${names.join(', ')}` : 'No profiles saved.');
    }
    case 'profile-delete':
      if (!profiles.delete(name)) return fail(bot, `Profile "${name}" was not found.`);
      return ok(bot, `Profile "${name}" deleted.`);
    default:
      return fail(bot, 'Unknown profile action.');
  }
}

function executeTrigger(bot, routed) {
  const scripts = scriptsModule(bot);
  if (!scripts) return fail(bot, 'Script manager is unavailable.');

  switch (routed.action) {
    case 'trigger-list': {
      const list = scripts.list().filter((s) => s.type === 'message-trigger');
      if (!list.length) return ok(bot, 'No message triggers.');
      return ok(bot, `Triggers: ${list.map((s) => `${s.id}=${s.trigger.pattern}`).join(', ')}`);
    }
    case 'trigger-add': {
      const id = scripts.register({
        type: 'message-trigger',
        name: routed.payload.pattern,
        trigger: { pattern: routed.payload.pattern, matchType: 'contains', source: 'all' },
        action: routed.payload.action,
        enabled: true,
      });
      if (!id) return fail(bot, 'Trigger could not be created.');
      return ok(bot, `Trigger ${id} created.`);
    }
    case 'trigger-delete':
      if (!scripts.delete(routed.payload.id)) return fail(bot, 'Trigger was not found.');
      return ok(bot, 'Trigger deleted.');
    case 'trigger-enable':
      if (!scripts.enable(routed.payload.id)) return fail(bot, 'Trigger was not found.');
      return ok(bot, 'Trigger enabled.');
    case 'trigger-disable':
      if (!scripts.disable(routed.payload.id)) return fail(bot, 'Trigger was not found.');
      return ok(bot, 'Trigger disabled.');
    default:
      return fail(bot, 'Unknown trigger action.');
  }
}

function executeAlias(bot, routed, deps) {
  const aliases = deps && deps.aliases;
  if (!aliases) return fail(bot, 'Alias store is unavailable.');

  switch (routed.action) {
    case 'alias-list': {
      const list = aliases.list();
      if (!list.length) return ok(bot, 'No aliases.');
      return ok(bot, `Aliases: ${list.map((a) => `${a.shortcut} → ${a.command}`).join(', ')}`);
    }
    case 'alias-add':
      if (!aliases.add(routed.payload.shortcut, routed.payload.command)) {
        return fail(bot, 'Alias could not be saved.');
      }
      return ok(bot, `Alias ${routed.payload.shortcut} added.`);
    case 'alias-delete':
      if (!aliases.delete(routed.payload.shortcut)) return fail(bot, 'Alias was not found.');
      return ok(bot, 'Alias deleted.');
    case 'alias-reload':
      aliases.reload();
      return ok(bot, 'Aliases reloaded.');
    default:
      return fail(bot, 'Unknown alias action.');
  }
}

function resolveAliasText(text, deps) {
  const aliases = deps && deps.aliases;
  if (!aliases) return text;
  try {
    if (typeof aliases.resolve === 'function') {
      const resolved = aliases.resolve(text);
      return typeof resolved === 'string' && resolved ? resolved : text;
    }
    if (typeof aliases === 'object') return resolveAlias(text, aliases);
  } catch (_) {}
  return text;
}

async function executeAutomationCommand(bot, routed, deps = {}) {
  if (!bot || !routed || routed.handled !== true) return result(false, 'Not a panel command.');
  if ((deps.depth || 0) > MAX_REPEAT_DEPTH) return fail(bot, 'Repeat nesting is too deep.');

  const modules = bot._automationModules || {};
  const cfg = automationConfig(bot);
  const action = routed.action;
  const payload = routed.payload || {};

  switch (action) {
    case 'rejected':
      return fail(bot, 'That command is protected and cannot be run from the panel.');
    case 'invalid':
      return fail(bot, 'Malformed automation command.');

    case 'bones-toggle':
      setToggle(bot, cfg, 'boneCollector', !cfg.boneCollector);
      persist(deps);
      return reportStatus(bot, 'Bone collector', cfg.boneCollector);
    case 'bones-on':
    case 'bones-off':
      setToggle(bot, cfg, 'boneCollector', action === 'bones-on');
      persist(deps);
      return reportStatus(bot, 'Bone collector', cfg.boneCollector);
    case 'bones-status':
      return reportStatus(bot, 'Bone collector', Boolean(modules.boneCollector && modules.boneCollector.running));
    case 'bones-spawner':
    case 'bones-chest': {
      const key = action === 'bones-spawner' ? 'boneSpawner' : 'boneChest';
      cfg[key] = payload.coords;
      if (modules.boneCollector && typeof modules.boneCollector.setCoords === 'function') {
        modules.boneCollector.setCoords(action === 'bones-spawner' ? 'spawner' : 'chest', payload.coords);
      }
      persist(deps);
      return ok(bot, `${action === 'bones-spawner' ? 'Spawner' : 'Chest'} coordinates saved.`);
    }
    case 'bones-slot':
      cfg.boneSlot = payload.slot;
      if (modules.boneCollector && modules.boneCollector.running) modules.boneCollector.stop();
      syncModules(bot);
      persist(deps);
      return ok(bot, `Collect slot set to ${payload.slot}.`);
    case 'bones-delay':
      cfg.boneDelayMs = payload.delayMs;
      if (modules.boneCollector && modules.boneCollector.running) modules.boneCollector.stop();
      syncModules(bot);
      persist(deps);
      return ok(bot, `Bone cycle delay set to ${payload.delayMs} ms.`);

    case 'invclean-toggle':
      setToggle(bot, cfg, 'inventoryCleaner', !cfg.inventoryCleaner);
      persist(deps);
      return reportStatus(bot, 'Inventory cleaner', cfg.inventoryCleaner);
    case 'invclean-on':
    case 'invclean-off':
      setToggle(bot, cfg, 'inventoryCleaner', action === 'invclean-on');
      persist(deps);
      return reportStatus(bot, 'Inventory cleaner', cfg.inventoryCleaner);
    case 'invclean-status':
      return reportStatus(bot, 'Inventory cleaner', Boolean(modules.inventoryCleaner && modules.inventoryCleaner.running));

    case 'mine-toggle':
      setToggle(bot, cfg, 'mineAndSell', !cfg.mineAndSell);
      persist(deps);
      return reportStatus(bot, 'Mine and sell', cfg.mineAndSell);
    case 'mine-on':
    case 'mine-off':
      setToggle(bot, cfg, 'mineAndSell', action === 'mine-on');
      persist(deps);
      return reportStatus(bot, 'Mine and sell', cfg.mineAndSell);
    case 'mine-start':
      cfg.mineBlock = payload.block;
      if (payload.radius != null) cfg.mineRadius = payload.radius;
      cfg.mineAndSell = true;
      if (modules.mineAndSell && modules.mineAndSell.running) modules.mineAndSell.stop();
      syncModules(bot);
      persist(deps);
      return ok(bot, `Mining ${payload.block}${payload.radius != null ? ` (radius ${payload.radius})` : ''}.`);
    case 'mine-status': {
      const stats = modules.mineAndSell && modules.mineAndSell.stats;
      if (!stats) return reportStatus(bot, 'Mine and sell', Boolean(modules.mineAndSell && modules.mineAndSell.running));
      return ok(bot, `Mine: ${cfg.mineBlock} | mined ${stats.blocksMined} | sell cycles ${stats.sellCycles} | deposited ${stats.totalDeposited}`);
    }

    case 'stats': {
      const partsOut = [
        `bones=${cfg.boneCollector ? 'on' : 'off'}`,
        `invclean=${cfg.inventoryCleaner ? 'on' : 'off'}`,
        `mine=${cfg.mineAndSell ? 'on' : 'off'}`,
        `tpkill=${cfg.tpKiller ? cfg.tpKillMode : 'off'}`,
        `gui=${cfg.guiManager ? 'on' : 'off'}`,
        `scripts=${cfg.scriptsEnabled ? 'on' : 'off'}`,
        `movement=${bot._miningMovement ? 'mining' : 'afk'}`,
        `tpa=${bot._tpaOwner || 'none'}`,
      ];
      return ok(bot, `Automation: ${partsOut.join(' | ')}`);
    }

    case 'reload': {
      // Runtime data only. This is deliberately not a service restart.
      if (modules.scripts && typeof modules.scripts.reload === 'function') modules.scripts.reload();
      if (deps.aliases && typeof deps.aliases.reload === 'function') deps.aliases.reload();
      return ok(bot, 'Runtime scripts and aliases reloaded.');
    }

    case 'gui-show':
    case 'gui-click':
    case 'gui-shift':
    case 'gui-close': {
      const gui = guiModule(bot);
      if (!gui) return fail(bot, 'GUI manager is unavailable.');
      try {
        let okResult = false;
        if (action === 'gui-show') okResult = gui.showWindow();
        else if (action === 'gui-close') okResult = gui.closeWindow();
        else if (action === 'gui-click') {
          okResult = payload.slot != null ? await gui.clickSlot(payload.slot) : await gui.clickItem(payload.name);
        } else {
          okResult = payload.slot != null ? await gui.shiftClick(payload.slot) : await gui.shiftItem(payload.name);
        }
        return okResult ? ok(bot, 'GUI command sent.') : fail(bot, 'GUI command failed.');
      } catch (error) {
        return fail(bot, `GUI command failed: ${error && error.message ? error.message : error}`);
      }
    }

    case 'profile-save':
    case 'profile-load':
    case 'profile-list':
    case 'profile-delete':
      return executeProfile(bot, routed, deps, cfg);

    case 'tpkill-main':
    case 'tpkill-send': {
      const target = String(payload.target || '');
      if (isTrustedTpaTarget(target)) {
        return fail(bot, `TP Kill: refusing target ${TRUSTED_TPA_PLAYER} — that is the trusted TPA player.`);
      }
      cfg.tpKiller = true;
      cfg.tpKillMode = action === 'tpkill-main' ? 'main' : 'send';
      cfg.tpKillTarget = target;
      if (modules.tpKiller && modules.tpKiller.running) modules.tpKiller.stop();
      syncModules(bot);
      persist(deps);
      return ok(bot, `TP Kill ${cfg.tpKillMode} mode enabled for ${target}.`, 'ok');
    }
    case 'tpkill-off':
      cfg.tpKiller = false;
      cfg.tpKillMode = 'off';
      cfg.tpKillTarget = '';
      if (modules.tpKiller && modules.tpKiller.running) modules.tpKiller.stop();
      syncModules(bot);
      persist(deps);
      return ok(bot, 'TP Kill: OFF');
    case 'tpkill-status': {
      const killer = modules.tpKiller;
      return ok(bot, killer && killer.running ? killer.getStatus() : 'TP Kill: OFF');
    }

    case 'repeat': {
      let text = String(payload.text || '').trim();
      if (!text) text = String(bot._lastPanelCommand || '').trim();
      if (!text) return fail(bot, 'Nothing to repeat.');
      if (DANGEROUS_META.test(text)) return fail(bot, 'That command is protected.');

      text = resolveAliasText(text, deps);
      const nested = routePanelCommand(text);
      if (!nested.handled) {
        try {
          if (typeof bot.sendChat === 'function') bot.sendChat(text);
          return ok(bot, 'Repeated as chat.');
        } catch (error) {
          return fail(bot, `Repeat failed: ${error && error.message ? error.message : error}`);
        }
      }
      if (nested.action === 'repeat') return fail(bot, 'Repeat cannot repeat itself.');
      return executeAutomationCommand(bot, nested, Object.assign({}, deps, { depth: (deps.depth || 0) + 1 }));
    }

    case 'trigger-list':
    case 'trigger-add':
    case 'trigger-delete':
    case 'trigger-enable':
    case 'trigger-disable':
      return executeTrigger(bot, routed);

    case 'alias-list':
    case 'alias-add':
    case 'alias-delete':
    case 'alias-reload':
      return executeAlias(bot, routed, deps);

    default:
      return fail(bot, `Unknown automation action: ${action}`);
  }
}

module.exports = {
  TRUSTED_TPA_PLAYER,
  isTrustedTpaTarget,
  routeAutomationCommand,
  routePanelCommand,
  executeAutomationCommand,
};
