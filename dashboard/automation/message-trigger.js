'use strict';

/*
 * Message trigger matching.
 *
 * A trigger is a plain description, not a live object:
 *   { matchType, pattern, ignoreCase, source }
 *
 * `matchType` is `exact|contains|startsWith|regex`; `source` is
 * `chat|system|all`. Matching is deliberately side-effect free so the script
 * manager can evaluate cooldown and safety before anything is sent.
 */

const MATCH_TYPES = Object.freeze(['exact', 'contains', 'startsWith', 'regex']);
const MATCH_TYPE_LOOKUP = Object.freeze({
  exact: 'exact',
  contains: 'contains',
  startswith: 'startsWith',
  regex: 'regex',
});
const SOURCES = Object.freeze(['chat', 'system', 'all']);
const PATTERN_MAX = 500;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function cleanPattern(value) {
  if (typeof value !== 'string') return null;
  const pattern = value.replace(CONTROL_CHARS, '').trim();
  if (!pattern || pattern.length > PATTERN_MAX) return null;
  return pattern;
}

// Normalize an untrusted trigger description. Returns null rather than
// guessing when the shape is unusable, so a broken script is rejected instead
// of silently matching everything.
function normalizeTrigger(trigger) {
  if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) return null;
  const pattern = cleanPattern(trigger.pattern);
  if (!pattern) return null;

  const rawMatchType = typeof trigger.matchType === 'string'
    ? trigger.matchType.trim().toLowerCase()
    : 'contains';
  const matchType = MATCH_TYPE_LOOKUP[rawMatchType];
  if (!matchType) return null;

  const source = typeof trigger.source === 'string'
    ? trigger.source.trim().toLowerCase()
    : 'all';
  if (!SOURCES.includes(source)) return null;

  return {
    pattern,
    matchType,
    ignoreCase: trigger.ignoreCase !== false,
    source,
  };
}

function compileRegex(trigger) {
  if (!trigger || trigger.matchType !== 'regex' || typeof trigger.pattern !== 'string') {
    return null;
  }
  try {
    return new RegExp(trigger.pattern, trigger.ignoreCase === false ? '' : 'i');
  } catch (_) {
    return null;
  }
}

function matchTrigger(trigger, message, source) {
  const normalized = normalizeTrigger(trigger);
  if (!normalized) return false;

  const messageSource = typeof source === 'string' && source ? source : 'chat';
  if (normalized.source !== 'all' && normalized.source !== messageSource) return false;

  const text = typeof message === 'string' ? message : String(message == null ? '' : message);
  const ignoreCase = normalized.ignoreCase;
  const pattern = normalized.pattern;

  switch (normalized.matchType) {
    case 'exact': {
      const a = ignoreCase ? text.toLowerCase() : text;
      const b = ignoreCase ? pattern.toLowerCase() : pattern;
      return a === b;
    }
    case 'startsWith': {
      const a = ignoreCase ? text.toLowerCase() : text;
      const b = ignoreCase ? pattern.toLowerCase() : pattern;
      return a.startsWith(b);
    }
    case 'regex': {
      const re = compileRegex(normalized);
      return re ? re.test(text) : false;
    }
    case 'contains':
    default: {
      const a = ignoreCase ? text.toLowerCase() : text;
      const b = ignoreCase ? pattern.toLowerCase() : pattern;
      return a.includes(b);
    }
  }
}

// mineflayer's `messagestr` position maps onto the trigger source vocabulary.
// `game_info` is action-bar noise and is never treated as chat.
function sourceFromPosition(position) {
  return position === 'system' ? 'system' : 'chat';
}

// Player name from a classic `<name> message` chat line, or null.
function playerFromMessage(message) {
  if (typeof message !== 'string') return null;
  const match = message.match(/^<([^>]+)>\s*(.*)$/);
  return match ? match[1] : null;
}

module.exports = {
  MATCH_TYPES,
  SOURCES,
  normalizeTrigger,
  compileRegex,
  matchTrigger,
  sourceFromPosition,
  playerFromMessage,
};
