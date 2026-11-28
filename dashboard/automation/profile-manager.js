'use strict';

/*
 * Named coordinate profiles for the bone collector.
 *
 * The store is runtime-only: `dashboard/data/profiles.json` is gitignored and
 * is written atomically so a crash cannot leave a half-written file. Profiles
 * are a flat `{ name: { x, y, z } }` map; the file is re-read on every call so
 * another process/edit is picked up without a restart.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'profiles.json');
const NAME_MAX = 40;
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

function cleanName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.replace(CONTROL_CHARS, '').trim();
  if (!trimmed || trimmed.length > NAME_MAX) return null;
  if (RESERVED_NAMES.has(trimmed)) return null;
  return trimmed;
}

function numberValue(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}

function cleanCoords(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const x = numberValue(value.x);
  const y = numberValue(value.y);
  const z = numberValue(value.z);
  if (![x, y, z].every(Number.isFinite)) return null;
  return { x, y, z };
}

function emptyStore() {
  return Object.create(null);
}

class ProfileManager {
  constructor(file = DEFAULT_FILE) {
    this._file = typeof file === 'string' && file.trim() ? file : DEFAULT_FILE;
  }

  list() {
    return Object.keys(this._read()).sort();
  }

  load(name) {
    const key = cleanName(name);
    if (!key) return null;
    const coords = this._read()[key];
    return coords ? { x: coords.x, y: coords.y, z: coords.z } : null;
  }

  save(name, coords) {
    const key = cleanName(name);
    const point = cleanCoords(coords);
    if (!key || !point) return false;
    const store = this._read();
    store[key] = point;
    return this._write(store);
  }

  delete(name) {
    const key = cleanName(name);
    if (!key) return false;
    const store = this._read();
    if (!Object.prototype.hasOwnProperty.call(store, key)) return false;
    delete store[key];
    return this._write(store);
  }

  _read() {
    const store = emptyStore();
    let raw;
    try {
      raw = fs.readFileSync(this._file, 'utf8');
    } catch (_) {
      return store;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return store;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return store;
    for (const name of Object.keys(parsed)) {
      const key = cleanName(name);
      const point = cleanCoords(parsed[name]);
      if (key && point) store[key] = point;
    }
    return store;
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
  ProfileManager,
  cleanName,
  cleanCoords,
};
