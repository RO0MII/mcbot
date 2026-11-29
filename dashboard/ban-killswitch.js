'use strict';

/**
 * Fleet-wide ban kill-switch.
 *
 * A confirmed player ban on any single bot takes every bot offline and keeps
 * them offline until a person restarts the fleet. Transient kicks, rate
 * limits, and third-person ban lines must never trip it.
 */

const BAN_RE = /\bbanned\b|\bip[- ]?banned\b/i;
const OWNER_RE = /\bbanned\s+(?:player\s+)?([A-Za-z0-9_.-]{2,16})\s+(?:for|because)\b/i;

function isBanReason(reason) {
  return BAN_RE.test(String(reason || ''));
}

/** A kick line naming another player is not this bot's ban. */
function isOwnBan(reason, botName) {
  const match = String(reason || '').match(OWNER_RE);
  if (!match) return true;
  return match[1].toLowerCase() === String(botName || '').toLowerCase();
}

function shouldTrip(reason, botName) {
  return isBanReason(reason) && isOwnBan(reason, botName);
}

const state = { active: false, source: '', reason: '', at: 0 };

function status() {
  return { active: state.active, source: state.source, reason: state.reason, at: state.at };
}

function trip(source, reason, at = Date.now()) {
  state.active = true;
  state.source = String(source || '');
  state.reason = String(reason || '').slice(0, 600);
  state.at = Number(at) || Date.now();
  return status();
}

function clear() {
  state.active = false;
  state.source = '';
  state.reason = '';
  state.at = 0;
  return status();
}

module.exports = { isBanReason, isOwnBan, shouldTrip, trip, clear, status };
