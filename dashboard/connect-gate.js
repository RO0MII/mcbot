'use strict';

// Velocity rate-limits joins per egress IP ("You are logging in too fast").
// The gate is therefore per proxy IP, not global: two bots on different routes
// may dial together, but two bots sharing one IP must be spaced out.

const IP_GAP_MS = 30000;
// Velocity says a throttled address should retry in a few seconds. The server
// text must never turn into a multi-minute global pause: each egress IP gets
// its own short cool-off, capped so one limiter hit cannot park the fleet.
const THROTTLE_STEPS = [5000, 10000, 15000, 20000, 30000];
const nextByIp = new Map();
const blockedByIp = new Map();
let blockedUntil = 0;

function rateLimitDelay(hits) {
  const n = Math.max(1, Number(hits) || 1);
  return THROTTLE_STEPS[Math.min(n - 1, THROTTLE_STEPS.length - 1)];
}

function time(now) {
  const t = Number(now);
  return Number.isFinite(t) ? t : Date.now();
}

function keyOf(ip) {
  return String(ip || 'default');
}

/** Milliseconds before this IP may dial. Does not reserve anything. */
function waitFor(ip, now) {
  const t = time(now);
  const key = keyOf(ip);
  return Math.max(0, Math.max(nextByIp.get(key) || 0, blockedByIp.get(key) || 0, blockedUntil) - t);
}

/** Reserve the next slot for this IP and return how long to wait before dialling. */
function take(ip, now) {
  const t = time(now);
  const key = keyOf(ip);
  const at = Math.max(t, nextByIp.get(key) || 0, blockedByIp.get(key) || 0, blockedUntil);
  nextByIp.set(key, at + IP_GAP_MS);
  return at - t;
}

/** Global pause. Reserved for a confirmed player ban, where the fleet really
 *  must stop; a proxy-IP rate limit uses blockIp instead. */
function block(ms, now) {
  const delay = Math.max(0, Number(ms) || 0);
  blockedUntil = Math.max(blockedUntil, time(now) + delay);
}

/** Cool only the egress IP the server complained about. Other bots on other
 *  routes keep connecting, which is the difference between one short retry
 *  and the whole fleet sitting offline for minutes. */
function blockIp(ip, ms, now) {
  const delay = Math.max(0, Number(ms) || 0);
  const key = keyOf(ip);
  blockedByIp.set(key, Math.max(blockedByIp.get(key) || 0, time(now) + delay));
}

function clearIpBlock(ip) {
  blockedByIp.delete(keyOf(ip));
}

function reset() {
  nextByIp.clear();
  blockedByIp.clear();
  blockedUntil = 0;
}

module.exports = { IP_GAP_MS, take, waitFor, block, blockIp, clearIpBlock, rateLimitDelay, reset };
