'use strict';

/*
 * Authenticated automation/payout API handler.
 *
 * `automationApiResponse(pathname, method, body, ctx)` is a pure request
 * adapter: server.js keeps `isAuthed()` and the bot-existence check in front of
 * it, then writes `{ code, payload }` with its existing `json()` helper.
 *
 * ctx:
 *   manager        — the live manager (`{ bots: Map, groups: Map }`)
 *   payoutStore    — the single process-wide payout store object
 *   payoutBridge   — the Task 9 bridge (unused here, kept for server symmetry)
 *   sendPay        — server-owned payer function; literal `true` on success
 *   broadcast      — optional `(type, payload)` SSE emitter
 *   save           — optional `saveConfigs()` for bot records
 *   savePayout     — optional `savePayoutStore()` adapter
 *   aliases        — optional shared AliasManager
 *   profiles       — optional shared ProfileManager (script start deps)
 *   restartDiscord — optional `(botId|null)` Discord client lifecycle hook
 *   flushPayout    — optional queued-claim flush hook
 *
 * This module never authenticates, never touches proxy/connect state, and never
 * exposes a stored Discord token: responses are always masked.
 */

const {
  automationPublic,
  normalizeAutomationPatch,
} = require('./config');
const { cleanAlias, cleanTarget } = require('./alias-manager');
const {
  directPay,
  parseAmount,
  formatAmount,
} = require('../payout-store');

const AUTH_MODES = ['offline', 'microsoft'];
const PATCH_KEYS = ['patch', 'automation'];

function ok(payload, code = 200) {
  return { code, payload };
}

function fail(code, error) {
  return { code, payload: { error } };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function has(body, key) {
  return isObject(body) && Object.prototype.hasOwnProperty.call(body, key);
}

function getBot(ctx, id) {
  const bots = ctx && ctx.manager && ctx.manager.bots;
  return bots && typeof bots.get === 'function' ? (bots.get(id) || null) : null;
}

function nonNegative(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function maskToken(token) {
  return typeof token === 'string' && token.trim() ? '********' : '';
}

function maskDiscord(cfg) {
  const source = isObject(cfg) ? cfg : {};
  return {
    token: maskToken(source.token),
    guildId: text(source.guildId, 100),
    channelId: text(source.channelId, 100),
    enabled: source.enabled === true,
  };
}

function mergedDiscord(current, incoming) {
  const base = isObject(current) ? current : {};
  const next = maskDiscord(base);
  next.token = typeof base.token === 'string' ? base.token : '';
  next.guildId = typeof base.guildId === 'string' ? base.guildId : '';
  next.channelId = typeof base.channelId === 'string' ? base.channelId : '';
  next.enabled = base.enabled === true;
  if (!isObject(incoming)) return next;

  if (has(incoming, 'token')) {
    // The UI echoes the mask to mean "keep the stored token".
    if (incoming.token !== '********') next.token = text(incoming.token, 500);
  }
  if (has(incoming, 'guildId')) next.guildId = text(incoming.guildId, 100);
  if (has(incoming, 'channelId')) next.channelId = text(incoming.channelId, 100);
  if (has(incoming, 'enabled')) next.enabled = incoming.enabled === true;
  return next;
}

function authModeFor(store, ctx) {
  const payer = store && store.payoutBotId ? getBot(ctx, store.payoutBotId) : null;
  if (payer && isObject(payer._automation) && typeof payer._automation.authMode === 'string') {
    return payer._automation.authMode;
  }
  if (store && AUTH_MODES.includes(store.authMode)) return store.authMode;
  return 'offline';
}

/**
 * UI-safe payout state: canonical fields, masked tokens and the full claim log.
 * Never include a raw `discord.token` / `perBotDiscord[].token`.
 */
function payoutPublic(store, ctx = {}) {
  const source = isObject(store) ? store : {};
  const perBot = {};
  if (isObject(source.perBotDiscord)) {
    for (const [botId, cfg] of Object.entries(source.perBotDiscord)) perBot[botId] = maskDiscord(cfg);
  }
  const payer = source.payoutBotId ? getBot(ctx, source.payoutBotId) : null;
  return {
    payoutBotId: text(source.payoutBotId, 100) || null,
    balance: nonNegative(source.balance) || 0,
    payoutAmount: typeof source.payoutAmount === 'string' && source.payoutAmount
      ? source.payoutAmount
      : '50M',
    totalPaid: nonNegative(source.totalPaid) || 0,
    authMode: authModeFor(source, ctx),
    payerOnline: Boolean(payer && payer.status === 'online'),
    discord: maskDiscord(source.discord),
    perBotDiscord: perBot,
    claims: Array.isArray(source.claims) ? source.claims.map((claim) => Object.assign({}, claim)) : [],
  };
}

function persist(ctx, store) {
  if (typeof ctx.savePayout === 'function') ctx.savePayout(store);
  else if (typeof ctx.save === 'function') ctx.save();
}

function broadcast(ctx, type, payload) {
  if (typeof ctx.broadcast === 'function') {
    try { ctx.broadcast(type, payload); } catch (_) { /* SSE is best effort */ }
  }
}

function fireRestart(ctx, kind) {
  if (typeof ctx.restartDiscord !== 'function') return;
  try {
    const pending = ctx.restartDiscord(kind);
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch (_) { /* the server logs lifecycle failures itself */ }
}

function scriptManagerFor(bot) {
  if (!bot) return null;
  if (typeof bot._ensureAutomationModules === 'function') {
    try {
      const modules = bot._ensureAutomationModules();
      if (modules && modules.scripts) return modules.scripts;
    } catch (_) { /* fall through */ }
  }
  return bot._automationModules && bot._automationModules.scripts
    ? bot._automationModules.scripts
    : null;
}

function automationPatch(body) {
  if (!isObject(body)) return body;
  for (const key of PATCH_KEYS) {
    if (isObject(body[key])) return body[key];
  }
  return body;
}

// ── Per-family handlers ────────────────────────────────────────────────────

function handleAutomation(botId, method, body, ctx) {
  const bot = getBot(ctx, botId);

  if (method === 'GET') {
    if (!bot) return fail(404, 'Bot not found.');
    return ok({ botId, automation: automationPublic(bot._automation) });
  }

  if (method !== 'POST') return fail(404, 'Not found.');

  const normalized = normalizeAutomationPatch(automationPatch(body));
  if (!normalized.ok) return fail(400, normalized.error);

  // A missing bot is only reachable through the helper's direct contract; the
  // real server route 404s first. Still return the normalized patch so callers
  // never see a partial config.
  if (!bot) {
    return ok({ ok: true, botId, automation: automationPublic(normalized.patch) });
  }

  try {
    // updateConfig() is the canonical automation writer (Task 7 hook).
    bot.updateConfig({ automation: normalized.patch });
  } catch (err) {
    return fail(400, err && err.message ? err.message : 'Automation update failed.');
  }
  if (typeof ctx.save === 'function') {
    try { ctx.save(); } catch (_) { /* saveConfigs logs its own failure */ }
  }
  if (typeof bot._syncAutomation === 'function') {
    try { bot._syncAutomation(); } catch (_) { /* module warnings are logged by the bot */ }
  }

  const automation = automationPublic(bot._automation);
  broadcast(ctx, 'automation', { botId, automation });
  const payload = { ok: true, botId, automation };
  if (typeof bot.public === 'function') payload.bot = bot.public();
  return ok(payload);
}

function handleScripts(botId, method, body, ctx) {
  const bot = getBot(ctx, botId);
  if (!bot) return fail(404, 'Bot not found.');
  const scripts = scriptManagerFor(bot);
  if (!scripts) return fail(409, 'Script manager unavailable for this bot.');

  if (method === 'GET') return ok({ botId, scripts: scripts.list() });

  if (method !== 'POST') return fail(404, 'Not found.');

  const spec = isObject(body) && isObject(body.script) ? body.script : body;
  let id;
  try {
    id = scripts.register(spec);
  } catch (err) {
    return fail(400, err && err.message ? err.message : 'Invalid script.');
  }
  if (!id) return fail(400, 'Invalid script.');
  const list = scripts.list();
  broadcast(ctx, 'script', { botId, action: 'add', id, scripts: list });
  return ok({ ok: true, botId, id, scripts: list });
}

function handleScriptAction(botId, action, body, ctx) {
  const bot = getBot(ctx, botId);
  if (!bot) return fail(404, 'Bot not found.');
  const scripts = scriptManagerFor(bot);
  if (!scripts) return fail(409, 'Script manager unavailable for this bot.');

  const name = typeof action === 'string' ? action.trim().toLowerCase() : '';
  const id = isObject(body) ? text(body.id || body.scriptId, 100) : '';

  try {
    if (name === 'reload') {
      scripts.reload();
    } else if (name === 'start') {
      scripts.start(bot, bot._automation || {});
    } else if (name === 'stop') {
      scripts.stop();
    } else if (name === 'enable' || name === 'disable' || name === 'delete') {
      if (!id) return fail(400, 'A script id is required.');
      const changed = scripts[name](id);
      if (!changed) return fail(404, 'Script not found.');
    } else {
      return fail(400, `Unknown script action: ${name}`);
    }
  } catch (err) {
    return fail(400, err && err.message ? err.message : 'Script action failed.');
  }

  const list = scripts.list();
  broadcast(ctx, 'script', { botId, action: name, id: id || null, scripts: list });
  return ok({ ok: true, botId, action: name, scripts: list });
}

function aliasesPayload(ctx) {
  const aliases = ctx && ctx.aliases;
  if (!aliases || typeof aliases.list !== 'function') return [];
  try { return aliases.list(); } catch (_) { return []; }
}

function handleAliases(method, body, ctx) {
  if (method === 'GET') return ok({ aliases: aliasesPayload(ctx) });
  if (method !== 'PUT') return fail(404, 'Not found.');

  const aliases = ctx && ctx.aliases;
  const action = isObject(body) ? text(body.action, 20).toLowerCase() : '';

  if (action === 'reload') {
    if (!aliases || typeof aliases.reload !== 'function') return fail(503, 'Alias store unavailable.');
    aliases.reload();
    const list = aliasesPayload(ctx);
    broadcast(ctx, 'script', { action: 'reload', aliases: list });
    return ok({ ok: true, aliases: list });
  }

  const rawAlias = isObject(body) ? (body.alias != null ? body.alias : body.shortcut) : '';

  if (action === 'delete' || action === 'remove') {
    if (typeof rawAlias !== 'string' || !rawAlias.trim()) return fail(400, 'An alias is required.');
    if (!aliases || typeof aliases.delete !== 'function') return fail(503, 'Alias store unavailable.');
    const deleted = aliases.delete(rawAlias.trim());
    const list = aliasesPayload(ctx);
    broadcast(ctx, 'script', { action: 'delete', alias: rawAlias.trim(), aliases: list });
    return ok({ ok: true, deleted, aliases: list });
  }

  // Add: validate through AliasManager's canonical cleaners. This rejects the
  // four protected meta commands (`!quit`, `!setlogin`, `!linkdc`, `!reload`)
  // before any store is touched, so the failure is a 400 even without ctx.aliases.
  const alias = cleanAlias(rawAlias);
  const target = cleanTarget(isObject(body) ? (body.text != null ? body.text : (body.command != null ? body.command : body.target)) : null);
  if (!alias || !target) return fail(400, 'Alias or command is not allowed.');
  if (!aliases || typeof aliases.add !== 'function') return fail(503, 'Alias store unavailable.');
  if (!aliases.add(alias, target)) return fail(400, 'Alias could not be saved.');

  const list = aliasesPayload(ctx);
  broadcast(ctx, 'script', { action: 'add', alias, aliases: list });
  return ok({ ok: true, alias, aliases: list });
}

function handlePayout(method, body, ctx) {
  if (method === 'GET') {
    if (!isObject(ctx.payoutStore)) return fail(503, 'Payout store unavailable.');
    return ok({ payout: payoutPublic(ctx.payoutStore, ctx) });
  }
  if (method !== 'POST') return fail(404, 'Not found.');

  const action = isObject(body) ? text(body.action, 20).toLowerCase() : '';
  if (action === 'update') return handlePayoutUpdate(body, ctx);
  if (action === 'pay') return handlePayoutPay(body, ctx);
  if (action === 'link') return handlePayoutLink(body, ctx);
  return fail(400, 'Unknown payout action.');
}

function handlePayoutUpdate(body, ctx) {
  const store = ctx.payoutStore;
  if (!isObject(store)) return fail(503, 'Payout store unavailable.');

  // Validate every supplied field before mutating anything, so a 400 can never
  // leave an unpersisted partial update (for example a changed payoutBotId).
  const nextPayoutBotId = has(body, 'payoutBotId')
    ? (text(body.payoutBotId, 100) || null)
    : store.payoutBotId;

  let nextBalance;
  if (has(body, 'balance')) {
    nextBalance = nonNegative(body.balance);
    if (nextBalance === null) return fail(400, 'Invalid balance.');
  }
  let nextTotalPaid;
  if (has(body, 'totalPaid')) {
    nextTotalPaid = nonNegative(body.totalPaid);
    if (nextTotalPaid === null) return fail(400, 'Invalid total paid.');
  }
  let nextPayoutAmount;
  if (has(body, 'payoutAmount')) {
    const amount = parseAmount(body.payoutAmount);
    if (amount === null || amount <= 0) return fail(400, 'Invalid payout amount.');
    nextPayoutAmount = String(body.payoutAmount).trim();
  }
  let nextAuthMode;
  if (has(body, 'authMode')) {
    nextAuthMode = text(body.authMode, 20).toLowerCase();
    if (!AUTH_MODES.includes(nextAuthMode)) return fail(400, 'Invalid auth mode.');
  }
  const nextDiscord = isObject(body.discord) ? mergedDiscord(store.discord, body.discord) : null;

  // All supplied fields are valid: apply them atomically.
  if (has(body, 'payoutBotId')) store.payoutBotId = nextPayoutBotId;
  if (has(body, 'balance')) store.balance = nextBalance;
  if (has(body, 'totalPaid')) store.totalPaid = nextTotalPaid;
  if (has(body, 'payoutAmount')) store.payoutAmount = nextPayoutAmount;
  if (nextDiscord) store.discord = nextDiscord;

  if (nextAuthMode) {
    // Display-only: the canonical value lives on the designated payer bot's
    // automation config (Task 8 deliberately left authMode out of payout.json).
    store.authMode = nextAuthMode;
    const payer = nextPayoutBotId ? getBot(ctx, nextPayoutBotId) : null;
    if (payer && typeof payer.updateConfig === 'function') {
      try { payer.updateConfig({ automation: { authMode: nextAuthMode } }); } catch (_) { /* keep display mode */ }
      if (typeof ctx.save === 'function') {
        try { ctx.save(); } catch (_) { /* saveConfigs logs its own failure */ }
      }
    }
  }

  persist(ctx, store);
  // A Discord config change through the general update action must also apply
  // to the live bridge, exactly like the dedicated link action.
  if (nextDiscord) fireRestart(ctx, null);
  broadcast(ctx, 'payout', { payout: payoutPublic(store, ctx) });
  return ok({ ok: true, payout: payoutPublic(store, ctx) });
}

function queuedClaim(store, mcName) {
  const wanted = String(mcName || '').toLowerCase();
  const claims = Array.isArray(store && store.claims) ? store.claims : [];
  for (let i = claims.length - 1; i >= 0; i -= 1) {
    const claim = claims[i];
    if (!claim || (claim.status !== 'queued' && claim.status !== 'paying')) continue;
    if (String(claim.mcName || claim.mcUsername || '').toLowerCase() === wanted) return claim;
  }
  return null;
}

function handlePayoutPay(body, ctx) {
  const store = ctx.payoutStore;
  if (!isObject(store)) return fail(503, 'Payout store unavailable.');

  const mcName = text(
    has(body, 'mcName') ? body.mcName : (has(body, 'mcUsername') ? body.mcUsername : body.username),
    32,
  );
  if (!mcName) return fail(400, 'A Minecraft username is required.');

  const rawAmount = has(body, 'amount') ? body.amount : store.payoutAmount;
  const amount = parseAmount(rawAmount);
  if (amount === null || amount <= 0) return fail(400, 'Invalid payout amount.');

  // Never send a second payment while this MC name already has an active
  // claim; the later flush would pay the same player again.
  const pending = queuedClaim(store, mcName);
  if (pending) {
    return ok({
      ok: false,
      error: 'pending-claim',
      mcName,
      amount,
      claim: Object.assign({}, pending),
    }, 409);
  }

  // Refuse to overspend instead of clamping the balance to zero.
  if (typeof store.balance === 'number' && Number.isFinite(store.balance) && store.balance < amount) {
    return fail(400, 'Insufficient balance.');
  }

  const payer = store.payoutBotId ? getBot(ctx, store.payoutBotId) : null;
  const payerOnline = Boolean(payer && payer.status === 'online');

  let result;
  try {
    result = directPay(store, { mcName, amount, payerOnline });
  } catch (err) {
    return fail(400, err && err.message ? err.message : 'Payout failed.');
  }

  if (result.ok) {
    let sent = false;
    try { sent = typeof ctx.sendPay === 'function' && ctx.sendPay(mcName, amount) === true; } catch (_) { sent = false; }

    if (sent) {
      // Immediate payment has no claim, so credit here exactly once. Flushed
      // claims are credited by the server's paid-transition accounting.
      store.balance = Math.max(0, (nonNegative(store.balance) || 0) - amount);
      store.totalPaid = (nonNegative(store.totalPaid) || 0) + amount;
      persist(ctx, store);
      broadcast(ctx, 'payout', { payout: payoutPublic(store, ctx) });
      return ok({ ok: true, paid: true, mcName, amount });
    }

    // Normal send failure: keep the claim queued (Task 8 semantics), never
    // revert it, and never credit the balance.
    try {
      directPay(store, { mcName, amount, payerOnline: false });
    } catch (_) { /* the caller still gets the queued response */ }
  } else if (result.error !== 'payer-offline') {
    return fail(400, result.error || 'Payout failed.');
  }

  persist(ctx, store);
  const claim = queuedClaim(store, mcName);
  broadcast(ctx, 'payout', { payout: payoutPublic(store, ctx) });
  return ok({
    ok: true,
    queued: true,
    error: result.ok ? 'send-failed' : 'payer-offline',
    mcName,
    amount,
    claim: claim ? Object.assign({}, claim) : null,
  }, 202);
}

function handlePayoutLink(body, ctx) {
  const store = ctx.payoutStore;
  if (!isObject(store)) return fail(503, 'Payout store unavailable.');

  const next = mergedDiscord(store.discord, body);
  if (next.enabled && !next.token) return fail(400, 'A Discord token is required to enable the payout bridge.');
  store.discord = next;

  persist(ctx, store);
  fireRestart(ctx, null);
  broadcast(ctx, 'payout', { payout: payoutPublic(store, ctx) });
  broadcast(ctx, 'discord', { botId: null, payout: maskDiscord(next) });
  return ok({ ok: true, discord: maskDiscord(next), payout: payoutPublic(store, ctx) });
}

function handleBotDiscord(botId, method, body, ctx) {
  const store = ctx && ctx.payoutStore;
  const source = isObject(store) && isObject(store.perBotDiscord) ? store.perBotDiscord : {};

  if (method === 'GET') {
    return ok({ botId, discord: maskDiscord(source[botId]) });
  }
  if (method !== 'POST') return fail(404, 'Not found.');
  if (!getBot(ctx, botId)) return fail(404, 'Bot not found.');
  if (!isObject(store)) return fail(503, 'Payout store unavailable.');

  const incoming = isObject(body) && isObject(body.discord) ? body.discord : body;
  const next = mergedDiscord(source[botId], incoming);
  if (next.enabled && !next.token) return fail(400, 'A Discord token is required to enable this bot bridge.');

  if (!isObject(store.perBotDiscord)) store.perBotDiscord = {};
  store.perBotDiscord[botId] = next;

  persist(ctx, store);
  fireRestart(ctx, botId);
  broadcast(ctx, 'discord', { botId, discord: maskDiscord(next) });
  return ok({ ok: true, botId, discord: maskDiscord(next) });
}

function handleDiscord(method, ctx) {
  if (method !== 'GET') return fail(404, 'Not found.');
  const store = isObject(ctx.payoutStore) ? ctx.payoutStore : {};
  const perBot = {};
  if (isObject(store.perBotDiscord)) {
    for (const [botId, cfg] of Object.entries(store.perBotDiscord)) perBot[botId] = maskDiscord(cfg);
  }
  return ok({ payout: maskDiscord(store.discord), perBotDiscord: perBot });
}

// ── Payout sender ──────────────────────────────────────────────────────────

/**
 * Build the server-owned `sendPay(mcName, amount, claim)`.
 *
 * The only payer is the bot whose id equals `store.payoutBotId`; there is no
 * fallback to another bot and no "pay from all bots" path. The command is
 * exactly `/pay <username> <formatted amount>` so 50,000,000 reads as `50M`,
 * matching BananaMoney's configured payout string. A literal `true` is returned
 * only after `sendChat()` accepts the command.
 */
function makePayoutSender(options = {}) {
  const getManager = typeof options.getManager === 'function'
    ? options.getManager
    : () => options.manager;
  const getStore = typeof options.getStore === 'function'
    ? options.getStore
    : () => options.payoutStore;

  return function sendPay(mcName, amount, claim) {
    const store = getStore();
    const manager = getManager();
    if (!isObject(store) || !store.payoutBotId) return false;
    const bots = manager && manager.bots;
    const payer = bots && typeof bots.get === 'function' ? bots.get(store.payoutBotId) : null;
    if (!payer || payer.status !== 'online') return false;

    const username = typeof mcName === 'string' ? mcName.trim() : '';
    if (!username || /[\s\x00-\x1f]/.test(username) || username.length > 32) return false;

    const numeric = claim && claim.amount != null ? parseAmount(claim.amount) : parseAmount(amount);
    if (numeric === null || numeric <= 0) return false;

    const command = `/pay ${username} ${formatAmount(numeric)}`;
    try {
      if (typeof payer.sendChat !== 'function') return false;
      const result = payer.sendChat(command);
      if (result === false) return false;
      if (result && typeof result.then === 'function') {
        return Promise.resolve(result).then(() => true, () => false);
      }
      return true;
    } catch (_) {
      return false;
    }
  };
}

// ── Router ─────────────────────────────────────────────────────────────────

function automationApiResponse(pathname, method, body, ctx = {}) {
  const cleanPath = String(pathname || '').split(/[?#]/)[0];
  const parts = cleanPath.split('/').filter(Boolean);
  const verb = typeof method === 'string' ? method.toUpperCase() : 'GET';

  if (parts[0] !== 'api') return fail(404, 'Not found.');

  // /api/bots/:id/(automation|scripts[/:action]|discord)
  if (parts[1] === 'bots' && parts[2] && parts[3]) {
    const botId = parts[2];
    const family = parts[3];
    if (family === 'automation') return handleAutomation(botId, verb, body, ctx);
    if (family === 'scripts' && parts.length === 4) return handleScripts(botId, verb, body, ctx);
    if (family === 'scripts' && parts.length === 5 && verb === 'POST') {
      return handleScriptAction(botId, parts[4], body, ctx);
    }
    if (family === 'discord' && parts.length === 4) return handleBotDiscord(botId, verb, body, ctx);
    return fail(404, 'Not found.');
  }

  if (parts[1] === 'aliases' && parts.length === 2) return handleAliases(verb, body, ctx);
  if (parts[1] === 'payout' && parts.length === 2) return handlePayout(verb, body, ctx);
  if (parts[1] === 'discord' && parts.length === 2) return handleDiscord(verb, ctx);

  return fail(404, 'Not found.');
}

module.exports = {
  automationApiResponse,
  makePayoutSender,
  payoutPublic,
  maskDiscord,
};
