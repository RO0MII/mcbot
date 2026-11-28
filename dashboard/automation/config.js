'use strict';

/*
 * Canonical per-bot automation config.
 *
 * This module is the single source of truth for the automation fields stored on
 * every ManagedBot. Later automation modules read these names directly, so the
 * keys are frozen here and must not be renamed:
 *   boneCollector, mineAndSell, inventoryCleaner, tpKiller, guiManager,
 *   scriptsEnabled  — module switches, all off by default.
 *
 * Category stays in the existing `groupIds` and the Minecraft version stays in
 * the existing `version`; neither belongs to this config.
 */

const AUTOMATION_DEFAULTS = Object.freeze({
  boneCollector: false,
  mineAndSell: false,
  inventoryCleaner: false,
  tpKiller: false,
  guiManager: false,
  scriptsEnabled: false,
  boneSpawner: null,
  boneChest: null,
  boneSlot: 13,
  boneDelayMs: 30000,
  mineBlock: 'stone',
  mineRadius: 12,
  tpKillTarget: '',
  tpKillMode: 'off',
  authMode: 'offline',
  botWebhook: '',
});

const TP_KILL_MODES = ['off', 'main', 'send', 'status'];
const AUTH_MODES = ['offline', 'microsoft'];
const BLOCK_NAME = /^[a-z0-9_:.-]{1,64}$/;

// Core bot fields that must never be changed through an automation patch.
// Category (groupIds) and MC version (version) stay on their existing paths.
const PROTECTED_PATCH_KEYS = [
  'id', 'name', 'host', 'port', 'version', 'password', 'groupIds',
  'createdAt', 'desiredOn', 'arenaHome', 'arenaHomePlaced', 'connectionMode',
];

const DANGEROUS_SCRIPT_ACTION = /^!\s*(?:quit|setlogin|linkdc|reload)\b/i;

function num(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  return NaN;
}

function int(v, fallback, min, max) {
  const n = num(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function bool(v) {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  return false;
}

function text(v, max, fallback) {
  if (typeof v !== 'string') return fallback;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return s ? s.slice(0, max) : fallback;
}

function enumValue(v, allowed, fallback) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return allowed.includes(s) ? s : fallback;
}

function coords(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const x = num(v.x);
  const y = num(v.y);
  const z = num(v.z);
  if (![x, y, z].every(Number.isFinite)) return null;
  return { x, y, z };
}

function blockName(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return BLOCK_NAME.test(s) ? s : AUTOMATION_DEFAULTS.mineBlock;
}

function normalizeAutomation(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    boneCollector: bool(src.boneCollector),
    mineAndSell: bool(src.mineAndSell),
    inventoryCleaner: bool(src.inventoryCleaner),
    tpKiller: bool(src.tpKiller),
    guiManager: bool(src.guiManager),
    scriptsEnabled: bool(src.scriptsEnabled),
    boneSpawner: coords(src.boneSpawner),
    boneChest: coords(src.boneChest),
    boneSlot: int(src.boneSlot, AUTOMATION_DEFAULTS.boneSlot, 0, 53),
    boneDelayMs: int(src.boneDelayMs, AUTOMATION_DEFAULTS.boneDelayMs, 1000, 300000),
    mineBlock: blockName(src.mineBlock),
    mineRadius: int(src.mineRadius, AUTOMATION_DEFAULTS.mineRadius, 1, 64),
    tpKillTarget: text(src.tpKillTarget, 16, ''),
    tpKillMode: enumValue(src.tpKillMode, TP_KILL_MODES, 'off'),
    authMode: enumValue(src.authMode, AUTH_MODES, 'offline'),
    botWebhook: text(src.botWebhook, 500, ''),
  };
}

function cloneCoords(c) {
  return c ? { x: c.x, y: c.y, z: c.z } : null;
}

// UI-safe copy: fully populated, detached from the stored object, and limited
// to the canonical automation keys (no runtime or connection state).
function automationPublic(cfg) {
  const c = normalizeAutomation(cfg);
  return Object.assign({}, c, {
    boneSpawner: cloneCoords(c.boneSpawner),
    boneChest: cloneCoords(c.boneChest),
  });
}

// Validate a partial update from the panel. Only canonical automation keys are
// copied into `patch`; numbers/enums are clamped exactly like a full config.
// Connection/identity fields are rejected outright so automation endpoints can
// never become a second way to edit a bot's proxy-facing config.
function normalizeAutomationPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, patch: {}, error: 'Automation patch must be an object.' };
  }
  const forbidden = Object.keys(body).filter((k) => PROTECTED_PATCH_KEYS.includes(k));
  if (forbidden.length) {
    return {
      ok: false,
      patch: {},
      error: `Not allowed in an automation patch: ${forbidden.join(', ')}`,
    };
  }
  const patch = {};
  for (const key of Object.keys(AUTOMATION_DEFAULTS)) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    patch[key] = normalizeAutomation({ [key]: body[key] })[key];
  }
  return { ok: true, patch, error: null };
}

// Scripts and aliases may send ordinary chat and game commands, but never the
// four dashboard meta commands that control the bot process or credentials.
function isAllowedScriptAction(text) {
  if (typeof text !== 'string') return false;
  return !DANGEROUS_SCRIPT_ACTION.test(text.trim());
}

// Every new automation API family must sit behind the dashboard session gate.
function isProtectedAutomationRoute(pathname) {
  if (typeof pathname !== 'string') return false;
  const p = pathname.split(/[?#]/)[0].toLowerCase();
  if (/^\/api\/bots\/[^/]+\/(?:automation|scripts|discord)(?:\/|$)/.test(p)) return true;
  if (/^\/api\/(?:aliases|payout|discord)(?:\/|$)/.test(p)) return true;
  return false;
}

module.exports = {
  AUTOMATION_DEFAULTS,
  normalizeAutomation,
  automationPublic,
  normalizeAutomationPatch,
  isAllowedScriptAction,
  isProtectedAutomationRoute,
};
