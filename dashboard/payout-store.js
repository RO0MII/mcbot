'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Payout store for BananaMoney.
 *
 * All payouts go through exactly one designated bot (`payoutBotId`); this
 * module never picks a payer itself. `flushQueuedClaims()` receives an injected
 * `sendPay(mcName, amount, claim)` callback from the caller (the Discord bridge
 * in Task 9 resolves it to the payer bot only).
 *
 * Runtime JSON lives under the gitignored `dashboard/data/` directory. There is
 * no separate payout password file: `authMode` is display-only configuration.
 */

const MAX_AMOUNT = Number.MAX_SAFE_INTEGER;
// Keep the persisted claim log bounded without dropping anything that can still
// be sent. Only the oldest paid records are trimmed.
const MAX_CLAIMS = 2000;
const MAX_DISCORD_ENTRIES = 500;
const CLAIM_STATUSES = new Set(['queued', 'paying', 'paid', 'reverted']);

function cloneDefaults() {
  return {
    payoutBotId: null,
    balance: 0,
    payoutAmount: '50M',
    totalPaid: 0,
    discord: { token: '', guildId: '', channelId: '', enabled: false },
    perBotDiscord: {},
    claims: [],
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const PAYOUT_DEFAULTS = deepFreeze(cloneDefaults());

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

// ── Amounts ─────────────────────────────────────────────────────────────────

/**
 * Parse a payout amount. Accepts a number or a string with an optional
 * `k`/`m`/`b` suffix ("1.5k", "2M", "50"). Returns `null` for negatives, NaN,
 * infinities, malformed text and values that overflow the safe integer range.
 */
function parseAmount(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0 || input > MAX_AMOUNT) return null;
    return input;
  }
  if (typeof input !== 'string') return null;
  const cleaned = input.replace(/\s+/g, '').toLowerCase();
  if (!cleaned) return null;
  const match = cleaned.match(/^(\d+(?:\.\d+)?)([kmb])?$/);
  if (!match) return null;
  const multiplier = match[2] === 'k' ? 1e3 : match[2] === 'm' ? 1e6 : match[2] === 'b' ? 1e9 : 1;
  const value = Number(match[1]) * multiplier;
  if (!Number.isFinite(value) || value < 0 || value > MAX_AMOUNT) return null;
  return value;
}

function trimScaled(value) {
  return String(value);
}

/** Format a number for display with uppercase K/M/B, e.g. 1500 -> "1.5K". */
function formatAmount(input) {
  const value = typeof input === 'string' ? parseAmount(input) : Number(input);
  if (value === null || !Number.isFinite(value)) return '0';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const units = [['B', 1e9], ['M', 1e6], ['K', 1e3]];
  for (let i = 0; i < units.length; i += 1) {
    const [suffix, size] = units[i];
    if (abs >= size) {
      let rounded = Math.round((abs / size) * 100) / 100;
      // 999,999,999 must read as "1B", not "1000M".
      if (rounded >= 1000 && i > 0) {
        const [biggerSuffix, biggerSize] = units[i - 1];
        rounded = Math.round((abs / biggerSize) * 100) / 100;
        return sign + trimScaled(rounded) + biggerSuffix;
      }
      return sign + trimScaled(rounded) + suffix;
    }
  }
  const rounded = Math.round(abs * 100) / 100;
  if (rounded >= 1000) return sign + '1K';
  return sign + trimScaled(rounded);
}

// ── Names / ids ─────────────────────────────────────────────────────────────

function normalizeDiscordId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id || id.length > 64) return '';
  // Discord snowflakes are digits, but tests/harness ids may be short strings.
  if (/[\s\x00-\x1f]/.test(id)) return '';
  return id;
}

function normalizeMcName(value) {
  if (typeof value !== 'string') return '';
  const name = value.trim();
  if (!name || name.length > 32) return '';
  if (/[\x00-\x1f]/.test(name)) return '';
  return name;
}

// Comparison key: case- and whitespace-insensitive.
function claimKey(value) {
  return text(value, 64).toLowerCase().replace(/\s+/g, ' ');
}

let claimSeq = 0;

function nextClaimId() {
  claimSeq += 1;
  return `c_${Date.now().toString(36)}_${claimSeq.toString(36)}`;
}

// ── Store load / save ───────────────────────────────────────────────────────

function normalizeDiscord(raw) {
  const out = { token: '', guildId: '', channelId: '', enabled: false };
  if (!isPlainObject(raw)) return out;
  out.token = text(raw.token, 500);
  out.guildId = text(raw.guildId, 100);
  out.channelId = text(raw.channelId, 100);
  out.enabled = raw.enabled === true;
  return out;
}

function normalizeClaim(raw, index) {
  if (!isPlainObject(raw)) return null;
  const mcName = normalizeMcName(raw.mcName || raw.mcUsername);
  if (!mcName) return null;
  const amount = parseAmount(raw.amount);
  if (amount === null || amount <= 0) return null;
  return {
    id: text(raw.id, 100) || `c_loaded_${index}_${Date.now().toString(36)}`,
    discordId: normalizeDiscordId(raw.discordId),
    mcName,
    mcUsername: mcName,
    amount,
    source: text(raw.source, 32),
    status: CLAIM_STATUSES.has(raw.status) ? raw.status : 'queued',
    createdAt: text(raw.createdAt, 40) || null,
    paidAt: text(raw.paidAt, 40) || null,
    revertedAt: text(raw.revertedAt, 40) || null,
    reason: text(raw.reason, 200),
    attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
    lastError: text(raw.lastError, 200),
  };
}

function trimClaims(claims) {
  if (claims.length <= MAX_CLAIMS) return claims;
  const active = claims.filter((claim) => claim.status !== 'paid');
  const paid = claims.filter((claim) => claim.status === 'paid');
  const keepPaid = Math.max(0, MAX_CLAIMS - active.length);
  const keptPaid = paid.slice(Math.max(0, paid.length - keepPaid));
  const kept = new Set(keptPaid);
  return claims.filter((claim) => claim.status !== 'paid' || kept.has(claim));
}

/** Merge persisted data over the defaults (deep enough for both Discord maps). */
function normalizePayoutStore(raw) {
  const store = cloneDefaults();
  if (!isPlainObject(raw)) return store;

  store.payoutBotId = text(raw.payoutBotId, 100) || null;
  store.balance = nonNegativeNumber(raw.balance);
  store.totalPaid = nonNegativeNumber(raw.totalPaid);
  const payoutAmount = text(raw.payoutAmount, 32);
  store.payoutAmount = payoutAmount && parseAmount(payoutAmount) !== null ? payoutAmount : '50M';

  store.discord = normalizeDiscord(raw.discord);

  if (isPlainObject(raw.perBotDiscord)) {
    for (const [botId, cfg] of Object.entries(raw.perBotDiscord)) {
      const key = text(botId, 100);
      if (!key) continue;
      store.perBotDiscord[key] = normalizeDiscord(cfg);
      if (Object.keys(store.perBotDiscord).length >= MAX_DISCORD_ENTRIES) break;
    }
  }

  if (Array.isArray(raw.claims)) {
    store.claims = raw.claims
      .map((claim, index) => normalizeClaim(claim, index))
      .filter(Boolean);
  }
  return store;
}

/** Read the payout store, returning defaults when the file is missing/junk. */
function loadPayoutStore(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizePayoutStore(raw);
  } catch (_) {
    return normalizePayoutStore(null);
  }
}

/** Write the payout store atomically (temp file + rename), creating its dir. */
function savePayoutStore(file, data) {
  if (typeof file !== 'string' || !file) throw new TypeError('payout store file is required');
  const store = normalizePayoutStore(data);
  store.claims = trimClaims(store.claims);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* best effort */ }
    throw err;
  }
  return store;
}

// ── Claims ──────────────────────────────────────────────────────────────────

/**
 * Record a queued payout claim. Claims are one-per-Discord id and one-per-MC
 * name (case/whitespace-insensitive); reverted claims free their slot.
 */
function createClaim(store, input = {}) {
  if (!store || !Array.isArray(store.claims)) {
    return { ok: false, claim: null, error: 'invalid-store' };
  }
  const discordId = normalizeDiscordId(input.discordId);
  const mcName = normalizeMcName(input.mcName);
  if (!discordId) return { ok: false, claim: null, error: 'invalid-discord-id' };
  if (!mcName) return { ok: false, claim: null, error: 'invalid-name' };
  const amount = parseAmount(input.amount);
  if (amount === null || amount <= 0) return { ok: false, claim: null, error: 'invalid-amount' };

  const discordKey = claimKey(discordId);
  const mcKey = claimKey(mcName);
  for (const existing of store.claims) {
    if (!existing || existing.status === 'reverted') continue;
    if (discordKey && claimKey(existing.discordId) === discordKey) {
      return { ok: false, claim: null, error: 'duplicate-discord-id' };
    }
    if (mcKey && claimKey(existing.mcName || existing.mcUsername) === mcKey) {
      return { ok: false, claim: null, error: 'duplicate-mc-name' };
    }
  }

  const claim = {
    id: nextClaimId(),
    discordId,
    mcName,
    mcUsername: mcName,
    amount,
    source: text(input.source, 32),
    status: 'queued',
    createdAt: new Date().toISOString(),
    paidAt: null,
    revertedAt: null,
    reason: '',
    attempts: 0,
    lastError: '',
  };
  store.claims.push(claim);
  return { ok: true, claim, error: null };
}

/**
 * Single immediate payout. With `payerOnline === false` the payment is stored
 * as one queued claim for the designated payer; otherwise the caller performs
 * the direct payment and no claim is created.
 */
function directPay(store, input = {}) {
  const mcName = normalizeMcName(input.mcName);
  if (!mcName) return { ok: false, error: 'invalid-name' };
  const amount = parseAmount(input.amount);
  if (amount === null || amount <= 0) return { ok: false, error: 'invalid-amount' };

  if (input.payerOnline === false) {
    const result = createClaim(store, {
      discordId: `direct:${claimKey(mcName)}`,
      mcName,
      amount,
      source: 'direct',
    });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: false, error: 'payer-offline' };
  }
  return { ok: true, error: null };
}

function errorMessage(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message.slice(0, 200);
  return String(err === undefined ? 'send-failed' : err).slice(0, 200);
}

function markPaid(claim) {
  claim.status = 'paid';
  claim.paidAt = new Date().toISOString();
  claim.lastError = '';
}

/**
 * Send every currently-queued claim through `sendPay(mcName, amount, claim)`.
 *
 * A claim is marked `paying` before the callback runs so a second flush cannot
 * pick it up. Success marks it `paid`; a false result or throw restores it to
 * `queued` for the next attempt. Paid claims are never resent. `sendPay` may
 * return a boolean or a thenable boolean; a Promise is returned only when at
 * least one callback was asynchronous.
 *
 * The caller decides when the designated payer (`store.payoutBotId`) is
 * online; without one, nothing is sent.
 */
function flushQueuedClaims(store, sendPay) {
  if (!store || !Array.isArray(store.claims)) return { sent: 0, failed: 0, error: 'invalid-store' };
  if (!store.payoutBotId) return { sent: 0, failed: 0, error: 'no-payer' };
  if (typeof sendPay !== 'function') throw new TypeError('sendPay must be a function');

  const queued = store.claims.filter((claim) => claim && claim.status === 'queued');
  const pending = [];
  const summary = { sent: 0, failed: 0 };
  let sent = 0;
  let failed = 0;

  const settle = (claim, ok, err) => {
    if (ok === true) {
      markPaid(claim);
      sent += 1;
    } else {
      claim.status = 'queued';
      claim.lastError = err ? errorMessage(err) : 'send-failed';
      failed += 1;
    }
    summary.sent = sent;
    summary.failed = failed;
  };

  for (const claim of queued) {
    if (claim.status !== 'queued') continue;
    claim.status = 'paying';
    claim.attempts = (Number(claim.attempts) || 0) + 1;
    claim.lastError = '';
    let result;
    try {
      result = sendPay(claim.mcName || claim.mcUsername, claim.amount, claim);
    } catch (err) {
      settle(claim, false, err);
      continue;
    }
    if (result && typeof result.then === 'function') {
      pending.push(Promise.resolve(result).then(
        (ok) => settle(claim, ok === true),
        (err) => settle(claim, false, err),
      ));
      continue;
    }
    settle(claim, result === true);
  }

  summary.sent = sent;
  summary.failed = failed;
  if (pending.length) {
    return Promise.all(pending).then(() => ({ sent: summary.sent, failed: summary.failed }));
  }
  return summary;
}

/**
 * Admin cancellation only. Queries never revert a claim on a send failure, so
 * a failed payment stays queued and is retried by the next flush.
 */
function revertClaim(store, id, reason) {
  if (!store || !Array.isArray(store.claims)) return { ok: false, error: 'invalid-store' };
  const claimId = text(id, 100);
  if (!claimId) return { ok: false, error: 'invalid-id' };
  const claim = store.claims.find((entry) => entry && entry.id === claimId);
  if (!claim) return { ok: false, error: 'not-found' };
  if (claim.status === 'paid') return { ok: false, error: 'already-paid' };
  if (claim.status === 'paying') return { ok: false, error: 'in-flight' };
  claim.status = 'reverted';
  claim.reason = text(reason, 200);
  claim.revertedAt = new Date().toISOString();
  return { ok: true, claim };
}

module.exports = {
  PAYOUT_DEFAULTS,
  parseAmount,
  formatAmount,
  loadPayoutStore,
  savePayoutStore,
  createClaim,
  directPay,
  flushQueuedClaims,
  revertClaim,
};
