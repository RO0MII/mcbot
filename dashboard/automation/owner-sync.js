'use strict';

/*
 * Movement and TPA ownership for one ManagedBot.
 *
 * These helpers are the only place Task 7 changes the trusted-player TPA flags
 * or the AFK movement flags. They are deliberately defensive: the tests use
 * plain objects, and a bot mid-shutdown may be missing optional timers.
 *
 * Movement has one owner at a time:
 *   - `'mining'` cancels the pending /afk sequence and pauses the AFK walker.
 *   - `'afk'` releases mining, then either stays at the learned arena or asks
 *     the existing AFK scheduler to start.
 *
 * TPA has one owner at a time:
 *   - `'killer'` clears every trusted-flow artefact and blocks the trusted
 *     watcher and the /tpa queue.
 *   - `'trusted'` releases the block.
 *   - `'none'` keeps the block.
 *
 * `_maybeAcceptTpa()` in server.js checks the resulting bot-level gate, so the
 * trusted flow can never run alongside the killer clicker.
 */

const { loadDiggingPlugin } = require('./mine-and-sell');

const KILLER_MODES = new Set(['main', 'send']);
const TRUSTED_TPA_PLAYER = 'RO0MII';

function clearTimer(timer, clear) {
  if (!timer) return null;
  try {
    clear(timer);
  } catch (_) {
    // A fake/expired timer in a test or during teardown is harmless.
  }
  return null;
}

// True only when the killer has everything it needs to actually accept a
// request: the module switch on, an executable mode (main/send), and a
// non-empty target that is not the trusted TPA player. A bare
// `{ tpKiller: true }` must not suppress the trusted watcher.
function resolveKillerOwner(cfg) {
  const source = cfg && typeof cfg === 'object' ? cfg : {};
  if (!source.tpKiller) return { enabled: false, reason: 'disabled' };

  const mode = typeof source.tpKillMode === 'string' ? source.tpKillMode.trim().toLowerCase() : '';
  if (!KILLER_MODES.has(mode)) return { enabled: false, reason: 'missing-mode' };

  const target = typeof source.tpKillTarget === 'string' ? source.tpKillTarget.trim() : '';
  if (!target) return { enabled: false, reason: 'missing-target' };
  if (target.toLowerCase() === TRUSTED_TPA_PLAYER.toLowerCase()) {
    return { enabled: false, reason: 'trusted-target' };
  }
  return { enabled: true, reason: 'enabled' };
}

function syncMovementOwner(bot, owner) {
  if (!bot || typeof bot !== 'object') return;

  if (owner === 'mining') {
    // Cancel the /afk countdown and any arena walk before the mining module
    // takes over. Without this, two writers could drive movement at once.
    if (typeof bot._cancelAfkSequence === 'function') {
      try { bot._cancelAfkSequence(); } catch (_) {}
    }
    bot._afkWalkActive = false;
    bot._miningMovement = true;
    bot._afkWalkPaused = true;
    return;
  }

  // Any non-mining owner means AFK owns movement again.
  bot._miningMovement = false;
  bot._afkWalkPaused = false;

  if (typeof bot._atLearnedArena === 'function' && bot._atLearnedArena()) {
    if (typeof bot._stayAtLearnedArena === 'function') {
      try { bot._stayAtLearnedArena(); } catch (_) {}
    }
    return;
  }
  if (typeof bot._scheduleAutoAfk === 'function') {
    try { bot._scheduleAutoAfk(); } catch (_) {}
  }
}

function syncTpaOwner(bot, owner) {
  if (!bot || typeof bot !== 'object') return;

  if (owner === 'killer') {
    // Stop the trusted clicker and the restore watcher before the killer owns
    // the same request. Every field below is also cleared by the normal
    // reconnect path; doing it here makes the hand-off deterministic.
    bot._tpaClickTimer = clearTimer(bot._tpaClickTimer, clearTimeout);
    bot._tpaClickUntil = 0;
    if (typeof bot._clearTpaPlaceTimer === 'function') {
      try { bot._clearTpaPlaceTimer(); } catch (_) {}
    }
    bot._tpaPlaceTimer = clearTimer(bot._tpaPlaceTimer, clearInterval);
    bot._tpaPlacePending = false;
    bot._tpaPlaceIsRestore = false;
    bot._tpaPlaceUntil = 0;
    bot._awaitingTpaRestore = false;
    if (typeof bot._stopTpaRestore === 'function') {
      try { bot._stopTpaRestore(); } catch (_) {}
    }
    bot._tpaRestoreTimer = clearTimer(bot._tpaRestoreTimer, clearInterval);
    bot._tpaQueueBlocked = true;
    bot._tpaOwner = 'killer';
    return;
  }

  bot._tpaOwner = owner === 'trusted' ? 'trusted' : 'none';
  // The caller only passes 'trusted' after resolveTpaOwner() decided the
  // killer is off. 'none' is the safe default and keeps the trusted watcher
  // and the queue blocked.
  bot._tpaQueueBlocked = owner !== 'trusted';
}

module.exports = {
  resolveKillerOwner,
  syncMovementOwner,
  syncTpaOwner,
  loadDiggingPlugin,
};
