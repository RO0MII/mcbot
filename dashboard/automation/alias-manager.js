'use strict';

/*
 * Global aliases.
 *
 * Keys include the leading `!` exactly like BananaMoney's `config/aliases.json`
 * (`"!c": "!click 15"`). Aliases are a panel-console convenience: resolution
 * only expands the text, and the caller decides where it runs. Dangerous
 * targets (`!quit`, `!setlogin`, `!linkdc`, `!reload`) never expand, whether
 * they were added through this manager or edited into the file by hand.
 *
 * Runtime file: `dashboard/data/aliases.json`, written atomically and created
 * only on the first change.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isAllowedScriptAction } = require('./config');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'aliases.json');
const MAX_ALIAS_LENGTH = 80;
const MAX_TARGET_LENGTH = 500;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function cleanAlias(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (!key || key.length > MAX_ALIAS_LENGTH) return null;
  if (!key.startsWith('!') || key === '!') return null;
  if (/\s/.test(key) || CONTROL_CHARS.test(key)) return null;
  if (!isAllowedScriptAction(key)) return null;
  return key;
}

function cleanTarget(value) {
  if (typeof value !== 'string') return null;
  const target = value.replace(CONTROL_CHARS, '').trim();
  if (!target || target.length > MAX_TARGET_LENGTH) return null;
  if (!isAllowedScriptAction(target)) return null;
  return target;
}

function resolveAlias(input, aliases) {
  if (typeof input !== 'string') return input;
  if (!aliases || typeof aliases !== 'object') return input;

  const trimmed = input.trim();
  if (!trimmed) return input;

  const parts = trimmed.split(/\s+/);
  const key = parts[0];
  if (!Object.prototype.hasOwnProperty.call(aliases, key)) return input;

  const target = aliases[key];
  if (typeof target !== 'string') return input;
  const clean = target.trim();
  if (!clean || !isAllowedScriptAction(clean)) return input;

  const args = parts.slice(1).join(' ');
  return args ? `${clean} ${args}` : clean;
}

function emptyStore() {
  return Object.create(null);
}

function normalizeStore(raw) {
  const store = emptyStore();
  const source = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw.aliases && typeof raw.aliases === 'object' && !Array.isArray(raw.aliases) ? raw.aliases : raw)
    : {};
  for (const key of Object.keys(source)) {
    const alias = cleanAlias(key);
    const target = cleanTarget(source[key]);
    if (alias && target) store[alias] = target;
  }
  return store;
}

class AliasManager {
  constructor(fileOrOptions) {
    let file = DEFAULT_FILE;
    if (typeof fileOrOptions === 'string' && fileOrOptions.trim()) {
      file = fileOrOptions;
    } else if (fileOrOptions && typeof fileOrOptions === 'object' && typeof fileOrOptions.file === 'string' && fileOrOptions.file.trim()) {
      file = fileOrOptions.file;
    }
    this._file = file;
    this._aliases = this._read();
  }

  list() {
    return Object.keys(this._aliases).sort().map((shortcut) => ({
      shortcut,
      command: this._aliases[shortcut],
    }));
  }

  get(shortcut) {
    const key = typeof shortcut === 'string' ? shortcut.trim() : '';
    return Object.prototype.hasOwnProperty.call(this._aliases, key) ? this._aliases[key] : null;
  }

  add(shortcut, command) {
    const key = cleanAlias(shortcut);
    const target = cleanTarget(command);
    if (!key || !target) return false;

    const next = normalizeStore(this._aliases);
    next[key] = target;
    if (!this._write(next)) return false;
    this._aliases = next;
    return true;
  }

  delete(shortcut) {
    const key = typeof shortcut === 'string' ? shortcut.trim() : '';
    if (!Object.prototype.hasOwnProperty.call(this._aliases, key)) return false;

    const next = normalizeStore(this._aliases);
    delete next[key];
    if (!this._write(next)) return false;
    this._aliases = next;
    return true;
  }

  // BananaMoney's original method name; kept for callers ported from it.
  remove(shortcut) {
    return this.delete(shortcut);
  }

  resolve(input) {
    return resolveAlias(input, this._aliases);
  }

  reload() {
    this._aliases = this._read();
    return this.list();
  }

  _read() {
    let raw;
    try {
      raw = fs.readFileSync(this._file, 'utf8');
    } catch (_) {
      return emptyStore();
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return emptyStore();
    }
    return normalizeStore(parsed);
  }

  _write(store) {
    const tmp = `${this._file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this._file), { recursive: true });
      const out = {};
      for (const key of Object.keys(store).sort()) out[key] = store[key];
      fs.writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`);
      fs.renameSync(tmp, this._file);
      return true;
    } catch (_) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) {}
      return false;
    }
  }
}

module.exports = {
  DEFAULT_FILE,
  cleanAlias,
  cleanTarget,
  resolveAlias,
  AliasManager,
};
