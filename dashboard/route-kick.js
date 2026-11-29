'use strict';

/**
 * A game server can ban an egress IP independently of the player account.
 * Papyrus-style servers report it as:
 *   "Your address has been blocked by suspected invasion. Remaining banishment time: 11m 9s"
 *
 * That is a route problem, not a player ban. Waiting out the banishment timer
 * on the same proxy is what makes bots disappear for minutes at a time, and
 * it must never trip the fleet-wide player-ban kill-switch. The only fix is to
 * release the pin and dial again from a different proxy address.
 */

const IP_BLOCK_RE = /(?:address|ip)\s+(?:has\s+been\s+)?(?:blocked|banned|banished)|suspected invasion|banishment time/i;
const DURATION_RE = /(?:remaining\s+)?banishment\s+time\s*:?\s*((?:\d+\s*(?:days?|hours?|minutes?|seconds?|d|h|m|s)\s*[,:]?\s*)+)/i;
const UNIT_RE = /(\d+)\s*(days?|hours?|minutes?|seconds?|d|h|m|s)/gi;

function toMs(amount, unit) {
  const n = Number(amount) || 0;
  const u = String(unit || '')[0].toLowerCase();
  if (u === 'd') return n * 24 * 60 * 60 * 1000;
  if (u === 'h') return n * 60 * 60 * 1000;
  if (u === 'm') return n * 60 * 1000;
  return n * 1000;
}

/** Return { text, ms, until } for a server-side egress-IP block, else null. */
function parseIpBlock(reason) {
  const text = String(reason || '');
  if (!IP_BLOCK_RE.test(text)) return null;
  let ms = 0;
  const match = text.match(DURATION_RE);
  if (match) {
    let part;
    UNIT_RE.lastIndex = 0;
    while ((part = UNIT_RE.exec(match[1]))) ms += toMs(part[1], part[2]);
  }
  return { text, ms, until: ms ? Date.now() + ms : 0 };
}

/** A server-side IP block is a route failure, but it is NOT a player ban. */
function isPlayerBanReason(reason) {
  return /\bbanned\b|\bbanished\b/i.test(String(reason || '')) && !parseIpBlock(reason);
}

module.exports = { parseIpBlock, isPlayerBanReason };
