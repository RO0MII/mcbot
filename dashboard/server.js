#!/usr/bin/env node
'use strict';

/*
 * MCBot Control — web dashboard + multi-bot manager.
 *
 *  • Add / edit / remove Minecraft bots (name, IP, port, password, version)
 *  • Start / stop each bot, or a whole server with one switch
 *  • Auto-login: any "/login" style prompt is answered with the bot's password
 *    (default: Sandun123) — with retries, register support and success detection
 *  • Auto server-switch (optional): "/server <name>" after login, re-switch on
 *    lobby/restart, optional periodic re-switch
 *  • Live console over Server-Sent Events (no websocket dependency)
 *
 * Runs on port 80 by default. Password-protected with DASHBOARD_PASSWORD
 * (default: Sandun123).
 */

process.env.TZ = process.env.TZ || 'Asia/Colombo';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// mineflayer pulls in minecraft-data (hundreds of MB of version files). Load
// it only when the first bot actually connects so an idle panel stays small.
let mineflayer = null;
function getMineflayer() {
  if (!mineflayer) mineflayer = require('mineflayer');
  return mineflayer;
}
let mcProtocol = null;
function getMcProtocol() {
  if (!mcProtocol) mcProtocol = require('minecraft-protocol');
  return mcProtocol;
}
let pathfinderLib = null;
function getPathfinder() {
  if (!pathfinderLib) pathfinderLib = require('mineflayer-pathfinder');
  return pathfinderLib;
}

// Velocity re-enters CONFIGURATION after login (backend transfer). While the
// client is in that state, PLAY packets are a protocol violation — the server
// answers with "An internal error occurred in your connection." mineflayer's
// physics plugin keeps sending `position`, so drop non-configuration writes
// until it is back in PLAY.
const CONFIG_WRITES = new Set([
  'configuration_acknowledged', 'select_known_packs', 'finish_configuration',
  'custom_payload', 'keep_alive', 'pong', 'accept_code_of_conduct',
  'resource_pack_receive', 'cookie_response', 'chat_session_update',
]);
function guardReconfigPackets(bot) {
  const client = bot && bot._client;
  if (!client || client._reconfigGuarded) return;
  client._reconfigGuarded = true;
  const states = getMcProtocol().states;
  const write = client.write.bind(client);
  client.write = (name, ...args) => {
    if (client.state === states.CONFIGURATION && !CONFIG_WRITES.has(name)) return;
    return write(name, ...args);
  };
}
const proxyPool = require('./proxy-pool');
const { classifyDisconnect, isTransientKick } = require('./route-outcome');
const { parseBanDuration } = require('./ban-duration');
const banKillSwitch = require('./ban-killswitch');
const { parseIpBlock } = require('./route-kick');
const { runArenaWalk } = require('./arena-walker');
const { chooseAfkAction } = require('./afk-decision');
const { routeRetryDelay } = require('./reconnect-delay');
const {
  isTpaTeleportProof,
  isTpaAcceptance,
  isTpaQueueTrigger,
  isTpaQueueBot,
  tpaCommandText,
  savedSpotNeedsTpa,
} = require('./tpa-place');
const connectGate = require('./connect-gate');
const {
  AUTOMATION_DEFAULTS,
  normalizeAutomation,
  automationPublic,
  isProtectedAutomationRoute,
} = require('./automation');
const {
  automationApiResponse,
  makePayoutSender,
  payoutPublic,
} = require('./automation/api');
const {
  loadPayoutStore,
  savePayoutStore,
  flushQueuedClaims,
} = require('./payout-store');
const { PayoutBridge } = require('./payout-bridge');
const { BotDiscordBridge, shouldMirrorLog } = require('./automation/discord-bridge');
const {
  routePanelCommand,
  executeAutomationCommand,
} = require('./automation/command-router');
const { syncMovementOwner, syncTpaOwner, resolveKillerOwner } = require('./automation/owner-sync');
const { BoneCollector } = require('./automation/bone-collector');
const { InventoryCleaner } = require('./automation/inventory-cleaner');
const { MineAndSell } = require('./automation/mine-and-sell');
const { TpKiller, resolveTpaOwner } = require('./automation/tp-killer');
const { GuiManager } = require('./automation/gui-manager');
const { ScriptManager } = require('./automation/script-manager');
const { ProfileManager } = require('./automation/profile-manager');
const { AliasManager } = require('./automation/alias-manager');
const { Vec3 } = require('vec3');

// Named bone-collector profiles and global aliases are shared runtime stores.
// Their JSON files live under dashboard/data/ (gitignored), never in config.
const profileManager = new ProfileManager();
const aliasManager = new AliasManager();

// Light bot profile: fewer plugins, fewer chunks, lower RAM/CPU per bot.
const LIGHT_OPTIONS = require('./bot-options');

// Velocity rate-limits joins per IP ("Papyrus — You're connecting too quickly").
// The shared connect gate lives in ./connect-gate so it can be tested, and so
// every queued bot re-takes a fresh slot when its timer actually fires.

// ─────────────────────────────────────────────────────────────────────────────
// Settings
// ─────────────────────────────────────────────────────────────────────────────
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const BOTS_FILE = path.join(DATA_DIR, 'bots.json');
const PAYOUT_FILE = path.join(DATA_DIR, 'payout.json');
const PORTFOLIO_DIR = process.env.PORTFOLIO_DIR || '/home/ubuntu/sandun-portfolio';
const SITE_DIR = process.env.SITE_DIR || path.join(ROOT, '..', 'docs');
const PORT = parseInt(process.env.PORT || '80', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'Sandun123';
const DEFAULT_MC_PASSWORD = process.env.MC_DEFAULT_PASSWORD || 'Sandun123';
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_LOGS = 400;
const MAX_BODY = 64 * 1024;

// ─────────────────────────────────────────────────────────────────────────────
// Small helpers
// ─────────────────────────────────────────────────────────────────────────────
const now = () => Date.now();
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const clean = (s, max = 512) => String(s == null ? '' : s).replace(/\r/g, '').slice(0, max);
const stripColor = (s) => String(s == null ? '' : s).replace(/§[0-9a-fk-or]/gi, '');
const mask = (s) => '•'.repeat(Math.min(String(s || '').length, 12));

// Kick reasons vary by protocol version — flatten them before truncating.
const { chatText } = require('./chat-text');

function log(...args) {
  const t = new Date().toLocaleTimeString('en-GB', { hour12: false });
  console.log(`\x1b[2m[${t}]\x1b[0m`, ...args);
}

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Minecraft item icons (proxied + cached, so the browser never needs a CDN)
// ─────────────────────────────────────────────────────────────────────────────
const ICON_DIR = path.join(DATA_DIR, 'icons');
const ICON_MEM = new Map();       // key -> Buffer | null (null = known miss)
const ICON_PENDING = new Map();   // key -> Promise
const ICON_CDN = 'https://cdn.jsdelivr.net/gh/InventivetalentDev/minecraft-assets@';

function fetchPng(url, depth = 0) {
  return new Promise((resolve) => {
    if (depth > 3) return resolve(null);
    let req;
    try {
      req = https.get(url, { timeout: 7000, headers: { 'User-Agent': 'MCBot-Control/1.0' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          return resolve(fetchPng(next, depth + 1));
        }
        if (res.statusCode !== 200) { res.resume(); return resolve(null); }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > 512 * 1024) { req.destroy(); resolve(null); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', () => resolve(null));
      });
    } catch (_) { return resolve(null); }
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function iconPaths(version, name) {
  const ver = /^\d+\.\d+(?:\.\d+)?$/.test(String(version || '')) ? version : '1.20.1';
  const base = `${ICON_CDN}${ver}/assets/minecraft/textures`;
  return {
    ver,
    file: path.join(ICON_DIR, ver, `${name}.png`),
    urls: [`${base}/item/${name}.png`, `${base}/block/${name}.png`],
  };
}

async function getIcon(version, name) {
  if (!/^[a-z0-9_]{1,64}$/.test(name)) return null;
  const { ver, file, urls } = iconPaths(version, name);
  const key = `${ver}/${name}`;
  if (ICON_MEM.has(key)) return ICON_MEM.get(key);
  if (ICON_PENDING.has(key)) return ICON_PENDING.get(key);

  const job = (async () => {
    try {
      if (fs.existsSync(file)) {
        const buf = fs.readFileSync(file);
        if (buf.length > 0) { ICON_MEM.set(key, buf); return buf; }
      }
    } catch (_) {}
    for (const url of urls) {
      const buf = await fetchPng(url);
      if (buf && buf.length > 0) {
        ICON_MEM.set(key, buf);
        try { ensureDir(path.dirname(file)); fs.writeFileSync(file, buf); } catch (_) {}
        return buf;
      }
    }
    ICON_MEM.set(key, null);
    return null;
  })();

  ICON_PENDING.set(key, job);
  try { return await job; } finally { ICON_PENDING.delete(key); }
}

// ─────────────────────────────────────────────────────────────────────────────
// Player skins (Minotar proxy, cached on disk)
// ─────────────────────────────────────────────────────────────────────────────
const SKIN_DIR = path.join(DATA_DIR, 'skins');
const SKIN_MEM = new Map();
const SKIN_PENDING = new Map();

async function getSkin(name, kind = 'head', size = 64) {
  const safe = String(name || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32);
  if (!safe) return null;
  const k = kind === 'body' ? 'body' : 'head';
  const s = Math.max(32, Math.min(320, parseInt(size, 10) || (k === 'body' ? 160 : 64)));
  // Bedrock/offline names (dots, >16 chars) have no Java skin — use Steve.
  const remote = /^[A-Za-z0-9_]{1,16}$/.test(safe) ? safe : 'Steve';
  const key = `${k}/${s}/${safe.toLowerCase()}`;
  if (SKIN_MEM.has(key)) return SKIN_MEM.get(key);
  if (SKIN_PENDING.has(key)) return SKIN_PENDING.get(key);

  const job = (async () => {
    const file = path.join(SKIN_DIR, `${k}-${s}-${safe.toLowerCase()}.png`);
    try {
      if (fs.existsSync(file)) {
        const buf = fs.readFileSync(file);
        if (buf.length > 0) { SKIN_MEM.set(key, buf); return buf; }
      }
    } catch (_) {}
    const urls = k === 'body'
      ? [`https://minotar.net/body/${encodeURIComponent(remote)}/${s}.png`, `https://minotar.net/body/Steve/${s}.png`]
      : [`https://minotar.net/helm/${encodeURIComponent(remote)}/${s}.png`, `https://minotar.net/helm/Steve/${s}.png`];
    for (const url of urls) {
      const buf = await fetchPng(url);
      if (buf && buf.length > 0) {
        SKIN_MEM.set(key, buf);
        try { ensureDir(SKIN_DIR); fs.writeFileSync(file, buf); } catch (_) {}
        return buf;
      }
    }
    SKIN_MEM.set(key, null);
    return null;
  })();

  SKIN_PENDING.set(key, job);
  try { return await job; } finally { SKIN_PENDING.delete(key); }
}

// ─────────────────────────────────────────────────────────────────────────────
// Chat pattern matchers (auto-login / auto-switch)
// ─────────────────────────────────────────────────────────────────────────────
// These are deliberately specific: they must look like a SERVER auth prompt,
// not a player casually typing "login" in chat.
const LOGIN_PROMPTS = [
  /\/login\b/i,
  /\bplease\s+(?:type\s+)?\/?(?:log\s*in|login)\b/i,
  /\byou\s+(?:must|need\s+to|have\s+to|should)\s+(?:\/)?(?:log\s*in|login|register)\b/i,
  /\b(?:log\s*in|login)\s+(?:to\s+(?:the\s+)?(?:server|game|network)|with\s+\/login)\b/i,
  /\bnot\s+(?:logged\s*in|authenticated)\b/i,
  /\bauthenticate\s+(?:yourself|to|with)\b/i,
  /\b(?:login|register)\s*[:>]\s*$/i,
  /\b(?:use|type)\s+\/login\b/i,
  /\bauthme\b/i,
  /\b(?:enter|send)\s+(?:your\s+)?password\b/i,
];
const REGISTER_PROMPTS = [
  /\/register\b/i,
  /\bplease\s+register\b/i,
  /\bregister\s+(?:to|with|using|an?\s+account)\b/i,
  /\bnot\s+registered\b/i,
  /\bcreate\s+(?:an?\s+)?account\b/i,
];
const LOGIN_SUCCESS = [
  /\bsuccessfully\s+(?:logged|logged\s+in|authenticated|registered)\b/i,
  /\blogged\s+in\s+successfully\b/i,
  /\bregistered\s+successfully\b/i,
  /\blogin\s+successful\b/i,
  /\bregistration\s+successful\b/i,
  /\bwelcome\s+back\b/i,
  /\byou\s+are\s+now\s+(?:logged\s*in|authenticated|registered)\b/i,
  /\bauthentication\s+successful\b/i,
  /\balready\s+(?:logged\s*in|authenticated)\b/i,
];
const LOBBY_PROMPT = /\b(restart(?:ing|ed)?|reboot(?:ing)?|sending you to|moved to (?:the )?lobby|sent to (?:the )?lobby|fell back|server is (?:going )?down|connection lost)\b/i;
const RESTART_COUNTDOWN = /\brestart(?:ing)?\b.*\b[123]\b|\b3\b[\s.]+\b2\b[\s.]+\b1\b|\brestarting\s+soon\b/i;
const VERIFY_PROMPT = /you are being verified|please do not move.*automatic|verification.*(?:complete|passed|success)|you(?:'ve| have) passed/i;
const OFFLINE_CODES = ['ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH'];

// /afk → GUI slot 1 → 5..4..3..2..1 → AFK arena → ONE short random walk.
// The arena has walls around spawn, so blind forward movement often stops at
// 0–2 blocks. Pick a real 5–10 block target pathfinder can reach, then walk it
// once with digging and block placement disabled.
const AFK_WALK_MIN = 5;
const AFK_WALK_MAX = 10;
// Sneaking was tested and gave no benefit: the server still re-centred the
// player, and a stuck sneak control can linger after a cancelled walk. Use
// ordinary walking, which is what produced the verified 5–10 block walks.
const AFK_WALK_SNEAK = false;
const AFK_TELEPORT_WATCH_MS = 60000;

// Auto-accept teleport requests from one trusted player only.
// EssentialsX wording varies by version ("has requested to teleport to you",
// "would like you to teleport to them", "wants to teleport here", ...), so
// match the player name + request verb + the word teleport instead of one
// exact sentence. Player chat ("RO0MII: teleport me") is excluded below.
const TPA_PLAYER = 'RO0MII';
// Real server wording seen in the panel:
//   "RO0MII sent you a tpa request. (CLICK TO ACCEPT)"
// Other EssentialsX versions use "has requested to teleport to you".
const TPA_NAME = TPA_PLAYER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TPA_REQUEST_RE = new RegExp(
  '\\b' + TPA_NAME + '\\b[^\\n]{0,160}\\b(?:' +
    'sent\\s+you\\s+(?:a\\s+)?(?:tpa|tpahere|teleport)\\s+request' +
    '|(?:has\\s+)?requested(?:\\s+to)?[^\\n]{0,80}\\bteleport\\b' +
    '|would\\s+like[^\\n]{0,80}\\bteleport\\b' +
    '|wants?[^\\n]{0,80}\\bteleport\\b' +
    '|wishes[^\\n]{0,80}\\bteleport\\b' +
  ')',
  'i'
);
const TPA_GLASS_RE = /(?:green|lime)/i;
const TPA_CONFIRM_RE = /\b(?:confirm|accept|ok|yes|agree)\b|[✓✔]/i;
const TPA_SPEAKER_RE = new RegExp('^\\s*(?:<\\s*)?' + TPA_NAME + '\\s*(?:>|:)', 'i');
// The server writes labels in Unicode small caps, e.g. "ᴄᴏɴꜰɪʀᴍ".
// Normalise those glyphs before matching GUI item names and titles.
const TPA_FANCY = {
  'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h',
  'ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p',
  'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z',
};
const tpaNorm = (s) => String(s == null ? '' : s)
  .replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢ]/g, (c) => TPA_FANCY[c] || c);
// Commands typed in the panel that open a teleport confirmation GUI.
const TPA_SEND_RE = /^\/(?:tpa|tpahere|tpaccept|tpaaccept)\b/i;
// "You have requested X to teleport..." is our own outgoing request, not an
// incoming one that should trigger the Confirm click.
const TPA_SELF_RE = /\byou\s+(?:have\s+|just\s+)?request(?:ed|ing)?\b|\brequest\s+sent\b/i;

// Automation modules expose either a public `running` getter (TpKiller,
// GuiManager) or the canonical private `_running` field (BoneCollector,
// InventoryCleaner). A stale `_guiOwner` must not be trusted on its own.
function isAutomationModuleRunning(module) {
  if (!module || typeof module !== 'object') return false;
  if (typeof module.running === 'boolean') return module.running;
  if (typeof module._running === 'boolean') return module._running;
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Bot manager
// ─────────────────────────────────────────────────────────────────────────────
let manager = null;

// ── payout / Discord runtime state ──
// One payout store object lives for the whole process so Task 8's per-store
// flush coalescing and the paid-transition accounting stay consistent.
let payoutStore = null;
const payoutAccountedClaims = new Set();
const payoutSseClients = new Set();
let payoutDiscordClient = null;
let payoutDiscordGen = 0;
const botDiscordClients = new Map();
const botDiscordBridges = new Map();
const botDiscordGens = new Map();

const payoutBridge = new PayoutBridge({
  logger: {
    error: (message) => log(message),
    warn: (message) => log(message),
  },
  // A claim created/flushed from Discord persists immediately and settles any
  // queued→paid transition before the UI frame is broadcast.
  onChange: (store) => {
    if (!payoutStore || store !== payoutStore) return;
    settlePayoutAccounting();
    savePayoutState();
    broadcastPayoutState();
  },
});

// The single payer resolver: `payoutBotId` only, never all bots.
const sendPay = makePayoutSender({
  getManager: () => manager,
  getStore: () => payoutStore,
});

class ManagedBot {
  constructor(cfg, hooks) {
    this.hooks = hooks; // { broadcast(type, payload), save() }
    this.id = cfg.id;
    this.createdAt = cfg.createdAt || now();

    // ── persisted config ──
    this.name = cfg.name;
    this.host = cfg.host;
    this.port = cfg.port;
    this.version = cfg.version;
    this.password = cfg.password || DEFAULT_MC_PASSWORD;
    this.autoLogin = cfg.autoLogin !== false;
    this.autoSwitch = !!cfg.autoSwitch;
    this.switchCommand = cfg.switchCommand || '/server oneblock';
    this.switchDelay = clamp(Number(cfg.switchDelay) || 4000, 1000, 60000);
    this.autoReconnect = cfg.autoReconnect !== false;
    // Auto AFK arena: after login, send /afk once per session automatically.
    // Existing configs without the field get it enabled.
    this.autoAfk = cfg.autoAfk !== false;
    this.antiAfk = cfg.antiAfk !== false;
    this.autoEat = cfg.autoEat !== false;
    this._eating = false;
    this._eatWarned = false;
    this.reswitch = !!cfg.reswitch;
    this.desiredOn = !!cfg.desiredOn;
    this.groupIds = Array.isArray(cfg.groupIds) ? cfg.groupIds.slice(0, 50) : [];
    // Per-bot automation config. Defaults are all-off; see automation/config.js.
    this._automation = normalizeAutomation(cfg.automation);

    // ── runtime ──
    this.bot = null;
    this.wanted = false;
    this.status = 'stopped';
    this.statusText = 'Stopped';
    this.connectedAt = null;
    this.joinedAt = null;
    this.lastError = '';
    this.logs = [];
    this.players = 0;
    this.health = null;
    this.food = null;
    this.position = null;
    this.ping = null;
    this.proxy = null;
    this.proxySince = null;
    this._retries = 0;
    this._throttleHits = 0;
    this._rateLimitedUntil = 0;
    this._gateKey = '';
    this._bannedUntil = 0;
    this._banText = '';
    this._sawKick = false;
    this._lastKick = '';
    this._permanentBan = false;
    this._pauseLogged = false;
    this._proxyTries = 0;
    this._rotateRoute = false;
    this._socketResets = 0;
    this._gateTimer = null;
    this.loggedIn = false;
    this.loginAttempts = 0;
    this.switched = false;
    this.nextRetryAt = null;

    this._timers = new Set();
    this._watchdog = null;
    this._afkTimer = null;
    this._loginRetry = null;
    this._assumeLogin = null;
    this._loginCooldown = 0;
    this._ghostSessionUntil = 0;
    this._loginPromptSeen = false;
    this._loginGaveUp = false;
    this._lastPromptAt = 0;
    this._lastAssumedAt = 0;
    this._switchTimer = null;
    this._reswitchTimer = null;
    this._lobbyReswitchAt = 0;
    this._verifying = false;
    this._verifyTimer = null;
    this._refreshAt = 0;
    this._firstSpawn = true;
    this._guardKicked = false;
    this._transientKickUntil = 0;
    this._invCache = null;
    this._afkClickUntil = 0;
    this._afkClickTimer = null;
    this._tpaClickUntil = 0;
    this._tpaClickTimer = null;
    this._lastTpaAcceptAt = 0;
    this._afkSequence = null;
    this._afkTeleportTimer = null;
    this._afkWalkTimer = null;
    this._afkWalkAbort = null;
    this._afkWalkPaused = false;
    this._afkWalkActive = false;
    this._afkWalkOnGoal = null;
    this._afkWalkTarget = null;
    this._afkWalkWaitStarted = 0;
    this._afkMovements = null;
    this._autoAfkTimer = null;
    this._autoAfkRetryTimer = null;
    this._autoAfkAttempts = 0;
    this._autoAfkSent = false;
    this._inAfkArena = false;
    // Auto-learned AFK spot. A spot learned from a /tpa landing is marked so
    // reconnects wait for RO0MII's "onna" instead of sending /afk or /tpa by
    // themselves (/afk returns to spawn, and /tpa must be user-triggered).
    const h = cfg.arenaHome;
    this._arenaHome = h && Number.isFinite(h.x) && Number.isFinite(h.y) && Number.isFinite(h.z)
      ? { x: h.x, y: h.y, z: h.z } : null;
    this._arenaHomePlaced = !!cfg.arenaHomePlaced;
    this._arenaCheckAt = 0;
    this._tpaPlaceUntil = 0;
    this._tpaPlaceTimer = null;
    this._tpaPlacePending = false;
    this._tpaPlaceFrom = null;
    this._tpaPlaceIsRestore = false;
    this._tpaRestoreTimer = null;
    this._awaitingTpaRestore = false;
    this._tpaRestoreLoggedAt = 0;
    this._tpaQueueBlocked = false;
    this._tpaOwner = 'trusted';

    // ── automation runtime ──
    // One module instance per bot, created lazily on first spawn/config sync.
    // Modules are default-off; the canonical `_automation` flags decide what
    // starts. `_guiOwner` is the single GUI owner string the modules share.
    this._automationModules = null;
    this._guiOwner = null;
    this._miningMovement = false;
    this._lastPanelCommand = '';

    // A stored killer config must block the trusted watcher before the first
    // chat line is processed, even if the spawn sync has not run yet. A bare
    // `tpKiller: true` with no usable mode/target stays on the trusted path.
    const killer = resolveKillerOwner(this._automation);
    this._tpaOwner = resolveTpaOwner({ trustedEnabled: true, killerEnabled: killer.enabled });
    syncTpaOwner(this, this._tpaOwner === 'killer' ? 'killer' : 'trusted');

    this.addLog('info', `Bot created for ${this.host}:${this.port}`);
  }

  // ── rich in-game player state for the Player tab ──
  playerDetail() {
    const b = this.bot;
    if (!b) return null;
    const DIFFICULTY = { 0: 'Peaceful', 1: 'Easy', 2: 'Normal', 3: 'Hard' };
    const out = {
      uuid: null, entityId: null, gamemode: null, dimension: null, difficulty: null,
      serverBrand: null, xp: null, saturation: null, air: null, effects: [], time: null,
    };
    try { if (b.player && b.player.uuid) out.uuid = b.player.uuid; } catch (_) {}
    try { if (b.entity && typeof b.entity.id === 'number') out.entityId = b.entity.id; } catch (_) {}
    try {
      const g = b.game || {};
      out.gamemode = g.gameMode != null ? String(g.gameMode) : null;
      const dim = g.dimension;
      out.dimension = typeof dim === 'string' ? dim
        : (dim && dim.name ? String(dim.name) : (typeof dim === 'number' ? `dimension ${dim}` : null));
      out.difficulty = g.difficulty != null
        ? (typeof g.difficulty === 'number' ? (DIFFICULTY[g.difficulty] || g.difficulty) : String(g.difficulty))
        : null;
      out.serverBrand = g.serverBrand || null;
    } catch (_) {}
    try {
      if (b.experience) out.xp = {
        level: b.experience.level || 0,
        points: b.experience.points || 0,
        progress: Math.round((b.experience.progress || 0) * 1000) / 1000,
      };
    } catch (_) {}
    try { if (typeof b.foodSaturation === 'number') out.saturation = Math.round(b.foodSaturation * 10) / 10; } catch (_) {}
    try { if (typeof b.oxygenLevel === 'number') out.air = b.oxygenLevel; } catch (_) {}
    try {
      const raw = b.entity && b.entity.effects;
      let list = [];
      if (raw instanceof Map) list = Array.from(raw.values());
      else if (Array.isArray(raw)) list = raw;
      else if (raw && typeof raw === 'object') list = Object.values(raw);
      out.effects = list.map((e) => {
        if (!e) return null;
        let name = e.name || null;
        if (!name) {
          try {
            const reg = b.registry && b.registry.effects && b.registry.effects[e.id];
            if (reg) name = reg.name || reg.displayName;
          } catch (_) {}
        }
        return {
          name: String(name || `effect_${e.id}`).replace(/^effect\./, ''),
          amplifier: e.amplifier || 0,
          duration: e.duration || 0,
        };
      }).filter(Boolean);
    } catch (_) {}
    try {
      if (b.time) out.time = { day: b.time.day, timeOfDay: b.time.timeOfDay, isDay: b.time.isDay };
    } catch (_) {}
    return out;
  }

  // ── public shape sent to the browser ──
  public() {
    let inv = inventoryPreview(this.bot);
    // While a transfer/respawn re-syncs the inventory, keep showing the last
    // known items instead of flashing an empty card.
    if (!inv.used && this._invCache && now() - this._invCache.at < 120000) {
      const snap = this._invCache.snap;
      inv = {
        items: [...snap.hotbar, ...snap.main].filter(Boolean).slice(0, 8),
        used: snap.used,
      };
    }
    return {
      id: this.id,
      name: this.name,
      host: this.host,
      port: this.port,
      version: this.version,
      password: this.password,
      autoLogin: this.autoLogin,
      autoSwitch: this.autoSwitch,
      switchCommand: this.switchCommand,
      switchDelay: this.switchDelay,
      autoReconnect: this.autoReconnect,
      autoAfk: this.autoAfk,
      antiAfk: this.antiAfk,
      autoEat: this.autoEat,
      reswitch: this.reswitch,
      desiredOn: this.desiredOn,
      groupIds: this.groupIds.slice(),
      automation: automationPublic(this._automation),
      createdAt: this.createdAt,
      status: this.status,
      statusText: this.statusText,
      connectedAt: this.connectedAt,
      joinedAt: this.joinedAt,
      uptimeMs: this.joinedAt ? now() - this.joinedAt : 0,
      lastError: this.lastError,
      players: this.players,
      health: this.health,
      food: this.food,
      position: this.position,
      afkArena: !!this._inAfkArena,
      arenaHome: this._arenaHome,
      arenaHomePlaced: !!this._arenaHomePlaced,
      ping: this.ping,
      proxy: this.proxy,
      proxySince: this.proxySince,
      banned: !!this._banText,
      banText: this._banText,
      permanentBan: !!this._permanentBan,
      appealUrl: (this._banText.match(/https?:\/\/[^\s]+/i) || [null])[0]
        || (/hungrybirds/i.test(this.host) ? 'https://discord.gg/sgrcFUdjXU' : null),
      lastKick: this._lastKick || null,
      loggedIn: this.loggedIn,
      loginAttempts: this.loginAttempts,
      switched: this.switched,
      nextRetryAt: this.nextRetryAt,
      inventoryPreview: inv.items,
      inventoryUsed: inv.used,
      inventoryTotal: 36,
      scoreboard: this.bot ? scoreboardSnapshot(this.bot) : null,
      heldItem: this.bot && this.bot.heldItem ? itemJson(this.bot.heldItem) : null,
      selectedSlot: this.bot && Number.isInteger(this.bot.quickBarSlot) ? this.bot.quickBarSlot : 0,
      armor: armorPreview(this.bot),
      offhand: offhandPreview(this.bot),
      detail: this.playerDetail(),
      lastLog: this.logs.length ? this.logs[this.logs.length - 1] : null,
    };
  }

  config() {
    return {
      id: this.id,
      name: this.name,
      host: this.host,
      port: this.port,
      version: this.version,
      password: this.password,
      autoLogin: this.autoLogin,
      autoSwitch: this.autoSwitch,
      switchCommand: this.switchCommand,
      switchDelay: this.switchDelay,
      autoReconnect: this.autoReconnect,
      autoAfk: this.autoAfk,
      antiAfk: this.antiAfk,
      autoEat: this.autoEat,
      reswitch: this.reswitch,
      desiredOn: this.desiredOn,
      groupIds: this.groupIds.slice(),
      automation: normalizeAutomation(this._automation),
      createdAt: this.createdAt,
      arenaHome: this._arenaHome,
      arenaHomePlaced: !!this._arenaHomePlaced,
    };
  }

  addLog(kind, text) {
    const entry = { t: now(), kind, text: clean(stripColor(text), 2000) };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
    if (this.hooks && this.hooks.broadcast) this.hooks.broadcast('log', { id: this.id, entry });
    // Outbound Minecraft → Discord mirror. A missing/broken bridge must never
    // affect bot logging or the SSE broadcast above.
    try {
      if (shouldMirrorLog(kind, entry.text)) {
        const bridge = botDiscordBridges.get(this.id);
        if (bridge) bridge.queueLine(entry.text);
      }
    } catch (_) { /* Discord relay is best effort */ }
    return entry;
  }

  emit() {
    if (this.hooks && this.hooks.broadcast) this.hooks.broadcast('bot', { bot: this.public() });
  }

  setStatus(status, text) {
    this.status = status;
    this.statusText = text;
    this.emit();
  }

  // ── timers ──
  _later(fn, ms) {
    const t = setTimeout(() => { this._timers.delete(t); try { fn(); } catch (e) { log('timer error', e.message); } }, ms);
    this._timers.add(t);
    return t;
  }
  _clearTimers() {
    for (const t of this._timers) clearTimeout(t);
    this._timers.clear();
    if (this._watchdog) { clearTimeout(this._watchdog); this._watchdog = null; }
    if (this._loginRetry) { clearTimeout(this._loginRetry); this._loginRetry = null; }
    if (this._assumeLogin) { clearTimeout(this._assumeLogin); this._assumeLogin = null; }
    if (this._verifyTimer) { clearTimeout(this._verifyTimer); this._verifyTimer = null; }
    if (this._switchTimer) { clearTimeout(this._switchTimer); this._switchTimer = null; }
    if (this._reswitchTimer) { clearTimeout(this._reswitchTimer); this._reswitchTimer = null; }
    if (this._afkClickTimer) { clearTimeout(this._afkClickTimer); this._afkClickTimer = null; }
    if (this._tpaClickTimer) { clearTimeout(this._tpaClickTimer); this._tpaClickTimer = null; }
    if (this._aliveTimer) { clearInterval(this._aliveTimer); this._aliveTimer = null; }
    if (this._arenaTimer) { clearInterval(this._arenaTimer); this._arenaTimer = null; }
    if (this._worldTimer) { clearInterval(this._worldTimer); this._worldTimer = null; }
    this._clearTpaPlaceTimer();
    this._stopTpaRestore();
  }
  _startAliveWatch() {
    if (this._aliveTimer) clearInterval(this._aliveTimer);
    this._aliveTimer = setInterval(() => this._checkAlive(), 10000);
    if (this._arenaTimer) clearInterval(this._arenaTimer);
    this._arenaTimer = setInterval(() => this._checkArenaPosition(), 3000);
    if (this._worldTimer) clearInterval(this._worldTimer);
    // Chunks are the biggest per-bot memory cost. Keep only the nine around
    // the bot; physics still has the blocks under its feet.
    this._worldTimer = setInterval(() => this._trimWorld(), 30000);
  }

  _trimWorld() {
    const b = this.bot;
    const world = b && b.world;
    const cols = world && world.columns;
    if (!cols) return;
    const keys = Object.keys(cols);
    if (keys.length <= 9) return;
    const pos = (b.entity && b.entity.position) || { x: 0, z: 0 };
    const cx = Math.floor(pos.x / 16);
    const cz = Math.floor(pos.z / 16);
    keys.map((k) => {
      const [x, z] = k.split(',').map(Number);
      return { x, z, d: (x - cx) ** 2 + (z - cz) ** 2 };
    }).sort((a, c) => a.d - c.d).slice(9).forEach((c) => {
      try { world.unloadColumn(c.x, c.z); } catch (_) {}
    });
  }

  // The arena home is learned from the position at the start of the AFK walk.
  // A TPA teleport moves the bot far away; reconnecting gives it a fresh /afk.
  _checkArenaPosition() {
    // Mining owns movement. The arena supervisor must not reconnect the bot
    // while it is deliberately walking away from the arena to a block.
    if (this._miningMovement) return;
    if (!this.autoAfk || !this._inAfkArena || !this._arenaHome) return;
    if (this._tpaPlacePending || this._tpaPlaceUntil > now() || this._tpaRestoreTimer) return;
    if (!this.bot || !this.bot.entity || !this.bot.entity.position) return;
    if (now() - this._arenaCheckAt < 3000) return;
    this._arenaCheckAt = now();
    if (this._inArenaRange()) return;
    const p = this.bot.entity.position;
    this.addLog('warn', `AFK arena: out of range at (${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)}) — reconnecting and sending /afk.`);
    this._arenaHome = null;
    this._inAfkArena = false;
    this._autoAfkSent = false;
    this._cancelAfkSequence();
    this.restart();
  }

  _checkAlive() {
    if (!this.bot || this.status !== 'online') return;
    let sock = null;
    try { sock = this.bot._client && this.bot._client.socket; } catch (_) {}
    const dead = !sock || sock.destroyed || sock.readyState === 'closed' || sock.readyState === 'closing';
    if (!dead) return;
    this.addLog('warn', 'Connection dropped silently — restarting the session.');
    this.setStatus('reconnecting', 'Connection lost');
    let ended = false;
    try { this.bot.once('end', () => { ended = true; }); } catch (_) {}
    try { this.bot.end(); } catch (_) {}
    // If mineflayer never emits end, force a fresh session ourselves.
    this._later(() => {
      if (ended || !this.wanted) return;
      if (this.status === 'reconnecting' && this.bot) {
        this.addLog('warn', 'Reconnect watchdog: forcing a fresh session.');
        try { this.bot.end(); } catch (_) {}
        this.bot = null;
        this._scheduleReconnect(this._guardKicked ? 30000 : 3000);
      }
    }, 5000);
  }

  _stopAfk() {
    if (this._afkTimer) { clearInterval(this._afkTimer); this._afkTimer = null; }
    if (this._autoAfkTimer) { clearTimeout(this._autoAfkTimer); this._autoAfkTimer = null; }
    if (this._autoAfkRetryTimer) { clearInterval(this._autoAfkRetryTimer); this._autoAfkRetryTimer = null; }
    this._stopTpaRestore();
    this._clearTpaPlaceTimer();
    this._tpaPlacePending = false;
    this._cancelAfkSequence();
  }

  /** Wait for auto-login, then keep sending /afk until the arena is reached.
   *  The first attempt is staggered per bot: a fleet-wide burst makes the
   *  server drop the AFK GUI for most of the bots. */
  // Spawn and arena share the same coordinates. After a reconnect, stay put
  // when the bot is already at its learned arena home; only send /afk when it
  // is somewhere else.
  // "Already there" must mean the saved spot itself. A 20-block arena radius
  // also contains spawn, so a reconnect at spawn was wrongly treated as being
  // at the user's chosen spot and skipped /afk.
  _atLearnedArena() {
    if (!this._arenaHome || !this.bot || !this.bot.entity || !this.bot.entity.position) return false;
    const p = this.bot.entity.position;
    const h = this._arenaHome;
    return Math.hypot(p.x - h.x, p.z - h.z) <= 3 && Math.abs(p.y - h.y) <= 2;
  }

  // Loose bounds answer a different question: has the bot been teleported out
  // of the arena entirely? Small walks inside the arena must not reconnect it.
  _inArenaRange() {
    if (!this._arenaHome || !this.bot || !this.bot.entity || !this.bot.entity.position) return false;
    const p = this.bot.entity.position;
    const h = this._arenaHome;
    return Math.abs(p.x - h.x) <= 20 && Math.abs(p.z - h.z) <= 20 && Math.abs(p.y - h.y) <= 10;
  }

  _stayAtLearnedArena() {
    this._inAfkArena = true;
    this._autoAfkSent = true;
    if (this.status === 'online') this.setStatus('online', 'AFK arena');
    this.addLog('ok', 'AFK: already at saved arena coordinates — skipping /afk.');
  }

  _scheduleAutoAfk() {
    if (!this.autoAfk || this._inAfkArena || this._autoAfkSent || this._autoAfkTimer) return;
    // The spawn event arrives before login and reports the lobby position,
    // so every decision is deferred until login and the real position settle.
    this._afkSpawnAt = now();
    const seed = Array.from(this.id).reduce((a, c) => a + c.charCodeAt(0), 0) % 9000;
    const deadline = now() + 90000;
    const tick = () => {
      if (!this.wanted || !this.bot) {
        this._autoAfkTimer = null;
        return;
      }
      if (!this.bot.player) {
        this._autoAfkTimer = setTimeout(tick, 1500);
        return;
      }
      if (now() > deadline) {
        this._autoAfkTimer = null;
        this.addLog('warn', 'Auto AFK: login did not complete in time — skipping /afk.');
        return;
      }
      const settled = now() - this._afkSpawnAt >= 3000
        && (!this.autoLogin || now() - (this._loggedInAt || 0) >= 1000);
      const action = chooseAfkAction({
        wanted: this.wanted,
        autoLogin: this.autoLogin,
        loggedIn: this.loggedIn,
        settled,
        inAfkArena: this._inAfkArena,
        autoAfkSent: this._autoAfkSent,
        home: this._arenaHome,
        placed: this._arenaHomePlaced,
        pos: this.bot.entity ? this.bot.entity.position : null,
      });
      if (action === 'wait') {
        this._autoAfkTimer = setTimeout(tick, 1500);
        return;
      }
      this._autoAfkTimer = null;
      if (action === 'none') return;
      if (action === 'stay') {
        this._stayAtLearnedArena();
        return;
      }
      // A user-placed spot was reached by TPA, not by the AFK walk. /afk would
      // send the bot to spawn, and /tpa is only allowed when RO0MII says
      // "onna", so the bot waits for that command instead.
      if (action === 'restore') {
        this._startTpaRestore();
        return;
      }
      this._autoAfkSent = true;
      this._autoAfkAttempts = 0;
      this._sendAutoAfk();
      // The GUI can be dropped when many bots enter at once. Retry quietly
      // until the arena is reached; a successful walk stops the supervisor.
      this._autoAfkRetryTimer = setInterval(() => {
        if (!this.wanted || this._inAfkArena || (this._afkSequence && this._afkSequence.walked)) {
          if (this._autoAfkRetryTimer) { clearInterval(this._autoAfkRetryTimer); this._autoAfkRetryTimer = null; }
          return;
        }
        if (this._autoAfkAttempts >= 3) {
          this.addLog('warn', 'Auto AFK: no arena after 3 attempts — stopping retries.');
          if (this._autoAfkRetryTimer) { clearInterval(this._autoAfkRetryTimer); this._autoAfkRetryTimer = null; }
          return;
        }
        this._sendAutoAfk();
      }, 24000);
      if (this._autoAfkRetryTimer.unref) this._autoAfkRetryTimer.unref();
    };
    this._autoAfkTimer = setTimeout(tick, 2500 + seed);
  }

  _sendAutoAfk() {
    if (!this.bot || !this.bot.player || this._inAfkArena) return;
    this._autoAfkAttempts++;
    try {
      this.sendChat('/afk', { allowAfkRetry: true });
      this.addLog('info', `Auto AFK: /afk sent automatically (attempt ${this._autoAfkAttempts}).`);
    } catch (e) {
      this.addLog('err', `Auto AFK: ${e.message || e}`);
    }
  }

  // Cancel the /afk → countdown → arena walk sequence and release movement.
  _cancelAfkSequence() {
    if (this._afkTeleportTimer) { clearInterval(this._afkTeleportTimer); this._afkTeleportTimer = null; }
    if (this._afkWalkTimer) { clearInterval(this._afkWalkTimer); this._afkWalkTimer = null; }
    if (this._afkWalkAbort) { try { this._afkWalkAbort.abort(); } catch (_) {} this._afkWalkAbort = null; }
    this._afkWalkToken = (this._afkWalkToken || 0) + 1;
    this._afkWalkPaused = false;
    this._afkWalkActive = false;
    if (this._afkSequence && !this._afkSequence.walked && this.bot) {
      try { this.bot.setControlState('forward', false); } catch (_) {}
    }
    if (this.bot) {
      try {
        this.bot.setControlState('forward', false);
        this.bot.setControlState('sprint', false);
        this.bot.setControlState('sneak', false);
        this.bot.setControlState('jump', false);
        this.bot.setControlState('left', false);
        this.bot.setControlState('right', false);
      } catch (_) {}
    }
    if (this.bot && this.bot.pathfinder) {
      try { this.bot.pathfinder.setGoal(null); } catch (_) {}
    }
    this._afkSequence = null;
    this._afkMovements = null;
    this._inAfkArena = false;
  }

  // ── automation modules ──
  // One lazy instance per bot. Passing the ManagedBot wrapper (not the raw
  // mineflayer client) lets every module read/write the shared `_guiOwner`,
  // send chat through the panel's `sendChat()` and use this bot's logs.
  _ensureAutomationModules() {
    if (this._automationModules) return this._automationModules;
    const log = (level, message) => this.addLog(level, message);
    this._automationModules = {
      boneCollector: new BoneCollector({
        log,
        walkTo: (coords) => this._automationWalkTo(coords),
      }),
      inventoryCleaner: new InventoryCleaner({ log }),
      mineAndSell: new MineAndSell({ log }),
      tpKiller: new TpKiller({ log }),
      guiManager: new GuiManager({ log }),
      scripts: new ScriptManager(this.id, { log }),
    };
    return this._automationModules;
  }

  // Start enabled modules, stop disabled ones, and resolve the two single-owner
  // contracts. Called on every spawn, after a config update, and after a panel
  // command that changed an automation flag.
  _syncAutomation() {
    if (!this.bot || !this.bot.player) return;
    const modules = this._ensureAutomationModules();
    const cfg = this._automation;

    // Only a fully configured killer (main/send + target, not RO0MII) may take
    // TPA ownership. A bare `tpKiller: true` must leave the trusted watcher
    // exactly as it was for non-killer bots.
    const killer = resolveKillerOwner(cfg);
    const killerWanted = killer.enabled;
    const killerTarget = String(cfg.tpKillTarget || '').trim();
    if (cfg.tpKiller && killer.reason === 'trusted-target') {
      this.addLog('warn', `TP Kill: refusing target ${TPA_PLAYER} — that is the trusted TPA player.`);
    } else if (cfg.tpKiller && !killerWanted) {
      this.addLog('warn', 'TP Kill: enabled but idle — mode must be main or send with a target.');
    }
    const tpaOwner = resolveTpaOwner({ trustedEnabled: true, killerEnabled: killerWanted });
    syncTpaOwner(this, tpaOwner);

    try {
      if (killerWanted) {
        const desiredMode = cfg.tpKillMode;
        if (modules.tpKiller.running
            && (modules.tpKiller.mode !== desiredMode || modules.tpKiller.targetPlayer !== killerTarget)) {
          modules.tpKiller.stop();
        }
        modules.tpKiller.start(this, cfg);
      } else if (modules.tpKiller.running) {
        modules.tpKiller.stop();
      }
    } catch (e) {
      this.addLog('warn', `TP Kill start failed: ${e.message || e}`);
    }

    try {
      if (cfg.boneCollector) modules.boneCollector.start(this, cfg, profileManager);
      else if (modules.boneCollector.running) modules.boneCollector.stop();
    } catch (e) {
      this.addLog('warn', `Bone collector start failed: ${e.message || e}`);
    }

    try {
      if (cfg.inventoryCleaner) modules.inventoryCleaner.start(this, cfg);
      else if (modules.inventoryCleaner.running) modules.inventoryCleaner.stop();
    } catch (e) {
      this.addLog('warn', `Inventory cleaner start failed: ${e.message || e}`);
    }

    try {
      if (cfg.mineAndSell) {
        modules.mineAndSell.start(this, cfg, {
          syncMovementOwner,
          loadDiggingPlugin,
        });
      } else if (modules.mineAndSell.running) {
        modules.mineAndSell.stop();
      }
    } catch (e) {
      this.addLog('warn', `Mine and sell start failed: ${e.message || e}`);
    }

    try {
      if (cfg.guiManager) modules.guiManager.start(this, cfg);
      else if (modules.guiManager.running) modules.guiManager.stop();
    } catch (e) {
      this.addLog('warn', `GUI manager start failed: ${e.message || e}`);
    }

    try {
      if (cfg.scriptsEnabled) modules.scripts.start(this, cfg);
      else modules.scripts.stop();
    } catch (e) {
      this.addLog('warn', `Script manager start failed: ${e.message || e}`);
    }
  }

  _stopAutomation() {
    const modules = this._automationModules;
    if (!modules) return;
    // Chat listeners and GUI clickers stop first, window owners next, and the
    // movement owner last so a bone/inventory stop cannot interrupt mining.
    const order = [
      modules.scripts,
      modules.tpKiller,
      modules.guiManager,
      modules.inventoryCleaner,
      modules.boneCollector,
      modules.mineAndSell,
    ];
    for (const module of order) {
      if (!module || typeof module.stop !== 'function') continue;
      try { module.stop(); } catch (e) { this.addLog('warn', `Automation stop failed: ${e.message || e}`); }
    }
    this._miningMovement = false;
    this._afkWalkPaused = false;
    this._guiOwner = null;
  }

  // Bounded pathfinder walk injected into the bone collector. It must throw on
  // failure: the collector treats a resolved promise as success. AFK is
  // suspended through the same owner helper the mining module uses, and there
  // is no raw setControlState fallback here.
  async _automationWalkTo(coords) {
    if (!coords || !Number.isFinite(Number(coords.x)) || !Number.isFinite(Number(coords.y))
        || !Number.isFinite(Number(coords.z))) {
      throw new Error('walkTo requires finite coordinates');
    }
    const raw = this.bot;
    if (!raw || !raw.entity || !raw.entity.position) throw new Error('Bot is not spawned');
    if (!raw.pathfinder || typeof raw.pathfinder.setGoal !== 'function') {
      throw new Error('Pathfinder is unavailable');
    }

    let lib;
    try {
      lib = getPathfinder();
    } catch (_) {
      throw new Error('mineflayer-pathfinder is unavailable');
    }
    if (!lib || !lib.goals || typeof lib.goals.GoalNear !== 'function') {
      throw new Error('Pathfinder goals are unavailable');
    }

    const miningWasActive = Boolean(this._automationModules
      && this._automationModules.mineAndSell
      && this._automationModules.mineAndSell.running);
    syncMovementOwner(this, 'mining');
    let timer = null;
    const listeners = [];
    try {
      if (typeof lib.Movements === 'function' && typeof raw.pathfinder.setMovements === 'function') {
        try {
          const movements = new lib.Movements(raw);
          movements.canDig = true;
          raw.pathfinder.setMovements(movements);
        } catch (_) {
          // Keep pathfinder's existing movements; the goal still works.
        }
      }

      await new Promise((resolve, reject) => {
        let done = false;
        const cleanup = () => {
          for (const [event, handler] of listeners) {
            try { raw.removeListener(event, handler); } catch (_) {}
          }
          listeners.length = 0;
          if (timer) { clearTimeout(timer); timer = null; }
        };
        const finish = (error) => {
          if (done) return;
          done = true;
          cleanup();
          if (error) reject(error);
          else resolve();
        };
        const onGoal = () => finish();
        const onPath = (update) => {
          if (update && (update.status === 'noPath' || update.status === 'timeout')) {
            finish(new Error(`path ${update.status}`));
          }
        };
        const onStop = () => finish(new Error('path stopped'));

        listeners.push(['goal_reached', onGoal], ['path_update', onPath], ['path_stop', onStop]);
        for (const [event, handler] of listeners) {
          try { raw.on(event, handler); } catch (_) {}
        }

        timer = setTimeout(() => finish(new Error('walkTo timeout')), 15000);
        if (timer && typeof timer.unref === 'function') timer.unref();

        try {
          raw.pathfinder.setGoal(new lib.goals.GoalNear(coords.x, coords.y, coords.z, 1));
        } catch (error) {
          finish(error);
        }
      });
    } finally {
      if (timer) { clearTimeout(timer); timer = null; }
      try { raw.pathfinder.setGoal(null); } catch (_) {}
      try { if (typeof raw.pathfinder.stop === 'function') raw.pathfinder.stop(); } catch (_) {}
      syncMovementOwner(this, miningWasActive ? 'mining' : 'afk');
    }
  }

  // ── lifecycle ──
  start() {
    if (this.wanted && this.bot) return;
    this.wanted = true;
    this._loginGaveUp = false;
    this._permanentBan = false;
    this._pauseLogged = false;
    this._proxyTries = 0;
    this._autoAfkSent = false;
    this.addLog('info', 'Starting bot…');
    this._connect();
  }

  stop(reason = 'Stopped by user') {
    if (this._gateTimer) { clearTimeout(this._gateTimer); this._gateTimer = null; }
    this._retries = 0;
    this._proxyTries = 0;
    this._rotateRoute = false;
    this._socketResets = 0;
    this._rateLimitedUntil = 0;
    this._gateKey = '';
    this.wanted = false;
    this._clearTimers();
    this._stopAfk();
    this._stopAutomation();
    this._verifying = false;
    try { if (this.bot) this.bot.quit(reason); } catch (_) {}
    this.bot = null;
    this.proxy = null;
    this.proxySince = null;
    this.connectedAt = null;
    this.joinedAt = null;
    this.nextRetryAt = null;
    this.loggedIn = false;
    this.players = 0;
    this.health = null;
    this.food = null;
    this.position = null;
    this.ping = null;
    this.setStatus('stopped', 'Stopped');
    this.addLog('warn', reason);
  }

  restart() {
    this.addLog('info', 'Restarting bot…');
    const wasWanted = true;
    this.stop('Restarting…');
    this.wanted = wasWanted;
    this._permanentBan = false;
    this._pauseLogged = false;
    this._later(() => this._connect(), 700);
  }

  /**
   * Choose an egress route, then dial. Every bot is routed through a proxy —
   * there is no direct fallback, so the host's real IP is never exposed. A
   * dead route is retried with a fresh proxy instead.
   */
  _connect() {
    if (!this.wanted) return;
    if (this._gateTimer) { clearTimeout(this._gateTimer); this._gateTimer = null; }
    const gen = (this._gen = (this._gen || 0) + 1);
    // A previous dial may have been cancelled before its race settled. Those
    // reservations are short-lived and must never starve this new attempt.
    proxyPool.releaseRace(this.id);
    // Webshare tunnels dial this bot's own host:port, so the public pool's
    // validation target is irrelevant while the rotating provider is active.
    if (!proxyPool.webshareActive() && this.host && proxyPool.target
        && proxyPool.target.host !== this.host) {
      this.addLog('info', `Verifying proxy routes against ${this.host}…`);
      proxyPool.setTarget(this.host, this.port);
    }

    // No direct path: a bot can never dial out with the host's real IP.
    // Endpoint liveness probes are cheap but do not prove a proxy can reach
    // the game, so race several real tunnels and use the first one that
    // completes. Without this, one dead route costs ~10s per retry and bots
    // sit offline for minutes while the pool slowly discovers good routes.
    const candidates = proxyPool.pickCandidates(this.id, this.name, 5);
    if (!candidates.length) {
      this.addLog('warn', 'No proxy route available — waiting for a route instead of connecting direct.');
      this.setStatus('reconnecting', 'Waiting for a proxy route…');
      this._scheduleReconnect(5000);
      return;
    }
    // Claim the candidate IPs before opening sockets. Without this, every bot
    // racing at once targets the same "best" proxy; Velocity then rate-limits
    // that shared address while dozens of other routes sit unused.
    const reserved = proxyPool.reserveRace(this.id, candidates);
    if (!reserved.length) {
      this.setStatus('reconnecting', 'Waiting for a free proxy route…');
      this._scheduleReconnect(1200);
      return;
    }
    // The throttle is per egress IP. Skip routes that are still cooling and
    // wait for the nearest free slot rather than burning a good tunnel.
    const ready = [];
    let minWait = 0;
    for (const px of reserved) {
      const key = px.virtual ? `webshare:${this.id}` : px.ip;
      const w = connectGate.waitFor(key);
      if (w === 0) ready.push(px);
      else if (!minWait || w < minWait) minWait = w;
    }
    if (!ready.length) {
      proxyPool.releaseRace(this.id);
      this.setStatus('connecting', 'Waiting for a connect slot…');
      this._gateTimer = setTimeout(() => {
        this._gateTimer = null;
        if (this.wanted) this._connect();
      }, minWait);
      return;
    }

    this.setStatus('connecting', ready.length > 1
      ? 'Finding a working proxy…'
      : `Opening proxy ${ready[0].ip}…`);
    if (ready.length > 1) {
      this.addLog('info', `Racing ${ready.length} proxy routes to ${this.host}:${this.port}…`);
    }

    let settled = false;
    let remaining = ready.length;
    const failed = [];
    const onResult = (result) => {
      remaining--;
      if (!this.wanted || gen !== this._gen) {
        if (result.ok) { try { result.socket.destroy(); } catch (_) {} }
        return;
      }
      if (result.ok) {
        if (settled) { try { result.socket.destroy(); } catch (_) {} return; }
        settled = true;
        // Every route that lost the race was genuinely unreachable. Cool them
        // now so future dials do not waste time on the same dead addresses.
        failed.forEach((px) => proxyPool.reportFailure(px));
        failed.length = 0;
        const px = result.px;
        // Release the multi-route race before pinning only the winner. No
        // other bot can interleave here, so the winner stays single-owner.
        proxyPool.releaseRace(this.id);
        const gateKey = px.virtual ? `webshare:${this.id}` : px.ip;
        this._gateKey = gateKey;
        connectGate.take(gateKey);
        proxyPool.hold(this.id, px);
        const label = px.virtual ? 'Webshare tunnel' : `${px.ip}:${px.port}`;
        this.setStatus('connecting', px.virtual ? 'Opening Webshare tunnel…' : `Opening proxy ${px.ip}…`);
        this.addLog('info', px.virtual
          ? 'Routing through Webshare — fresh IP per bot…'
          : `Routing through ${label} (${px.latency} ms)…`);
        // CONNECT success is only an endpoint probe. Spawn/AFK success later
        // calls reportOk, which is the only thing that clears failure history.
        proxyPool.probeOk(px, px.latency);
        this._connectNow(px, result.socket);
        return;
      }
      if (settled) return;
      failed.push(result.px);
      proxyPool.reportFailure(result.px);
      if (remaining > 0) return;
      settled = true;
      proxyPool.releaseRace(this.id);
      const why = clean(result.err && result.err.message || result.err, 80);
      const routeLabel = result.label;
      this._proxyTries++;
      // Webshare answers 402 when the account bandwidth is exhausted. Retrying
      // every few seconds only spams logs — park the fleet with one clear
      // status until the plan is renewed or data/webshare.json is updated.
      if (/CONNECT 402|bandwidth limit|payment required/i.test(why)) {
        this._proxyTries = 0;
        if (!this._webshareWarnAt || now() - this._webshareWarnAt > 10 * 60 * 1000) {
          this._webshareWarnAt = now();
          this.addLog('err', 'Webshare proxy returned HTTP 402 — bandwidth limit reached. Renew/upgrade the Webshare plan or update data/webshare.json; bots stay paused until then.');
        }
        this._scheduleReconnect(10 * 60 * 1000);
        this.setStatus('reconnecting', 'Webshare limit reached — renewal needed');
        return;
      }
      if (this._proxyTries < 3 && (result.px.virtual || proxyPool.summary().total)) {
        this.addLog('warn', `${routeLabel} unreachable (${why}) — trying another route.`);
        this._later(() => this._connect(), 600);
        return;
      }
      this._proxyTries = 0;
      this.addLog('warn', `${routeLabel} and ${ready.length - 1} other route(s) unreachable (${why}) — no direct fallback; retrying with a fresh proxy.`);
      this._scheduleReconnect(4000 + Math.floor(Math.random() * 3000));
    };

    ready.forEach((px) => {
      const label = px.virtual ? 'Webshare tunnel' : `${px.ip}:${px.port}`;
      proxyPool.open(px, this.host, this.port, 9000).then(
        (socket) => ({ ok: true, px, socket, label }),
        (err) => ({ ok: false, px, err, label }),
      ).then(onResult);
    });
  }

  _connectNow(proxy, socket) {
    if (!this.wanted) return;
    // Keep the pin table in sync with the socket we actually opened, even if
    // a reshuffle cleared assignments while this tunnel was being established.
    proxyPool.hold(this.id, proxy);
    this._clearTimers();
    this._stopAfk();
    this._guardKicked = false;
    this._sawKick = false;
    // A kick message belongs to the session that received it. Leaving it on
    // the next socket makes a dead handshake look server-protected, so the
    // bot loops on the same proxy instead of charging the route.
    this._lastKick = '';
    this._loginPromptSeen = false;
    this._loginCooldown = 0;
    this._loginGaveUp = false;
    this._pendingAuthText = '';
    this._firstSpawn = true;
    this.loggedIn = false;
    this._loggedInAt = 0;
    // Each socket needs a fresh AFK decision. The old socket's end event is
    // ignored now, so reset here instead of relying on that late event.
    this._autoAfkSent = false;
    this._autoAfkAttempts = 0;
    this._inAfkArena = false;
    this._tpaPlaceUntil = 0;
    this._tpaPlacePending = false;
    this._tpaPlaceFrom = null;
    this.loginAttempts = 0;
    this.switched = false;
    this.lastError = '';
    this.connectedAt = null;
    this.joinedAt = null;
    this.nextRetryAt = null;
    this.setStatus('connecting', `Connecting to ${this.host}:${this.port}…`);
    this.addLog('info', `Connecting to ${this.host}:${this.port} as ${this.name}…`);

    const opts = {
      host: this.host,
      port: this.port,
      username: this.name,
      auth: 'offline',
      hideErrors: true,
      logErrors: false,
      checkTimeoutInterval: 60000,
      // Small render distance = far fewer chunks decoded and stored per bot.
      viewDistance: LIGHT_OPTIONS.viewDistance,
      // Pathfinder is loaded per bot (the library itself stays lazy at idle).
      plugins: Object.assign({}, LIGHT_OPTIONS.plugins, { pathfinder: getPathfinder().pathfinder }),
    };
    if (this.version && this.version !== 'auto') opts.version = this.version;
    if (socket) {
      // minecraft-protocol calls options.connect(client) *before* it registers
      // the handshake plugin. The proxy socket is already connected, so its
      // own 'connect' event never fires again — emit on the next tick, after
      // setProtocol is installed. Emitting synchronously sends no handshake
      // and the server closes the idle tunnel ("socketClosed").
      opts.connect = (client) => {
        try {
          client.setSocket(socket);
          setImmediate(() => {
            try { if (!client.ended) client.emit('connect'); } catch (_) {}
          });
        } catch (e) { try { client.emit('error', e); } catch (_) {} }
      };
    }
    this.proxy = proxy ? {
      ip: proxy.ip, port: proxy.port, latency: proxy.latency,
      key: proxy.key || (proxy.ip + ':' + proxy.port),
      virtual: !!proxy.virtual, protocol: proxy.protocol || 'socks5',
    } : null;
    this.proxySince = proxy ? now() : null;

    let bot;
    try {
      bot = getMineflayer().createBot(opts);
    } catch (e) {
      this.lastError = e.message || String(e);
      this.addLog('err', `Could not create bot: ${this.lastError}`);
      this.setStatus('error', 'Connection failed');
      broadcastDisruption(this, 'crash', this.lastError);
      this._scheduleReconnect(10000);
      return;
    }
    this.bot = bot;
    guardReconfigPackets(bot);
    // A bot from an older connect attempt can still emit end/chat/spawn after a
    // restart. Ignore every event that is not from the current socket; otherwise
    // its late "end" clears the new session and leaves an orphan logged in.
    const botGen = this._gen;
    const live = () => this.bot === bot && botGen === this._gen;

    // Join watchdog — a silent hang should retry instead of sitting forever.
    this._watchdog = setTimeout(() => {
      if (!live() || !this.wanted || this.connectedAt) return;
      this.addLog('warn', 'Join timed out — retrying.');
      try { bot.end(); } catch (_) {}
    }, 45000);

    try {
      if (bot._client && typeof bot._client.on === 'function') {
        bot._client.on('end', () => {
          if (!live()) return;
          if (this.status === 'online') {
            this.addLog('warn', 'Socket closed by the server — reconnecting.');
            this.setStatus('reconnecting', 'Connection lost');
          }
        });
      }
    } catch (_) {}

    bot.on('spawn', () => {
      if (!live()) return;
      const firstSpawn = this._firstSpawn;
      this._firstSpawn = false;
      this.connectedAt = this.connectedAt || now();
      if (firstSpawn) this.joinedAt = now();
      if (this.proxy) proxyPool.reportOk(this.proxy);
      if (this._watchdog) { clearTimeout(this._watchdog); this._watchdog = null; }
      this.nextRetryAt = null;
      this._retries = 0;
      this._proxyTries = 0;
      this._socketResets = 0;
      this._throttleHits = 0;
      this._rateLimitedUntil = 0;
      if (this._gateKey) connectGate.clearIpBlock(this._gateKey);
      this._bannedUntil = 0;
      this._banText = '';
      this._permanentBan = false;
      this._pauseLogged = false;
      this._lastKick = '';
      this._transientKickUntil = 0;
      this._ghostSessionUntil = 0;
      this._guardKicked = false;
      // An AFK-arena teleport can emit another spawn event. Keep the arena
      // label instead of overwriting it with the generic "Online" text.
      this.setStatus('online', this._inAfkArena ? 'AFK arena' : 'Online');
      this.addLog('ok', `Joined ${this.host}:${this.port} as ${this.name}`);

      this._startAfk();
      // Panel-driven AFK: one /afk per session once login completes. The
      // existing GUI-click → countdown → teleport → single-walk code then
      // runs without anyone touching the dashboard.
      this._scheduleAutoAfk();
      this._startAliveWatch();
      this._syncAutomation();
      // The designated payer has just come online: flush queued claims through
      // the same single store/sendPay pair. Never blocks the spawn path.
      if (payoutStore && payoutStore.payoutBotId === this.id) {
        setImmediate(() => {
          try {
            const pending = flushPayoutClaims();
            if (pending && typeof pending.catch === 'function') {
              pending.catch((err) => this.addLog('warn', `Payout flush failed: ${err.message || err}`));
            }
          } catch (err) {
            this.addLog('warn', `Payout flush failed: ${err.message || err}`);
          }
        });
      }
      this._refresh(true);
      this._later(() => this._maybeEat(), 2600);
      this._scheduleSwitchFallback();

      // The auth prompt often arrives before the first spawn (server sends it
      // immediately on join). Replay it now that bot.player exists.
      if (this.autoLogin && this._pendingAuthText) {
        const pending = this._pendingAuthText;
        this._pendingAuthText = null;
        this._later(() => this._tryLogin(pending), 250);
      }

      // Give the server a moment, then be ready for auth prompts.
      if (this.autoLogin) {
        this._later(() => {
          if (this.wanted && this.bot && this.bot.player && !this.loggedIn) {
            this.addLog('info', 'Waiting for a /login prompt…');
          }
        }, 1200);
      }

      if (!firstSpawn) this.addLog('info', 'Spawned again (sub-server transfer).');
      // Only the teleport announcement proves arena entry. A plain spawn event
      // can be a lobby transfer or respawn; treating it as a teleport made bots
      // walk from the wrong origin and get reset to spawn.
    });

    bot.on('death', () => {
      if (!live()) return;
      this.addLog('warn', 'Bot died — respawning.');
      broadcastDisruption(this, 'death', 'Bot died');
    });

    bot.on('kicked', (reason) => {
      if (!live()) return;
      this._sawKick = true;
      this._lastKick = chatText(reason) || stripColor(String(reason || ''));
      this.addLog('warn', `Kicked by server: ${this._lastKick.slice(0, 300)}`);
    });

    bot.on('messagestr', (message, position, original, sender) => {
      if (live()) this._onMessage(message, original, sender);
    });

    bot.on('whisper', (username, message) => {
      if (!live()) return;
      this.addLog('chat', `[whisper] ${username}: ${message}`);
    });

    bot.on('death', () => {
      if (!live()) return;
      this.addLog('warn', 'Bot died — respawning automatically.');
      this._refresh(true);
    });

    bot.on('health', () => { if (live()) { this._refresh(); this._maybeEat(); } });

    // AFK GUIs: some servers open a chest-style menu shortly after /afk.
    // When armed (see sendChat), click its first slot automatically.
    bot.on('windowOpen', (window) => { if (live()) this._onWindowOpen(window); });

    // Sidebar scoreboard updates — keep the panel tracker live.
    ['scoreUpdated', 'scoreRemoved', 'scoreboardTitleChanged', 'scoreboardCreated', 'scoreboardDeleted', 'scoreboardPosition'].forEach((ev) => {
      try { bot.on(ev, () => { if (live()) this._refresh(true); }); } catch (_) {}
    });

    // Keep the player count fresh without flooding the console with the
    // server's join/leave spam (NPC shop/auction bots churn constantly).
    bot.on('playerJoined', () => { if (live()) this._refresh(true); });
    bot.on('playerLeft', () => { if (live()) this._refresh(true); });

    bot.on('kicked', (reason) => {
      if (!live()) return;
      const r = (chatText(reason) || stripColor(String(reason || ''))).slice(0, 600);
      // The server can ban the proxy's IP ("suspected invasion", "banishment
      // time"). That is neither a player ban nor a dead connection: the bot
      // must leave that address immediately instead of waiting out the timer
      // on the same route. This must never trip the fleet-wide ban switch.
      const ipBlock = parseIpBlock(r);
      if (ipBlock) {
        this._rotateRoute = true;
        this._retries = 0;
        connectGate.block(5000);
        this.addLog('warn', `Server blocked this proxy IP${ipBlock.ms ? ` for ${Math.ceil(ipBlock.ms / 60000)} min` : ''} — rotating to a fresh route.`);
      }
      if (!ipBlock && /banned/i.test(r)) {
        const ban = parseBanDuration(r, now());
        // A chat/console line about another player is not this bot's ban.
        const someoneElse = ban.owner
          && ban.owner.toLowerCase() !== String(this.name || '').toLowerCase();
        if (!someoneElse) {
          this._banText = ban.text;
          // A confirmed ban on any bot parks the whole fleet. Keep desiredOn
          // false on disk so it survives a service restart; a human has to
          // start the bots again.
          if (banKillSwitch.shouldTrip(r, this.name)) {
            banKillSwitch.trip(this.name, r);
            const stopped = shutdownFleetForBan(this.name, r);
            this.addLog('err', `Ban kill-switch tripped — ${stopped} bots stopped. Manual restart required.`);
          }
          // Permanent bans are never auto-retried; temporary bans wait their
          // full stated duration (e.g. 3 days) and then auto-reconnect.
          this._permanentBan = ban.permanent;
          this._bannedUntil = ban.until;
          connectGate.block(120000);
          // Some servers send the kick packet but leave the socket open. Close it
          // ourselves so the ban settles immediately instead of looking like a
          // generic join timeout.
          this._later(() => { try { if (this.bot) this.bot.end('Banned by server'); } catch (_) {} }, 300);
        }
      }
      if (/slow down|connecting too quickly|too many connections|rate.?limit|throttl|too fast|try again later|too many login/i.test(r)) {
        this._throttleHits = (this._throttleHits || 0) + 1;
        // The server's own text says a few seconds. A 3–20 minute pause (and
        // worse, a global pause for every bot) was what kept the fleet offline.
        const wait = connectGate.rateLimitDelay(this._throttleHits) + Math.floor(Math.random() * 3000);
        const gateKey = this._gateKey || (this.proxy && this.proxy.ip) || '';
        this._rateLimitedUntil = now() + wait;
        connectGate.blockIp(gateKey, wait);
        // Rotate off the throttled egress address after the short cool-off
        // instead of pinning this bot to it for minutes.
        this._rotateRoute = true;
        this._retries = 0;
        this.addLog('warn', `Server rate-limited ${gateKey || 'this proxy IP'} — cooling ${Math.ceil(wait / 1000)}s and rotating.`);
      }
      const short = r.length > 220 ? r.slice(0, 217) + '…' : r;
      // Velocity sometimes drops a healthy session with this generic backend
      // error. It is not a ban, a rate limit or a proxy failure: rejoin on the
      // same route after a few seconds instead of entering the 8s+ backoff.
      const transient = isTransientKick(r);
      if (transient) this._transientKickUntil = now() + 30000;
      // The old game session can outlive its socket by ~30s. Reconnecting on a
      // fresh IP just gets "already online" again and burns good routes.
      if (/already online/i.test(r)) this._ghostSessionUntil = now() + 45000;
      let label = transient ? 'Rejoining after server error…' : 'Kicked — reconnecting';
      if (ipBlock) label = 'Proxy IP blocked — rotating route';
      else if (/verification failed|verify/i.test(r)) label = 'Server verification failed';
      else if (/blocked from entering/i.test(r)) label = 'Temporarily blocked by server';
      else if (/banned/i.test(r)) label = 'Banned by server';
      else if (/slow down|too quickly|throttl/i.test(r)) label = 'Server rate-limited joins';
      this.setStatus('reconnecting', label);
      this.lastError = short || this.lastError;
      this.addLog('err', `Server rejected the login: ${short || 'no reason given'}`);
      broadcastDisruption(this, 'kick', short || label);
      if (/guard|bot verification|failed.*verif/i.test(r)) {
        this._guardKicked = true;
      }
    });

    bot.on('error', (err) => {
      if (!live()) return;
      const code = err && err.code;
      const msg = clean((err && err.message) || err, 300);
      this.lastError = msg;
      if (OFFLINE_CODES.includes(code)) {
        this.addLog('warn', `Server unreachable (${code}).`);
        // A mid-session socket reset means this route died while the bot was
        // already online. Treat it like the backend internal-error kick: retire
        // the pin and re-home instead of reconnecting to the same bad IP.
        if (this.connectedAt) {
          this._socketResets = (this._socketResets || 0) + 1;
          if (this._socketResets >= 2) {
            // Two live sessions died on this address. It is a dead route, not
            // a one-off Velocity hiccup: release the pin so the fast retry
            // picks a different proxy instead of looping on the same IP.
            this._rotateRoute = true;
            this._retries = 0;
          } else {
            this._transientKickUntil = now() + 30000;
          }
        }
      } else {
        this.addLog('err', `Error: ${msg}`);
        broadcastDisruption(this, 'crash', msg);
      }
    });

    bot.on('end', (reason) => {
      // A stale socket ending must not clear or reconnect the live session.
      if (!live()) return;
      this._clearTimers();
      this._stopAfk();
      this._stopAutomation();
      this._verifying = false;
      // A tunnel can fail in two ways: it never completes the Minecraft
      // handshake, or the server drops the session with a backend internal
      // error. In both cases the route is bad for this bot — drop the pin so
      // the fast retry cannot reuse the same IP (the letsdoit loop).
      const route = this.proxy ? `${this.proxy.ip || this.proxy.host}:${this.proxy.port}` : '';
      const sessionSec = this.connectedAt ? Math.round((now() - this.connectedAt) / 1000) : 0;
      const endReason = clean(String(reason || this._lastKick || ''), 240);
      broadcastDisruption(this, 'disconnect', endReason || 'Disconnected');
      // Every completed session is uptime evidence for its route — including
      // deliberate restarts. Handshakes that never reached spawn have no
      // sessionSec and must not earn credit.
      if (this.proxy && sessionSec > 0) {
        proxyPool.reportSession(this.proxy, sessionSec * 1000, endReason);
      }
      // A rotation is owned by the session that requested it. Clear it here
      // so a later stale `end` cannot rotate a healthy reconnect as well.
      const rotateRoute = !!this._rotateRoute;
      this._rotateRoute = false;
      const outcome = classifyDisconnect({
        proxy: this.proxy,
        wanted: this.wanted,
        connectedAt: this.connectedAt,
        sawKick: this._sawKick,
        lastKick: this._lastKick,
        permanentBan: this._permanentBan,
        bannedUntil: this._bannedUntil,
        rateLimitedUntil: this._rateLimitedUntil,
        transientKickUntil: this._transientKickUntil,
        ghostSessionUntil: this._ghostSessionUntil,
        rotateRoute,
        now: now(),
      });
      const { handshakeFailed, silentDrop, routeFailed, severity, ghostWait, transientWait } = outcome;
      this._transientKickUntil = 0;
      if (routeFailed && this.proxy) {
        // A server-side IP block or two dead live sessions must release the
        // pin unconditionally — even a "proven" route is useless once its
        // address is blocked. A plain failed handshake only cools the route
        // while keeping a proven IP reserved for its owner.
        if (severity === 'rotate') {
          proxyPool.reportFailure(this.proxy);
          proxyPool.release(this.id);
        } else if (severity === 'cooldown') proxyPool.handleHandshakeFailure(this.id, this.proxy);
        else {
          proxyPool.reportGameFailure(this.proxy);
          proxyPool.release(this.id);
        }
        // Clear the stale label too, so the dashboard never shows two bots
        // "on" the same IP while one is actually still reconnecting. The
        // assignment in the pool survives when the route was proven.
        this.proxy = null;
      }
      this.connectedAt = null;
      this.joinedAt = null;
      this.players = 0;
      this.health = null;
      this.food = null;
      this.position = null;
      this.ping = null;
      this.loggedIn = false;
      this.switched = false;
      this.bot = null;
      // A reconnect is a new session: it must get its own /afk and its own
      // arena walk instead of inheriting the previous session's "already sent".
      this._autoAfkSent = false;
      this._autoAfkAttempts = 0;
      this._stopTpaRestore();
      this._clearTpaPlaceTimer();
      this._tpaPlacePending = false;
      this.emit();

      if (!this.wanted) {
        this.setStatus('stopped', 'Stopped');
        return;
      }
      if (ghostWait > 0) {
        this.setStatus('reconnecting', 'Waiting for old session to expire…');
        this.addLog('warn', `Server still has this player online — waiting ${Math.ceil(ghostWait / 1000)}s before retrying the same route.`);
        this._later(() => this._connect(), ghostWait + 1000);
        return;
      }
      if (transientWait > 0) {
        // The Velocity backend error is not the proxy's fault. Keep the pin and
        // rejoin on the same address after its session settles; retiring the
        // route here is what pushed long-lived bots into the untested pool.
        this.setStatus('reconnecting', 'Rejoining after server error…');
        this.addLog('warn', `Server backend error — keeping ${route || 'the same route'} and rejoining in ${Math.ceil(transientWait / 1000)}s.`);
        this._later(() => this._connect(), transientWait + 1000);
        return;
      }
      this.addLog('warn', `Disconnected${endReason ? ` (${endReason})` : ''} — ${route || 'no route'} after ${sessionSec}s online; ${routeFailed ? (severity || 'route failure') : 'no route failure'}.`);
      if (routeFailed && this._proxyTries < 3) {
        this._proxyTries++;
        this.setStatus('reconnecting', 'Switching proxy…');
        this.addLog('warn', handshakeFailed
          ? `${route} never reached spawn — trying another route.`
          : silentDrop
            ? `${route} dropped the session without a reason — trying another route.`
            : `${route} failed mid-session — trying another route.`);
        this._later(() => this._connect(), 800);
        return;
      }
      this._proxyTries = 0;
      this.setStatus('reconnecting', 'Disconnected');
      if (severity === 'rotate') this._retries = 0;
      this._retries = (this._retries || 0) + 1;
      // Kick reasons are read from the tunnel itself — never retry direct,
      // even when a proxy closes before the server's reason packet arrives.
      this._sawKick = false;
      let delay;
      if (severity === 'rotate') {
        // The new IP is already free; a long sleep here is what leaves bots
        // offline for minutes after an egress-IP block or a dead route.
        delay = 1200 + Math.floor(Math.random() * 1800);
      } else if (this._bannedUntil && now() < this._bannedUntil) {
        delay = (this._bannedUntil - now()) + Math.floor(Math.random() * 120000);
      } else if (this._rateLimitedUntil && now() < this._rateLimitedUntil) {
        // Politely wait out the limiter instead of feeding it.
        delay = (this._rateLimitedUntil - now()) + Math.floor(Math.random() * 15000);
      } else {
        // Dead routes are retired by the pool; a long sleep here only keeps a
        // wanted bot offline. Retry with a fresh route every ~30s at most.
        delay = routeRetryDelay(this._retries) + Math.floor(Math.random() * 3000);
      }
      if (this._guardKicked) delay = Math.max(delay, 30000);
      this._scheduleReconnect(delay);
    });
  }

  _scheduleReconnect(delay) {
    if (this._permanentBan) {
      this.nextRetryAt = null;
      this.setStatus('banned', 'Permanently banned — appeal required');
      if (!this._pauseLogged) {
        this._pauseLogged = true;
        this.addLog('warn', 'Auto-reconnect paused after a permanent ban. Use the appeal link in the player card — restart only after staff clears it.');
      }
      return;
    }
    if (!this.wanted || !this.autoReconnect) {
      if (this.wanted) {
        this.setStatus('offline', 'Offline (auto-reconnect off)');
        this.addLog('warn', 'Auto-reconnect is off — bot stays offline.');
      }
      return;
    }
    this.nextRetryAt = now() + delay;
    if (this._banText) {
      this.setStatus('banned', `Banned · next attempt in ${Math.max(1, Math.round(delay / 60000))} min`);
    } else {
      this.setStatus('reconnecting', `Retrying in ${Math.round(delay / 1000)}s…`);
    }
    this._later(() => {
      if (!this.wanted) return;
      this.addLog('info', 'Reconnecting…');
      this._connect();
    }, delay);
  }

  // ── trusted-player TPA → /tpaaccept RO0MII → Confirm GUI ──
  // This server needs the player name: plain /tpaccept does nothing.
  _maybeAcceptTpa(message) {
    // Bot-level ownership gate. A killer bot (or a bot with no TPA owner) must
    // never also drive the trusted RO0MII clicker. syncTpaOwner() is the only
    // writer of these flags.
    if (this._tpaQueueBlocked || this._tpaOwner === 'killer' || this._tpaOwner === 'none') return;
    if (!this.bot || !this.bot.player || this.status !== 'online' || !this.loggedIn) return;
    if (now() - this._lastTpaAcceptAt < 15000) return;
    const text = tpaNorm(message);
    // "You have requested ..." is the echo of our own /tpa or /tpahere.
    if (TPA_SELF_RE.test(text)) return;
    // A player saying "RO0MII: teleport..." in chat is not a request.
    if (TPA_SPEAKER_RE.test(text)) return;
    if (!TPA_REQUEST_RE.test(text)) return;

    this._lastTpaAcceptAt = now();
    this._tpaClickUntil = now() + 20000;
    this.addLog('ok', `TPA: ${TPA_PLAYER} requested a teleport — accepting with /tpaaccept ${TPA_PLAYER}.`);
    const cmd = `/tpaaccept ${TPA_PLAYER}`;
    try {
      this.sendChat(cmd);
      this._armTpaPlacement('incoming tpahere');
      this.addLog('info', 'TPA: waiting for the confirmation GUI to click Confirm.');
    } catch (e) {
      this._tpaClickUntil = 0;
      this.addLog('err', `TPA: ${cmd} failed: ${e.message || e}`);
    }
  }

  _itemText(it) {
    const parts = [];
    try { if (it && it.displayName) parts.push(chatText(it.displayName) || String(it.displayName)); } catch (_) {}
    try { if (it && it.name) parts.push(String(it.name)); } catch (_) {}
    try {
      if (it && Array.isArray(it.lore)) it.lore.forEach((l) => parts.push(chatText(l) || String(l)));
    } catch (_) {}
    return stripColor(parts.join(' '));
  }

  // Find the green glass "Confirm / OK" button in a teleport confirmation GUI.
  // Handles Unicode small-caps labels such as "ᴄᴏɴꜰɪʀᴍ". Green glass with a
  // confirm label wins; a confirm label or plain green glass are fallbacks.
  _tpaConfirmSlot(window, title) {
    const slots = (window && Array.isArray(window.slots)) ? window.slots : [];
    // Never consume an unrelated GUI while a TPA is pending. AFK windows are
    // already skipped by the caller; this guards inventories and other menus.
    const looksTpa = /teleport|\btpa\b|confirm|accept|request/i.test(tpaNorm(title || ''));
    const candidates = [];
    for (let i = 0; i < slots.length; i++) {
      const it = slots[i];
      if (!it) continue;
      const text = tpaNorm(this._itemText(it));
      if (!text) continue;
      const name = tpaNorm(String(it.name || ''));
      const glass = (TPA_GLASS_RE.test(name) && /glass|pane/i.test(name)) ||
                    (TPA_GLASS_RE.test(text) && /glass|pane/i.test(text));
      const confirm = TPA_CONFIRM_RE.test(text);
      const score = glass && confirm ? 3 : confirm ? 2 : glass ? 1 : 0;
      if (score) candidates.push({ slot: i, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (!best) return null;
    // A green glass + Confirm label is unambiguous; weaker matches only on a
    // window that actually looks like a teleport confirmation.
    return best.score >= 3 || looksTpa ? best.slot : null;
  }

  // ── placing the bot at RO0MII's spot with /tpa ──
  // The server sends every reconnecting bot to spawn, and the bots cannot use
  // /sethome, /home or /back. A spot reached by TPA is therefore learned here
  // and restored by asking RO0MII again; /afk would only return to spawn.
  _clearTpaPlaceTimer() {
    if (this._tpaPlaceTimer) { clearInterval(this._tpaPlaceTimer); this._tpaPlaceTimer = null; }
  }

  _tpaPlayerOnline() {
    const players = this.bot && this.bot.players ? Object.values(this.bot.players) : [];
    return players.some((p) => p && tpaNorm(String(p.username || p.displayName || '')).toLowerCase() === TPA_PLAYER.toLowerCase());
  }

  _armTpaPlacement(reason) {
    const fromPos = this.bot && this.bot.entity ? this.bot.entity.position : null;
    this._tpaPlaceFrom = fromPos ? { x: fromPos.x, y: fromPos.y, z: fromPos.z } : null;
    this._tpaPlaceUntil = now() + 45000;
    this._tpaPlacePending = false;
    this._tpaPlaceIsRestore = false;
    this._clearTpaPlaceTimer();
    this.addLog('info', `TPA: watching for the landing spot (${reason}).`);
    const from = this._tpaPlaceFrom;
    this._tpaPlaceTimer = setInterval(() => {
      if (now() > this._tpaPlaceUntil) { this._clearTpaPlaceTimer(); return; }
      if (!this.bot || !this.bot.entity || !this.bot.entity.position) return;
      const p = this.bot.entity.position;
      // Chat confirmation is preferred, but a large position jump is proof
      // too when the server skips the "teleported successfully" message.
      const moved = from ? Math.hypot(p.x - from.x, p.z - from.z) : 0;
      const changedY = from ? Math.abs(p.y - from.y) : 0;
      if (moved > 3 || changedY > 3) this._onTpaTeleport('position jump');
    }, 1000);
    if (this._tpaPlaceTimer.unref) this._tpaPlaceTimer.unref();
  }

  _onTpaTeleport(reason) {
    if (this._tpaPlacePending) return;
    this._tpaPlacePending = true;
    this._clearTpaPlaceTimer();
    this._cancelAfkSequence();
    if (this._autoAfkRetryTimer) { clearInterval(this._autoAfkRetryTimer); this._autoAfkRetryTimer = null; }
    // A TPA landing is not an /afk arena teleport: never start the walk.
    this._afkSequence = { armedAt: now(), teleported: true, walked: true, tpa: true };
    this._autoAfkSent = true;
    this._autoAfkAttempts = 3;
    const wasRestore = this._tpaPlaceIsRestore;
    this.addLog('ok', `TPA: landing at ${TPA_PLAYER}'s spot confirmed (${reason}) — checking the position.`);
    this._later(() => {
      if (!this.bot || !this.bot.entity || !this.bot.entity.position) return;
      const p = this.bot.entity.position;
      if (![p.x, p.y, p.z].every(Number.isFinite)) return;
      const spot = `${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}`;
      const h = this._arenaHome;
      const matchesSaved = h && Math.hypot(p.x - h.x, p.z - h.z) <= 3 && Math.abs(p.y - h.y) <= 3;
      if (wasRestore && !matchesSaved) {
        // RO0MII has moved since the spot was saved. Keep the saved spot and
        // retry later when RO0MII is back there; a fresh manual /tpa can still
        // teach the bot a new spot.
        this._tpaPlacePending = false;
        this._tpaPlaceUntil = 0;
        this.addLog('warn', `TPA restore landed at ${spot}, not the saved spot ${h ? `${h.x.toFixed(1)},${h.z.toFixed(1)}` : 'unknown'} — keeping the saved spot.`);
        return;
      }
      this._stopTpaRestore();
      this._arenaHome = { x: p.x, y: p.y, z: p.z };
      this._arenaHomePlaced = true;
      this._inAfkArena = true;
      this._tpaPlacePending = false;
      this._tpaPlaceUntil = 0;
      this.setStatus('online', 'AFK arena');
      this.addLog('ok', `TPA spot saved: ${spot}. Reconnects will ask ${TPA_PLAYER} to place the bot here again.`);
      try { if (this.hooks && this.hooks.save) this.hooks.save(); } catch (_) {}
      this.emit();
    }, 1800);
  }

  _stopTpaRestore() {
    if (this._tpaRestoreTimer) { clearInterval(this._tpaRestoreTimer); this._tpaRestoreTimer = null; }
    this._awaitingTpaRestore = false;
  }

  _startTpaRestore() {
    if (!this.autoAfk || !this.wanted || !this.bot || !this.bot.player) return;
    const p = this.bot && this.bot.entity ? this.bot.entity.position : null;
    if (!savedSpotNeedsTpa(this._arenaHome, p, this._arenaHomePlaced)) {
      if (this._atLearnedArena()) this._stayAtLearnedArena();
      return;
    }
    if (this._tpaRestoreTimer) return;
    this._tpaRestoreLoggedAt = 0;
    this._awaitingTpaRestore = true;
    const h = this._arenaHome;
    this.addLog('warn', `AFK spot ${h.x.toFixed(1)},${h.z.toFixed(1)} is not this session's position — waiting for ${TPA_PLAYER}'s "onna" to send /tpa; /afk skipped.`);
    this.setStatus('online', `Waiting for ${TPA_PLAYER}'s onna`);
    // Only watch for the user placing the bot manually or through the queue.
    // Reconnect itself must never send an outgoing /tpa.
    this._tpaRestoreTimer = setInterval(() => this._checkTpaRestore(), 30000);
    if (this._tpaRestoreTimer.unref) this._tpaRestoreTimer.unref();
  }

  _checkTpaRestore() {
    if (!this.wanted || !this.bot || !this.bot.player) return;
    if (this._atLearnedArena()) {
      this._stopTpaRestore();
      this._stayAtLearnedArena();
      this.addLog('ok', 'TPA restore: bot is back at the saved spot — no /tpa needed.');
      return;
    }
    if (now() - this._tpaRestoreLoggedAt > 120000) {
      this._tpaRestoreLoggedAt = now();
      this.addLog('info', `TPA restore: still at spawn — waiting for ${TPA_PLAYER}'s "onna" (no automatic /tpa, no /afk).`);
    }
  }

  // ── trusted-player chat helpers ──
  // On 1.21 the messagestr `sender` argument is a UUID, not the player name.
  // Resolve it from the packet's formatted name (original.with) or the tab
  // list, and fall back to the visible "<RO0MII> ..." / "RO0MII: ..." prefix.
  _fromTpaPlayer(raw, original, sender) {
    const wanted = TPA_PLAYER.toLowerCase();
    const isWanted = (name) => name && tpaNorm(String(name)).toLowerCase() === wanted;
    if (original && Array.isArray(original.with)) {
      for (const entry of original.with) {
        if (entry && typeof entry.toString === 'function' && isWanted(entry.toString())) return true;
      }
    }
    if (sender && this.bot && this.bot.players) {
      const player = this.bot.players[sender];
      if (player && isWanted(player.username)) return true;
    }
    return /^\s*(?:<\s*)?RO0MII\s*(?:>|:)/i.test(tpaNorm(raw));
  }

  // Strip the visible sender prefix so only the message body is compared.
  _tpaCommandText(raw) {
    return tpaCommandText(raw);
  }

  // ── auto login ──
  _onMessage(raw, original, sender) {
    const message = stripColor(raw);
    // Don't flood the console with other players' join/leave spam. The bot's
    // own join/leave is already logged as a real event.
    const joinLeave = /^(?:\[\+\]|\[-\]|▶|◀)?\s*[A-Za-z0-9_.]{1,16}\s+(?:joined|left|quit)\s+(?:the\s+)?(?:server|game|lobby)\b/i.test(message);
    if (!joinLeave) this.addLog('chat', message);

    if (VERIFY_PROMPT.test(message)) {
      if (/you are being verified|please do not move.*automatic/i.test(message)) {
        this._verifying = true;
        if (this._verifyTimer) clearTimeout(this._verifyTimer);
        this._verifyTimer = setTimeout(() => { this._verifying = false; this._verifyTimer = null; }, 20000);
        this.addLog('warn', 'GUARD bot-check — pausing all actions for up to 20s.');
        return;
      }
      if (/verification.*(?:complete|passed|success)|you(?:'ve| have) passed/i.test(message)) {
        this._verifying = false;
        if (this._verifyTimer) { clearTimeout(this._verifyTimer); this._verifyTimer = null; }
        this.addLog('ok', 'GUARD verification passed.');
      }
    }
    if (this._verifying) return;

    // Trusted-player teleport request → /tpaaccept RO0MII → Confirm GUI.
    this._maybeAcceptTpa(message, original);

    // A RO0MII player chat (not the system request line) starts the sequential
    // /tpa RO0MII queue across the AFK-arena bots. An acceptance message
    // advances the queue after the requested cooldown.
    if (manager && manager.tpaQueue) {
      const fromRoomii = this._fromTpaPlayer(message, original, sender);
      // Only the exact "onna" message from RO0MII starts the queue — ordinary
      // chat from that account must never move the bots or send /tpa.
      if (isTpaQueueTrigger(message, fromRoomii)) {
        startTpaQueue(this);
      }
      if (manager.tpaQueue.active &&
          /\b(?:accepted|approved)\b[^\n.]{0,80}\b(?:teleport|tpa|tpahere|request)\b|\b(?:teleport|tpa) request accepted\b/i.test(message)) {
        onTpaQueueAccepted(this);
      }
    }

    // A TPA landing is the user's chosen spot, not an /afk arena teleport.
    // Save the post-teleport position and never start the arena walk for it.
    const tpaText = tpaNorm(message);
    if (this._tpaPlaceUntil > now() && !this._tpaPlacePending) {
      if (isTpaTeleportProof(tpaText)) {
        this._onTpaTeleport('teleport message');
      } else if (isTpaAcceptance(tpaText)) {
        // Acceptance alone can arrive before the server moves the player. Keep
        // watching for the position jump instead of saving the old coordinates.
        this._tpaPlaceUntil = Math.max(this._tpaPlaceUntil, now() + 30000);
        this.addLog('info', `TPA: ${TPA_PLAYER} accepted — waiting for the landing position.`);
      }
    }

    // Server announcement confirming the arena teleport (ignore player chat).
    // Accept it even if the GUI/click sequence was missed: the teleport text
    // itself is proof the bot is in the arena and must do its one short walk.
    if (this.autoAfk && this.status === 'online' && this._autoAfkSent &&
        !this._tpaPlacePending && this._tpaPlaceUntil <= now() &&
        (!this._afkSequence || (!this._afkSequence.teleported && !this._afkSequence.walked)) &&
        /\b(?:afk[ -]?arena|teleported successfully|teleport(?:ed)? to (?:the )?afk)\b/i.test(message) &&
        !/^[A-Za-z0-9_.]{1,16}\s*:/.test(message)) {
      this._afkTeleportDetected('server message');
    }

    // Login success?
    if (!this.loggedIn && LOGIN_SUCCESS.some((r) => r.test(message))) {
      this._loginSuccess('server confirmed');
    }

    // Auth prompt?
    if (this.autoLogin && !this.loggedIn) {
      const isPrompt = LOGIN_PROMPTS.some((r) => r.test(message)) || REGISTER_PROMPTS.some((r) => r.test(message));
      if (isPrompt) {
        if (now() - this._lastPromptAt > 3000) this.addLog('auth', `Auth prompt: ${message.slice(0, 120)}`);
        this._lastPromptAt = now();
        this._tryLogin(message);
      }
    }

    // Lobby / restart → re-switch when enabled.
    if (this.autoSwitch && (LOBBY_PROMPT.test(message) || RESTART_COUNTDOWN.test(message))) {
      if (now() - this._lobbyReswitchAt > 30000) {
        this._lobbyReswitchAt = now();
        this.addLog('warn', 'Restart/lobby detected — re-joining in 5s.');
        this._scheduleSwitch('lobby/restart', 5000);
      }
    }
  }

  _tryLogin(text) {
    if (!this.wanted || !this.autoLogin || this.loggedIn) return;
    if (!this.bot || !this.bot.player) {
      // Prompt arrived before spawn — replay it once we're in.
      this._pendingAuthText = text || '';
      return;
    }
    if (now() < this._loginCooldown) return;
    const isRegister = REGISTER_PROMPTS.some((r) => r.test(text));
    this._sendLogin(isRegister);
  }

  _sendLogin(isRegister) {
    if (!this.wanted || !this.bot || !this.bot.player || this.loggedIn) return;
    if (this.loginAttempts >= 5) {
      if (!this._loginGaveUp) {
        this._loginGaveUp = true;
        this.addLog('err', 'Auto-login failed after 5 attempts — check the password for this bot.');
      }
      return;
    }
    this.loginAttempts += 1;
    const pw = this.password || DEFAULT_MC_PASSWORD;
    const cmd = isRegister ? `/register ${pw} ${pw}` : `/login ${pw}`;
    try {
      this.bot.chat(cmd);
      this.addLog('auth', `→ ${isRegister ? '/register' : '/login'} ${mask(pw)}  (attempt ${this.loginAttempts}/5)`);
    } catch (e) {
      this.addLog('err', `Could not send login command: ${e.message || e}`);
      return;
    }
    this._loginCooldown = now() + 5000;

    if (this._loginRetry) clearTimeout(this._loginRetry);
    this._loginRetry = setTimeout(() => {
      this._loginRetry = null;
      if (this.wanted && this.bot && this.bot.player && !this.loggedIn) {
        this.addLog('warn', 'No login confirmation yet — retrying…');
        this._sendLogin(isRegister);
      }
    }, 5000);

    // Some servers never confirm. If no fresh prompt arrived after 8s, assume
    // authentication worked so the optional server-switch can still run.
    if (this._assumeLogin) clearTimeout(this._assumeLogin);
    const sentAt = now();
    this._assumeLogin = setTimeout(() => {
      this._assumeLogin = null;
      if (!this.wanted || !this.bot || !this.bot.player || this.loggedIn) return;
      if (this._lastPromptAt > sentAt) return; // a new prompt arrived — keep retrying
      this.loggedIn = true;
      this._loggedInAt = now();
      this._loginGaveUp = false;
      this.addLog('info', 'No further login prompt — assuming authentication succeeded.');
      this._afterLogin();
    }, 8000);
  }

  _loginSuccess(via) {
    if (this.loggedIn) return;
    this.loggedIn = true;
    this._loggedInAt = now();
    this.loginAttempts = 0;
    this._loginGaveUp = false;
    if (this._loginRetry) { clearTimeout(this._loginRetry); this._loginRetry = null; }
    if (this._assumeLogin) { clearTimeout(this._assumeLogin); this._assumeLogin = null; }
    this.addLog('ok', `Logged in${via ? ` (${via})` : ''}.`);
    this.emit();
    this._afterLogin();
  }

  _afterLogin() {
    if (this.autoSwitch) this._scheduleSwitch('after login', this.switchDelay);
  }

  // ── server switch ──
  _scheduleSwitchFallback() {
    if (!this.autoSwitch) return;
    this._scheduleSwitch('join fallback', 8000);
  }

  _scheduleSwitch(reason, delay) {
    if (!this.autoSwitch || !this.switchCommand) return;
    if (this._switchTimer) clearTimeout(this._switchTimer);
    this._switchTimer = setTimeout(() => {
      this._switchTimer = null;
      if (!this.wanted || !this.bot || !this.bot.player) return;
      // Never switch away while an auth prompt is still unresolved.
      if (this.autoLogin && this._loginPromptSeen && !this.loggedIn) {
        this.addLog('warn', 'Not switching yet — login is still pending.');
        return;
      }
      this._doSwitch(reason);
    }, delay);
  }

  _doSwitch(reason) {
    if (!this.bot || !this.bot.player) return;
    if (this.switched) return;
    try {
      this.bot.chat(this.switchCommand);
      this.switched = true;
      this.addLog('info', `Server switch → ${this.switchCommand} (${reason})`);
      this.emit();
      if (this.reswitch) this._scheduleReswitch();
    } catch (e) {
      this.addLog('err', `Server switch failed: ${e.message || e}`);
    }
  }

  _scheduleReswitch() {
    if (!this.autoSwitch || !this.reswitch) return;
    if (this._reswitchTimer) clearTimeout(this._reswitchTimer);
    const delay = 5 * 60 * 1000 + Math.floor(Math.random() * 5 * 60 * 1000);
    this._reswitchTimer = setTimeout(() => {
      this._reswitchTimer = null;
      if (this.wanted && this.bot && this.bot.player) {
        try {
          this.bot.chat(this.switchCommand);
          this.addLog('info', `Periodic re-switch → ${this.switchCommand}`);
        } catch (_) {}
      }
      this._scheduleReswitch();
    }, delay);
  }

  // ── anti-AFK ──
  // ── auto-eat ──
  _foodScore(item) {
    if (!item || !item.name) return -1;
    // Keep special/risky foods for emergencies only.
    const special = ['golden_apple', 'enchanted_golden_apple', 'chorus_fruit', 'poisonous_potato',
      'spider_eye', 'pufferfish', 'suspicious_stew', 'rotten_flesh', 'honey_bottle'];
    if (special.includes(item.name)) return -0.5;
    try {
      const reg = this.bot && this.bot.registry;
      const f = reg && reg.foodsByName ? reg.foodsByName[item.name] : null;
      if (f) {
        const quality = Number.isFinite(f.effectiveQuality) ? f.effectiveQuality : (f.foodPoints || 0) * 2;
        return quality;
      }
    } catch (_) {}
    // Fallback ranking for older registries.
    const order = ['golden_apple', 'enchanted_golden_apple', 'cooked_beef', 'cooked_porkchop',
      'cooked_mutton', 'cooked_chicken', 'cooked_salmon', 'cooked_cod', 'bread', 'baked_potato',
      'pumpkin_pie', 'carrot', 'apple', 'sweet_berries', 'beef', 'porkchop', 'mutton', 'chicken',
      'salmon', 'cod', 'potato', 'melon_slice', 'cookie', 'rotten_flesh'];
    const i = order.indexOf(item.name);
    return i >= 0 ? 100 - i : -1;
  }

  _maybeEat() {
    if (!this.autoEat || this._eating) return;
    const b = this.bot;
    if (!b || !b.player || typeof b.food !== 'number') return;
    if (b.food > 14) return;
    let foods = [];
    try {
      foods = (b.inventory.items() || [])
        .map((it) => ({ it, score: this._foodScore(it) }))
        .filter((x) => x.score >= -0.5);
    } catch (_) {}
    if (!foods.length) {
      if (!this._eatWarned) {
        this._eatWarned = true;
        this.addLog('warn', `Auto-eat: food is ${b.food}/20 but there is nothing to eat in the inventory.`);
      }
      return;
    }
    foods.sort((x, y) => y.score - x.score);
    const target = foods[0].it;
    this._eating = true;
    Promise.resolve()
      .then(() => b.equip(target, 'hand'))
      .then(() => b.consume())
      .then(() => this.addLog('ok', `Auto-eat: ate ${target.displayName || target.name} (food ${b.food}/20).`))
      .catch((e) => this.addLog('warn', `Auto-eat failed: ${(e && e.message) || e}`))
      .finally(() => {
        this._eating = false;
        this._eatWarned = false;
        this._refresh(true);
      });
  }

  _startAfk() {
    if (!this.antiAfk || this._afkTimer) return;
    let step = 0;
    this._afkTimer = setInterval(() => {
      if (!this.bot || !this.bot.entity) return;
      if (this._verifying || this._afkWalkPaused) return;
      try {
        this.bot.swingArm('right');
        this.bot.look(Math.random() * Math.PI * 2, (Math.random() - 0.5) * 0.6, false);
        if (step % 2 === 0) {
          this.bot.setControlState('jump', true);
          setTimeout(() => { try { this.bot.setControlState('jump', false); } catch (_) {} }, 350);
        }
        step++;
      } catch (_) {}
    }, 8000);
  }

  // ── live stats ──
  _refresh(force = false) {
    if (!this.bot) return;
    if (!force && now() - this._refreshAt < 1500) return;
    this._refreshAt = now();
    try {
      this.players = Object.keys(this.bot.players || {}).length;
      if (typeof this.bot.health === 'number') this.health = Math.round(this.bot.health);
      if (typeof this.bot.food === 'number') this.food = Math.round(this.bot.food);
      if (this.bot.entity && this.bot.entity.position) {
        const p = this.bot.entity.position;
        this.position = { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) };
      }
      // Velocity/HungryBirds reports 0 for tab-list latency. Zero is not a
      // measured round trip, so keep it as "no data" instead of showing a
      // fake 0 ms / excellent connection in the panel.
      const tabPing = this.bot.player && this.bot.player.ping;
      this.ping = typeof tabPing === 'number' && Number.isFinite(tabPing) && tabPing > 0 ? Math.round(tabPing) : null;
    } catch (_) {}
    this.emit();
  }

  // ── actions from the dashboard ──
  sendChat(text, opts = {}) {
    const msg = clean(text, 250).trim();
    if (!msg) throw new Error('Message is empty.');
    if (!this.bot || !this.bot.player) throw new Error('Bot is not connected.');
    // A second /afk while a countdown or walk is still running would start a
    // duplicate session, so that stays ignored. Once the previous session has
    // finished, a manual /afk is a real request to AFK again: clear the stale
    // state and arm a fresh session instead of answering "AFK ignored".
    if (/^\/afk\b/i.test(msg) && !opts.allowAfkRetry) {
      const pending = this._afkSequence && !this._afkSequence.teleported && !this._afkSequence.walked;
      if (this._afkWalkActive || pending) {
        this.addLog('info', 'AFK ignored — a countdown or walk is already running.');
        return false;
      }
      if (this._inAfkArena || (this._afkSequence && this._afkSequence.walked)) {
        this._cancelAfkSequence();
        if (this._autoAfkRetryTimer) { clearInterval(this._autoAfkRetryTimer); this._autoAfkRetryTimer = null; }
        this.addLog('info', 'AFK: previous session finished — starting a new one.');
      }
    }
    this.bot.chat(msg);
    this.addLog('sent', msg);
    // /afk usually opens a chest-style GUI a few seconds later — arm the click.
    if (/^\/afk\b/i.test(msg)) {
      this._afkClickUntil = now() + 20000;
      // The arena announcement is only treated as proof for auto /afk. Manual
      // sends arm the same flag so the server's teleport line still triggers
      // the single walk (spawn and arena can share coordinates).
      this._autoAfkSent = true;
      this.addLog('info', 'AFK armed — the first slot of the GUI that opens will be clicked automatically.');
    }
    // Panel-typed /tpa, /tpahere or /tpaccept also opens a Confirm GUI. Arm it
    // unless the trusted-player handler already armed the very same window.
    if (TPA_SEND_RE.test(msg) && this._tpaClickUntil <= now()) {
      this._tpaClickUntil = now() + 30000;
      this.addLog('info', 'TPA armed — the Confirm glass in the GUI that opens will be clicked automatically.');
    }
    // Outgoing /tpa RO0MII (queue or panel) is how the user places the bot at
    // a specific spot. Learn the landing position when it completes.
    if (/^\/tpa\b/i.test(msg) && tpaNorm(msg).toLowerCase().includes(TPA_PLAYER.toLowerCase())) {
      this._armTpaPlacement('outgoing /tpa');
    }
  }

  _onWindowOpen(window) {
    if (!window) return;
    let title = '';
    try { title = stripColor(chatText(window.title) || String(window.title || '')).slice(0, 80); } catch (_) {}

    // Trusted-player TPA confirmation first — it must never be mistaken for
    // the AFK GUI that is armed by /afk.
    if (this._tpaClickUntil > now() && !/afk/i.test(tpaNorm(title))) {
      const slot = this._tpaConfirmSlot(window, title);
      const slots = Array.isArray(window.slots) ? window.slots : [];
      const labels = slots.map((it, i) => {
        if (!it) return null;
        const text = tpaNorm(this._itemText(it)).replace(/\s+/g, ' ').slice(0, 36);
        return text ? `${i}:${text}` : null;
      }).filter(Boolean).slice(0, 14);
      this.addLog('info', `TPA GUI opened${title ? `: ${title.slice(0, 60)}` : ''} — slots: ${labels.join(' | ') || '(empty)'}`);
      if (slot != null) {
        this._tpaClickUntil = 0;
        this.addLog('info', `TPA: clicking Confirm (slot ${slot}) in 0.4s.`);
        if (this._tpaClickTimer) clearTimeout(this._tpaClickTimer);
        this._tpaClickTimer = setTimeout(() => {
          this._tpaClickTimer = null;
          if (!this.bot) return;
          try {
            this.bot.clickWindow(slot, 0, 0);
            this.addLog('ok', `TPA: clicked Confirm in slot ${slot} automatically.`);
          } catch (e) {
            this.addLog('err', `TPA auto-click failed: ${e.message || e}`);
          }
        }, 400);
        return;
      }
    }

    // Automation modules own one GUI at a time. Forward the exact window only
    // to the module named by `_guiOwner`; GuiManager never owns a window and
    // must not receive this event. A running module suppresses the AFK clicker
    // only when it actually handles the window (or is awaiting an async result).
    if (this._routeAutomationWindow(window, title)) return;
    this._handleAfkWindowOpen(window, title);
  }

  // Returns true when an automation owner handled the window or an async
  // handler is still deciding. A stopped module, a missing handler or a sync
  // `false` falls through to the AFK clicker. Rejections are always logged.
  _routeAutomationWindow(window, title) {
    const automationOwner = this._guiOwner;
    if (automationOwner !== 'boneCollector'
        && automationOwner !== 'inventoryCleaner'
        && automationOwner !== 'tpKiller') {
      return false;
    }

    const module = this._automationModules && this._automationModules[automationOwner];
    if (!isAutomationModuleRunning(module) || typeof module.onWindowOpen !== 'function') {
      // Stale ownership from a crashed/stopped module would otherwise disable
      // every fallback until teardown.
      if (this._guiOwner === automationOwner) this._guiOwner = null;
      this.addLog('warn', `Automation GUI owner ${automationOwner} is not running — falling back.`);
      return false;
    }

    let result;
    try {
      result = module.onWindowOpen(window);
    } catch (e) {
      this.addLog('warn', `Automation GUI handler failed: ${e.message || e}`);
      return false;
    }

    if (result && typeof result.then === 'function') {
      // TpKiller.onWindowOpen is async. Do not let a rejection escape, and run
      // the normal fallback only when it reports that it did not handle this
      // window. The owner is kept: a running killer may still be armed for the
      // next TPA window.
      Promise.resolve(result)
        .then((didHandle) => {
          if (didHandle === true) return;
          this._handleAfkWindowOpen(window, title);
        })
        .catch((e) => {
          this.addLog('warn', `Automation GUI handler failed: ${e && e.message ? e.message : e}`);
        });
      return true;
    }

    return result === true;
  }

  _handleAfkWindowOpen(window, title) {
    if (now() > this._afkClickUntil) return;
    this._afkClickUntil = 0;
    this.addLog('info', `AFK GUI opened${title ? `: ${title.slice(0, 60)}` : ''} — clicking slot 1 in 0.4s.`);
    if (this._afkClickTimer) clearTimeout(this._afkClickTimer);
    this._afkClickTimer = setTimeout(() => {
      this._afkClickTimer = null;
      if (!this.bot) return;
      try {
        this.bot.clickWindow(0, 0, 0);
        this.addLog('ok', 'AFK: clicked the first slot automatically.');
        this._startAfkSequence();
      } catch (e) {
        this.addLog('err', `AFK auto-click failed: ${e.message || e}`);
      }
    }, 400);
  }

  // ── /afk → GUI click → countdown → arena → one random walk ──
  // Movement is plain walking. No block is mined, dug or placed.
  _startAfkSequence() {
    // A late GUI click or retry must not cancel a walk that is already in
    // progress: every AFK session gets exactly one walk, not a restart loop.
    if (this._afkWalkActive) {
      this.addLog('info', 'AFK: GUI click ignored — the session walk is already running.');
      return;
    }
    this._cancelAfkSequence();
    const p = this.bot && this.bot.entity && this.bot.entity.position;
    const dim = this.bot && this.bot.game && this.bot.game.dimension;
    this._afkSequence = {
      armedAt: now(),
      origin: p ? { x: p.x, y: p.y, z: p.z } : null,
      dimension: dim == null ? null : dim,
      teleported: false,
      walked: false,
    };
    this.addLog('info', 'AFK: countdown 5 → 4 → 3 → 2 → 1, waiting for the arena teleport.');
    for (let n = 5; n >= 1; n--) {
      this._later(() => {
        const seq = this._afkSequence;
        if (!seq || seq.teleported) return;
        this.addLog('info', `AFK: ${n}`);
        if (n === 1) this._watchAfkTeleport();
      }, (6 - n) * 1000);
    }
  }

  _watchAfkTeleport() {
    const seq = this._afkSequence;
    if (!seq || seq.teleported || this._afkTeleportTimer) return;
    const deadline = now() + AFK_TELEPORT_WATCH_MS;
    this._afkTeleportTimer = setInterval(() => {
      const s = this._afkSequence;
      if (!s) { this._cancelAfkSequence(); return; }
      if (!this.bot || !this.bot.entity) return;
      const p = this.bot.entity.position;
      let moved = 0;
      let height = 0;
      if (s.origin) {
        moved = Math.hypot(p.x - s.origin.x, p.z - s.origin.z);
        height = Math.abs(p.y - s.origin.y);
      }
      const dim = this.bot.game && this.bot.game.dimension;
      const dimChanged = s.dimension != null && dim != null && dim !== s.dimension;
      if (moved >= 10 || height >= 8 || dimChanged) {
        this._afkTeleportDetected(moved >= 10 ? `moved ${moved.toFixed(1)} blocks` : dimChanged ? 'world changed' : 'height changed');
        return;
      }
      if (now() > deadline) {
        // Spawn and the AFK arena share the same coordinates. Never treat
        // "standing near 0,73,0" as arena entry: that starts the walk during
        // the countdown, while the server is still freezing the player.
        // Only the teleport announcement is proof of a real arena session.
        this._cancelAfkSequence();
        this.addLog('warn', 'AFK: no teleport announcement — skipping the one-time move.');
      }
    }, 500);
  }

  _afkTeleportDetected(reason) {
    // The teleport announcement can arrive even when the GUI/click state was
    // missed under load. Do not lose the arena session just because there is
    // no sequence object yet — create a minimal one and still walk once.
    let seq = this._afkSequence;
    if (!seq) {
      const pos = this.bot && this.bot.entity ? this.bot.entity.position : null;
      seq = this._afkSequence = {
        armedAt: now(),
        origin: pos ? { x: pos.x, y: pos.y, z: pos.z } : null,
        dimension: this.bot && this.bot.game ? this.bot.game.dimension : null,
        teleported: false,
        walked: false,
      };
    }
    if (seq.teleported || seq.walked) return;
    seq.teleported = true;
    this._inAfkArena = true;
    if (this.status === 'online') this.setStatus('online', 'AFK arena');
    if (this._afkTeleportTimer) { clearInterval(this._afkTeleportTimer); this._afkTeleportTimer = null; }
    this.addLog('ok', `AFK: arena reached (${reason}) — one walk of ${AFK_WALK_MIN}–${AFK_WALK_MAX} blocks away from spawn.`);
    this._later(() => this._afkWalkOnce(), 1500);
  }

  /** Manual one-walk trigger used by the panel/API for diagnostics. */
  walkNow(debug = false) {
    if (!this.bot || !this.bot.entity) throw new Error('Bot is not spawned.');
    if (this._afkWalkActive) return false; // one walk per session, never restart mid-walk
    this._cancelAfkSequence();
    this._afkSequence = { at: now(), teleported: true, walked: false };
    this._inAfkArena = true;
    if (this._afkWalkTimer) { clearInterval(this._afkWalkTimer); this._afkWalkTimer = null; }
    this._afkWalkPaused = false;
    this._afkWalkOnce(debug);
    return true;
  }

  _afkWalkOnce(debug = false) {
    const seq = this._afkSequence;
    if (!seq || !seq.teleported || seq.walked || !this.bot || !this.bot.entity) return;
    seq.walked = true;
    this._afkWalkPaused = true;
    this._afkWalkActive = true;
    const b = this.bot;
    const p = b.entity.position;
    // The teleport announcement can arrive before the server actually moves
    // the player. Use the position at walk start (after the settle delay),
    // not the teleport-time snapshot — that snapshot was ~596 blocks away in
    // the lobby and produced fake "596 blocks from spawn" walk results.
    const origin = { x: p.x, y: p.y, z: p.z };
    // A saved spot is reused: after the next /afk teleport the bot walks back
    // to where the user left it instead of taking a new random direction from
    // spawn. Only a spot inside this arena is valid.
    const h = this._arenaHome;
    const usableHome = h && Number.isFinite(h.x) && Number.isFinite(h.z) &&
      Math.abs(h.x - origin.x) <= 20 && Math.abs(h.z - origin.z) <= 20 &&
      Math.abs((h.y || origin.y) - origin.y) <= 10 &&
      !(Math.abs(h.x - origin.x) < 1 && Math.abs(h.z - origin.z) < 1);
    const returnTarget = usableHome
      ? { x: Math.floor(h.x), y: Math.floor(h.y || origin.y), z: Math.floor(h.z) }
      : null;
    if (!usableHome) {
      // No saved spot yet: learn the spawn position and let the walk choose a
      // fresh place. The final position is saved after the walk below.
      this._arenaHome = { x: origin.x, y: origin.y, z: origin.z };
      try { if (this.hooks && this.hooks.save) this.hooks.save(); } catch (_) {}
    }
    this._afkWalkOrigin = origin;
    this._afkWalkWaitStarted = 0;
    const token = (this._afkWalkToken || 0) + 1;
    this._afkWalkToken = token;
    // A previous engine may still be driving after a reconnect or a manual
    // retry. Stop it before this one takes the controls.
    if (this._afkWalkAbort) { try { this._afkWalkAbort.abort(); } catch (_) {} }
    const abort = new AbortController();
    this._afkWalkAbort = abort;
    if (returnTarget) {
      this.addLog('info', `AFK arena: returning to saved spot ${returnTarget.x},${returnTarget.z} (walking only)…`);
    } else {
      this.addLog('info', `AFK arena: mapping the arena and choosing one random ${AFK_WALK_MIN}–${AFK_WALK_MAX} block walk (walking only)…`);
    }
    this._afkWalkDeadline = now() + 60000;
    const route = this.proxy;

    // Dedicated engine: own grid + BFS + A* + anti-stuck driving. It waits for
    // the arena chunks, so the teleport gap no longer makes every direction
    // look blocked, and a blocked bot jumps/strafes/re-routes instead of
    // standing still (or turning in place) until the timeout.
    runArenaWalk(b, {
      target: returnTarget,
      minDistance: AFK_WALK_MIN,
      maxDistance: AFK_WALK_MAX,
      sneak: AFK_WALK_SNEAK,
      preferMin: Math.max(AFK_WALK_MIN, 6),
      chunkWaitMs: 15000,
      walkTimeoutMs: 45000,
      debugEveryMs: debug ? 1000 : 0,
      signal: abort.signal,
      onTrace: (text) => {
        if (/debug |steady|packet|heading|opening|freeze|rubber|reset|cancelled|grid |blocked|stuck|arrived|final/.test(text)) {
          this.addLog('info', `AFK walk: ${text}`);
        }
      },
    }).then((result) => {
      if (this._afkWalkToken !== token) return;
      this._afkWalkAbort = null;
      this._afkWalkTarget = result.target || null;
      const travelled = Math.max(result.moved || 0, result.walked || 0);
      if (result.ok) {
        if (route) proxyPool.reportOk(route);
        if (!returnTarget && b.entity && b.entity.position) {
          const end = b.entity.position;
          if (Math.abs(end.x - origin.x) <= 20 && Math.abs(end.z - origin.z) <= 20) {
            this._arenaHome = { x: end.x, y: end.y, z: end.z };
            try { if (this.hooks && this.hooks.save) this.hooks.save(); } catch (_) {}
          }
        }
        this._finishAfkWalk(`${travelled.toFixed(1)} blocks walked — target reached`);
      } else {
        // A route that cannot complete the one walk is not fit for the AFK
        // fleet even though its TCP tunnel looked healthy.
        if (route && (result.reason === 'server rubber-band' || result.reason === 'walk timeout')) {
          proxyPool.reportWalkFailure(route);
        }
        this._finishAfkWalk(`${travelled.toFixed(1)} blocks walked — ${result.reason}`);
      }
    }).catch((e) => {
      if (this._afkWalkToken !== token) return;
      this._afkWalkAbort = null;
      this._finishAfkWalk(`walk error: ${e && e.message ? e.message : e}`);
    });
  }

  _finishAfkWalk(reason) {
    this._afkWalkActive = false;
    if (this._afkWalkTimer) { clearInterval(this._afkWalkTimer); this._afkWalkTimer = null; }
    if (this._afkWalkOnGoal && this.bot) {
      try { this.bot.removeListener('goal_reached', this._afkWalkOnGoal); } catch (_) {}
      this._afkWalkOnGoal = null;
    }
    this._afkWalkPaused = false;
    try { if (this.bot && this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (_) {}
    try {
      if (this.bot) {
        this.bot.setControlState('forward', false);
        this.bot.setControlState('sprint', false);
        this.bot.setControlState('sneak', false);
        this.bot.setControlState('jump', false);
        this.bot.setControlState('left', false);
        this.bot.setControlState('right', false);
      }
    } catch (_) {}
    this.addLog('ok', `AFK arena: one-time walk finished — ${reason}.`);
  }

  switchNow() {
    if (!this.bot || !this.bot.player) throw new Error('Bot is not connected.');
    this.bot.chat(this.switchCommand);
    this.addLog('info', `Server switch → ${this.switchCommand} (manual)`);
  }

  loginNow() {
    if (!this.bot || !this.bot.player) throw new Error('Bot is not connected.');
    this.loggedIn = false;
    this.loginAttempts = 0;
    this._loginGaveUp = false;
    this._loginCooldown = 0;
    this._sendLogin(false);
  }

  updateConfig(patch) {
    const connectionChanged = ['name', 'host', 'port', 'version'].some((k) => patch[k] !== undefined && patch[k] !== this[k]);
    if (patch.name !== undefined) this.name = patch.name;
    if (patch.host !== undefined) this.host = patch.host;
    if (patch.port !== undefined) this.port = patch.port;
    if (patch.version !== undefined) this.version = patch.version;
    if (patch.password !== undefined) this.password = patch.password;
    if (patch.autoLogin !== undefined) this.autoLogin = !!patch.autoLogin;
    if (patch.autoSwitch !== undefined) this.autoSwitch = !!patch.autoSwitch;
    if (patch.switchCommand !== undefined) this.switchCommand = patch.switchCommand;
    if (patch.switchDelay !== undefined) this.switchDelay = clamp(Number(patch.switchDelay) || 4000, 1000, 60000);
    if (patch.autoReconnect !== undefined) this.autoReconnect = !!patch.autoReconnect;
    if (patch.autoAfk !== undefined) {
      this.autoAfk = !!patch.autoAfk;
      if (!this.autoAfk && this._autoAfkTimer) { clearTimeout(this._autoAfkTimer); this._autoAfkTimer = null; }
    }
    if (patch.antiAfk !== undefined) {
      this.antiAfk = !!patch.antiAfk;
      if (!this.antiAfk) this._stopAfk();
      else if (this.status === 'online') this._startAfk();
    }
    if (patch.autoEat !== undefined) this.autoEat = !!patch.autoEat;
    if (patch.reswitch !== undefined) this.reswitch = !!patch.reswitch;
    if (patch.groupIds !== undefined && Array.isArray(patch.groupIds)) this.groupIds = patch.groupIds.slice(0, 50);
    const automationPatch = {};
    for (const key of Object.keys(AUTOMATION_DEFAULTS)) {
      if (patch[key] !== undefined) automationPatch[key] = patch[key];
    }
    if (patch.automation && typeof patch.automation === 'object' && !Array.isArray(patch.automation)) {
      Object.assign(automationPatch, patch.automation);
    }
    if (Object.keys(automationPatch).length) {
      this._automation = normalizeAutomation(Object.assign({}, this._automation, automationPatch));
    }
    if (connectionChanged && (this.wanted || this.status === 'online')) {
      this.addLog('info', 'Connection settings changed — restarting bot.');
      this.restart();
    } else {
      // Apply automation toggles/config changes to the live module instances.
      // Restart modules whose start-time config changed; the others follow the
      // canonical flags through _syncAutomation().
      if (this.bot) {
        const modules = this._automationModules;
        if (modules) {
          if (modules.mineAndSell && modules.mineAndSell.running
              && ['mineAndSell', 'mineBlock', 'mineRadius'].some((k) => k in automationPatch)) {
            modules.mineAndSell.stop();
          }
          if (modules.boneCollector && modules.boneCollector.running
              && ['boneCollector', 'boneSpawner', 'boneChest', 'boneSlot', 'boneDelayMs'].some((k) => k in automationPatch)) {
            modules.boneCollector.stop();
          }
        }
        this._syncAutomation();
      }
      this.emit();
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Config validation + persistence
// ─────────────────────────────────────────────────────────────────────────────

// Automation config may arrive nested (`automation`) or as the canonical
// top-level fields used by older records. Merge both shapes; the nested object
// wins when a record has both.
function automationFields(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return {};
  const out = {};
  for (const key of Object.keys(AUTOMATION_DEFAULTS)) {
    if (rec[key] !== undefined) out[key] = rec[key];
  }
  if (rec.automation && typeof rec.automation === 'object' && !Array.isArray(rec.automation)) {
    Object.assign(out, rec.automation);
  }
  return out;
}

function normalizeConfig(input, existing) {
  const src = Object.assign({}, existing || {}, input || {});
  const name = clean(src.name, 16).trim();
  if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) {
    throw new Error('Player name must be 1–16 characters: letters, numbers or underscore.');
  }
  let host = clean(src.host, 253).trim().toLowerCase();
  host = host.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!host || !/^[a-z0-9._-]+$/i.test(host)) {
    throw new Error('Server IP / host looks invalid.');
  }
  const port = clamp(parseInt(src.port, 10) || 25565, 1, 65535);
  let version = clean(src.version, 20).trim() || '1.21.11';
  if (/^auto$/i.test(version)) version = 'auto';
  const password = clean(src.password == null ? DEFAULT_MC_PASSWORD : src.password, 64).trim();
  if (!password) throw new Error('Password cannot be empty.');
  const switchCommand = clean(src.switchCommand == null ? '/server oneblock' : src.switchCommand, 100).trim() || '/server oneblock';
  return {
    name,
    host,
    port,
    version,
    password,
    autoLogin: src.autoLogin !== false,
    autoSwitch: !!src.autoSwitch,
    switchCommand,
    switchDelay: clamp(parseInt(src.switchDelay, 10) || 4000, 1000, 60000),
    autoReconnect: src.autoReconnect !== false,
    autoAfk: src.autoAfk !== false,
    antiAfk: !!src.antiAfk,
    autoEat: src.autoEat !== false,
    reswitch: !!src.reswitch,
    groupIds: Array.isArray(src.groupIds) ? src.groupIds.filter((id) => typeof id === 'string').slice(0, 50) : [],
    automation: normalizeAutomation(Object.assign(
      {},
      automationFields(existing),
      automationFields(input),
    )),
  };
}

function loadStore() {
  ensureDir(DATA_DIR);
  try {
    const raw = JSON.parse(fs.readFileSync(BOTS_FILE, 'utf8'));
    const list = Array.isArray(raw) ? raw : raw.bots;
    const bots = Array.isArray(list) ? list.filter((b) => b && b.id && b.name && b.host).map((b) => {
      try {
        return Object.assign(normalizeConfig(b, b), {
          id: b.id,
          createdAt: b.createdAt || now(),
          desiredOn: !!b.desiredOn,
          arenaHome: b.arenaHome,
          arenaHomePlaced: !!b.arenaHomePlaced,
        });
      } catch (_) {
        return null;
      }
    }).filter(Boolean) : [];
    const groups = Array.isArray(raw && raw.groups) ? raw.groups.filter((g) => g && g.id && g.name).map((g) => ({
      id: g.id,
      name: clean(g.name, 40).trim() || 'Group',
      color: /^#[0-9a-f]{6}$/i.test(g.color) ? g.color : '#46e08a',
      botIds: Array.isArray(g.botIds) ? g.botIds.filter((id) => typeof id === 'string') : [],
      createdAt: g.createdAt || now(),
    })) : [];
    return { bots, groups };
  } catch (_) {
    return { bots: [], groups: [] };
  }
}

function saveConfigs() {
  try {
    ensureDir(DATA_DIR);
    const data = {
      savedAt: new Date().toISOString(),
      bots: Array.from(manager.bots.values()).map((b) => b.config()),
      groups: Array.from(manager.groups.values()).map((g) => ({
        id: g.id,
        name: g.name,
        color: g.color,
        botIds: g.botIds.slice(),
        createdAt: g.createdAt,
      })),
    };
    const tmp = BOTS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, BOTS_FILE);
  } catch (e) {
    log('save failed:', e.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Payout store, accounting, Discord lifecycle and SSE
// ─────────────────────────────────────────────────────────────────────────────

// Load once at boot. Real I/O errors are logged and leave the store unavailable
// rather than silently replacing an unreadable payout.json with defaults.
function loadPayoutState() {
  try {
    payoutStore = loadPayoutStore(PAYOUT_FILE);
    payoutAccountedClaims.clear();
    for (const claim of payoutStore.claims || []) {
      if (claim && claim.status === 'paid') payoutAccountedClaims.add(claim.id);
    }
    return true;
  } catch (err) {
    payoutStore = null;
    log('payout store load failed:', err && err.message ? err.message : err);
    return false;
  }
}

function savePayoutState() {
  if (!payoutStore) return null;
  try {
    // Persist a normalized copy but keep the in-memory store (including the
    // claims array and each claim object) intact. Task 9's bridge checks the
    // claim object returned by createClaim() after flushing, so replacing the
    // array here would make a paid claim look queued to Discord.
    savePayoutStore(PAYOUT_FILE, payoutStore);
    return payoutStore;
  } catch (err) {
    log('payout save failed:', err && err.message ? err.message : err);
    return null;
  }
}

// Credit only claims that have just become `paid`. Paid claims present at boot
// are seeded into `payoutAccountedClaims`, and an immediate admin pay has no
// claim at all, so neither path can double-count.
function settlePayoutAccounting() {
  if (!payoutStore || !Array.isArray(payoutStore.claims)) return 0;
  let credited = 0;
  for (const claim of payoutStore.claims) {
    if (!claim || claim.status !== 'paid') continue;
    const id = claim.id || `${claim.mcName || claim.mcUsername}:${claim.paidAt}:${claim.amount}`;
    if (payoutAccountedClaims.has(id)) continue;
    payoutAccountedClaims.add(id);
    const amount = Number(claim.amount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    payoutStore.balance = Math.max(0, (Number(payoutStore.balance) || 0) - amount);
    payoutStore.totalPaid = (Number(payoutStore.totalPaid) || 0) + amount;
    credited += 1;
  }
  return credited;
}

// Flush queued claims through the same sendPay used by the direct admin action
// and the Discord bridge, then settle accounting once per flush.
function flushPayoutClaims() {
  if (!payoutStore || !Array.isArray(payoutStore.claims)) {
    return { sent: 0, failed: 0, error: 'invalid-store' };
  }
  let summary;
  try {
    summary = flushQueuedClaims(payoutStore, sendPay);
  } catch (err) {
    log('payout flush failed:', err && err.message ? err.message : err);
    return { sent: 0, failed: 0, error: 'flush-failed' };
  }

  const finish = (value) => {
    const credited = settlePayoutAccounting();
    if (credited || (value && (value.sent || value.failed))) {
      savePayoutState();
      broadcastPayoutState();
    }
    return value;
  };

  if (summary && typeof summary.then === 'function') {
    return summary.then(finish, (err) => {
      log('payout flush failed:', err && err.message ? err.message : err);
      return finish({ sent: 0, failed: 0, error: 'flush-failed' });
    });
  }
  return finish(summary);
}

function payoutPublicNow() {
  return payoutPublic(payoutStore, automationApiContext());
}

// General dashboard SSE plus the dedicated `/api/payout/events` stream. Both
// receive the same masked frame; raw tokens never enter a payload.
function broadcastPayoutState(payload) {
  let data = payload;
  if (!data || typeof data !== 'object') {
    if (!payoutStore) return;
    data = { payout: payoutPublicNow() };
  }
  broadcast('payout', data);
  if (!payoutSseClients.size) return;
  let frame;
  try { frame = `event: payout\ndata: ${JSON.stringify(data)}\n\n`; } catch (_) { return; }
  for (const res of payoutSseClients) {
    try { res.write(frame); } catch (_) { payoutSseClients.delete(res); }
  }
}

function automationApiContext() {
  return {
    manager,
    payoutStore,
    payoutBridge,
    sendPay,
    save: saveConfigs,
    aliases: aliasManager,
    profiles: profileManager,
    savePayout: () => savePayoutState(),
    restartDiscord: restartDiscordFor,
    flushPayout: flushPayoutClaims,
    // Route payout frames through the dedicated stream as well as the main one.
    broadcast: (type, payload) => {
      if (type === 'payout') broadcastPayoutState(payload);
      else broadcast(type, payload);
    },
  };
}

function loadDiscordModule() {
  try {
    return require('discord.js');
  } catch (err) {
    log('Discord bridge unavailable:', err && err.message ? err.message : err);
    return null;
  }
}

function stopPayoutDiscord() {
  // Invalidate any in-flight restart before tearing down the current client.
  payoutDiscordGen += 1;
  try { payoutBridge.stop(); } catch (_) { /* listener removal is best effort */ }
  if (payoutDiscordClient) {
    try { payoutDiscordClient.destroy(); } catch (_) { /* already gone */ }
    payoutDiscordClient = null;
  }
}

// The payout bridge uses only the global `store.discord` token. perBotDiscord
// is exclusively for the per-bot chat bridges and is never a fallback here.
async function restartPayoutDiscord() {
  stopPayoutDiscord();
  const gen = payoutDiscordGen;
  const isCurrent = () => gen === payoutDiscordGen;
  if (!payoutStore || !payoutStore.discord) return false;
  const cfg = payoutStore.discord;
  const token = typeof cfg.token === 'string' ? cfg.token.trim() : '';
  if (cfg.enabled !== true || !token) return false;

  const discord = loadDiscordModule();
  if (!discord) return false;
  let client;
  try {
    client = new discord.Client({ intents: [discord.GatewayIntentBits.Guilds] });
  } catch (err) {
    log('Payout Discord client failed:', err && err.message ? err.message : err);
    return false;
  }

  payoutDiscordClient = client;
  client.on('error', (err) => log(`Payout Discord error: ${err && err.message ? err.message : err}`));
  try {
    payoutBridge.start(client, payoutStore, sendPay);
  } catch (err) {
    log('Payout bridge start failed:', err && err.message ? err.message : err);
    if (isCurrent()) stopPayoutDiscord();
    else { try { client.destroy(); } catch (_) { /* stale local client only */ } }
    return false;
  }
  try {
    await client.login(token);
  } catch (err) {
    log('Payout Discord login failed:', err && err.message ? err.message : err);
    if (isCurrent()) stopPayoutDiscord();
    else { try { client.destroy(); } catch (_) { /* stale local client only */ } }
    return false;
  }
  if (!isCurrent()) {
    // A newer restart owns the module-level bridge/client now. Clean up only
    // this stale local client.
    try { client.destroy(); } catch (_) { /* already gone */ }
    return false;
  }
  return true;
}

function stopBotDiscord(botId) {
  // Invalidate any in-flight restart for this bot before teardown.
  botDiscordGens.set(botId, (botDiscordGens.get(botId) || 0) + 1);
  const bridge = botDiscordBridges.get(botId);
  if (bridge) {
    try { bridge.stop(); } catch (_) { /* listener removal is best effort */ }
  }
  const client = botDiscordClients.get(botId);
  if (client) {
    try { client.destroy(); } catch (_) { /* already gone */ }
  }
  botDiscordBridges.delete(botId);
  botDiscordClients.delete(botId);
}

// One lazily-created discord.js client per bot, gated on this bot's own token
// and `enabled === true`. No token is ever invented or reused from elsewhere.
async function restartBotDiscord(botId) {
  stopBotDiscord(botId);
  const gen = botDiscordGens.get(botId) || 0;
  const isCurrent = () => gen === (botDiscordGens.get(botId) || 0);
  if (!payoutStore || !payoutStore.perBotDiscord) return false;
  const cfg = payoutStore.perBotDiscord[botId];
  if (!cfg || cfg.enabled !== true) return false;
  const token = typeof cfg.token === 'string' ? cfg.token.trim() : '';
  if (!token) return false;
  const bot = manager && manager.bots ? manager.bots.get(botId) : null;
  if (!bot) return false;

  const discord = loadDiscordModule();
  if (!discord) return false;
  let client;
  try {
    client = new discord.Client({
      intents: [
        discord.GatewayIntentBits.Guilds,
        discord.GatewayIntentBits.GuildMessages,
        discord.GatewayIntentBits.MessageContent,
      ],
    });
  } catch (err) {
    log(`Bot Discord client failed (${botId}):`, err && err.message ? err.message : err);
    return false;
  }

  const bridge = new BotDiscordBridge({
    logger: {
      error: (message) => log(message),
      warn: (message) => log(message),
    },
  });
  botDiscordClients.set(botId, client);
  botDiscordBridges.set(botId, bridge);
  client.on('error', (err) => log(`Bot Discord error (${botId}): ${err && err.message ? err.message : err}`));

  const startBridge = () => {
    if (!isCurrent()) {
      // A newer restart owns the shared maps. Tear down only this local pair.
      try { bridge.stop(); } catch (_) { /* stale local bridge only */ }
      try { client.destroy(); } catch (_) { /* stale local client only */ }
      return;
    }
    bridge.start(client, bot, Object.assign({}, cfg, {
      profiles: profileManager,
      aliases: aliasManager,
      save: saveConfigs,
      isCurrent,
    })).catch((err) => {
      log(`Bot Discord bridge start failed (${botId}): ${err && err.message ? err.message : err}`);
      if (!isCurrent()) {
        try { bridge.stop(); } catch (_) { /* stale local bridge only */ }
        try { client.destroy(); } catch (_) { /* stale local client only */ }
      }
    });
  };
  if (typeof client.isReady === 'function' && client.isReady()) startBridge();
  else client.once('ready', startBridge);

  try {
    await client.login(token);
  } catch (err) {
    log(`Bot Discord login failed (${botId}):`, err && err.message ? err.message : err);
    if (isCurrent()) stopBotDiscord(botId);
    else {
      try { bridge.stop(); } catch (_) { /* stale local bridge only */ }
      try { client.destroy(); } catch (_) { /* stale local client only */ }
    }
    return false;
  }
  if (!isCurrent()) {
    try { bridge.stop(); } catch (_) { /* stale local bridge only */ }
    try { client.destroy(); } catch (_) { /* stale local client only */ }
    return false;
  }
  return true;
}

function restartDiscordFor(kind) {
  if (kind === null || kind === undefined) {
    return restartPayoutDiscord().catch((err) => {
      log('Payout Discord restart failed:', err && err.message ? err.message : err);
      return false;
    });
  }
  return restartBotDiscord(String(kind)).catch((err) => {
    log('Bot Discord restart failed:', err && err.message ? err.message : err);
    return false;
  });
}

function broadcastDisruption(bot, type, message) {
  if (!bot) return;
  try {
    broadcast('disruption', {
      id: bot.id,
      botId: bot.id,
      name: bot.name,
      type,
      message: String(message == null ? '' : message).slice(0, 300),
      at: now(),
    });
  } catch (_) { /* SSE is best effort */ }
}

// ─────────────────────────────────────────────────────────────────────────────
// Inventory helpers
// ─────────────────────────────────────────────────────────────────────────────
function itemJson(it) {
  if (!it) return null;
  let displayName = it.displayName;
  if (displayName && typeof displayName.toString === 'function' && typeof displayName !== 'string') {
    try { displayName = displayName.toString(); } catch (_) { displayName = it.name; }
  }
  const enchants = Array.isArray(it.enchants)
    ? it.enchants.map((e) => ({ name: e.name, lvl: e.lvl })).filter((e) => e && e.name)
    : [];
  return {
    name: it.name,
    displayName: String(displayName || it.name || 'Item'),
    count: it.count || 1,
    slot: typeof it.slot === 'number' ? it.slot : null,
    maxDurability: it.maxDurability || 0,
    durabilityUsed: it.durabilityUsed || 0,
    enchants,
  };
}

function inventorySnapshot(bot) {
  if (!bot || !bot.inventory) return null;
  const slots = bot.inventory.slots || [];
  const at = (i) => itemJson(slots[i]);
  const main = Array.from({ length: 27 }, (_, i) => at(9 + i));
  const hotbar = Array.from({ length: 9 }, (_, i) => at(36 + i));
  const armor = [at(5), at(6), at(7), at(8)];
  const offhand = at(45);
  const craft = [at(1), at(2), at(3), at(4)];
  const craftResult = at(0);
  const storage = [...main, ...hotbar].filter(Boolean);
  return {
    main,
    hotbar,
    armor,
    offhand,
    craft,
    craftResult,
    selected: Number.isInteger(bot.quickBarSlot) ? bot.quickBarSlot : 0,
    held: itemJson(bot.heldItem),
    used: storage.length,
    total: 36,
    empty: Math.max(0, 36 - storage.length),
  };
}

function inventoryPreview(bot) {
  const out = [];
  let used = 0;
  try {
    if (!bot || !bot.inventory) return { items: out, used };
    const slots = bot.inventory.slots || [];
    for (let i = 36; i < 45 && out.length < 8; i++) if (slots[i]) out.push(itemJson(slots[i]));
    for (let i = 9; i < 36 && out.length < 8; i++) if (slots[i]) out.push(itemJson(slots[i]));
    for (let i = 9; i <= 44; i++) if (slots[i]) used++;
  } catch (_) {}
  return { items: out, used };
}

function armorPreview(bot) {
  try {
    const slots = bot && bot.inventory ? bot.inventory.slots : [];
    return [5, 6, 7, 8].map((i) => itemJson(slots[i]));
  } catch (_) { return [null, null, null, null]; }
}

function scoreboardSnapshot(bot) {
  try {
    const positions = bot && bot.scoreboard;
    if (!positions) return null;
    // Prefer the sidebar, but some servers only publish to list/belowName.
    const sb = positions.sidebar || positions.list || positions.belowName;
    if (!sb) return null;
    const title = chatText(sb.title) || 'Scoreboard';
    const items = (sb.items || []).slice(0, 24).map((it) => {
      let label = it.name;
      try { if (it.displayName && typeof it.displayName.toString === 'function') label = it.displayName.toString(); } catch (_) {}
      const clean = chatText(label);
      if (!clean) return null;
      // Sidebar labels usually carry the real value (Money 1K, Shards 537).
      const m = clean.match(/^(.*?)([\d,.]+)\s*([KMB])?\s*$/i);
      let amount = null;
      let amountText = '';
      let nameLabel = clean.replace(/^[^A-Za-z0-9$]+/, '').trim() || clean;
      if (m && m[2]) {
        let n = parseFloat(m[2].replace(/,/g, ''));
        if (Number.isFinite(n)) {
          const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[3] || '').toUpperCase()] || 1;
          amount = Math.round(n * mult);
          amountText = `${m[2]}${m[3] || ''}`.trim();
          nameLabel = (m[1] || '').replace(/^[^A-Za-z0-9$]+/, '').trim() || clean;
        }
      }
      return {
        name: it.name,
        value: Number(it.value) || 0,
        label: clean,
        nameLabel,
        player: (() => {
          try { if (it.displayName && typeof it.displayName.toString === 'function') {
            const pn = chatText(it.displayName.toString());
            if (pn) return pn;
          } } catch (_) {}
          return chatText(it.name);
        })(),
        amount,
        amountText,
      };
    }).filter(Boolean);
    return { title, items };
  } catch (_) { return null; }
}

function playerList(bot) {
  try {
    const self = bot && bot.username;
    const list = Object.values((bot && bot.players) || {}).map((p) => {
      let name = p.username || '';
      if (!name && p.displayName && typeof p.displayName.toString === 'function') {
        try { name = p.displayName.toString(); } catch (_) { name = ''; }
      }
      return {
        name,
        uuid: p.uuid || null,
        ping: typeof p.ping === 'number' ? p.ping : null,
        gamemode: p.gamemode != null ? String(p.gamemode) : null,
      };
    }).filter((p) => p.name && p.name !== self);
    list.sort((a, b) => (a.ping == null ? 9999 : a.ping) - (b.ping == null ? 9999 : b.ping) || a.name.localeCompare(b.name));
    return list.slice(0, 120);
  } catch (_) { return []; }
}

function offhandPreview(bot) {
  try {
    const slots = bot && bot.inventory ? bot.inventory.slots : [];
    return itemJson(slots[45]);
  } catch (_) { return null; }
}

// ─────────────────────────────────────────────────────────────────────────────
// Groups
// ─────────────────────────────────────────────────────────────────────────────
function normalizeGroup(input, existing) {
  const src = Object.assign({}, existing || {}, input || {});
  const name = clean(src.name, 40).trim();
  if (!name) throw new Error('Group name is required.');
  const color = /^#[0-9a-f]{6}$/i.test(String(src.color || '')) ? String(src.color).toLowerCase() : '#46e08a';
  const botIds = Array.isArray(src.botIds)
    ? Array.from(new Set(src.botIds.filter((id) => typeof id === 'string')))
    : [];
  return { name, color, botIds };
}

function publicGroup(g) {
  const bots = g.botIds.map((id) => manager.bots.get(id)).filter(Boolean);
  return {
    id: g.id,
    name: g.name,
    color: g.color,
    botIds: g.botIds.filter((id) => manager.bots.has(id)),
    createdAt: g.createdAt,
    total: bots.length,
    online: bots.filter((b) => b.status === 'online').length,
    connecting: bots.filter((b) => b.status === 'connecting' || b.status === 'reconnecting').length,
    players: bots.reduce((n, b) => n + (b.status === 'online' ? b.players : 0), 0),
  };
}

// Keep bot.groupIds and group.botIds in sync in both directions.
function syncBotGroups(bot) {
  manager.groups.forEach((g) => {
    const should = bot.groupIds.includes(g.id);
    const has = g.botIds.includes(bot.id);
    if (should && !has) g.botIds.push(bot.id);
    if (!should && has) g.botIds = g.botIds.filter((id) => id !== bot.id);
  });
}

function syncGroupBots(group) {
  manager.bots.forEach((b) => {
    const should = group.botIds.includes(b.id);
    const has = b.groupIds.includes(group.id);
    if (should && !has) b.groupIds.push(group.id);
    if (!should && has) b.groupIds = b.groupIds.filter((id) => id !== group.id);
  });
}

function broadcastGroups() {
  Array.from(manager.groups.values()).forEach((g) => broadcast('group', { group: publicGroup(g) }));
  broadcast('stats', stats());
}

// ── sequential /tpa RO0MII queue ──
// A RO0MII player chat starts it. Only bots that are currently in the
// auto-learned AFK arena take part, in dashboard order.
function tpaQueueBots() {
  if (!manager) return [];
  return Array.from(manager.bots.values()).filter((b) => !b._tpaQueueBlocked && isTpaQueueBot({
    wanted: b.wanted,
    status: b.status,
    loggedIn: b.loggedIn,
    autoAfk: b.autoAfk,
    inArena: b._inAfkArena,
    awaitingRestore: b._awaitingTpaRestore,
  }));
}

function startTpaQueue(triggerBot) {
  if (!manager || !manager.tpaQueue) return;
  const q = manager.tpaQueue;
  if (q.active) {
    if (triggerBot) triggerBot.addLog('info', 'TPA queue already running — trigger ignored.');
    return;
  }
  const bots = tpaQueueBots();
  if (!bots.length) {
    const msg = 'TPA queue: no AFK arena bots online.';
    if (triggerBot) triggerBot.addLog('warn', msg);
    log(msg);
    return;
  }
  q.active = true;
  q.target = TPA_PLAYER;
  q.ids = bots.map((b) => b.id);
  q.index = 0;
  q.startedAt = now();
  log(`TPA queue started by ${triggerBot ? triggerBot.name : 'panel'}: ${q.ids.length} bot(s) → /tpa ${q.target}`);
  if (triggerBot) triggerBot.addLog('ok', `TPA queue started — ${q.ids.length} arena bot(s) will /tpa ${q.target} one by one.`);
  runTpaQueueStep();
}

function runTpaQueueStep() {
  const q = manager && manager.tpaQueue;
  if (!q || !q.active) return;
  if (q.index >= q.ids.length) {
    q.active = false;
    log(`TPA queue finished (${q.ids.length} bot(s)).`);
    return;
  }
  const bot = manager.bots.get(q.ids[q.index]);
  q.index += 1;
  if (!bot || bot._tpaQueueBlocked || !isTpaQueueBot({
    wanted: bot.wanted,
    status: bot.status,
    loggedIn: bot.loggedIn,
    autoAfk: bot.autoAfk,
    inArena: bot._inAfkArena,
    awaitingRestore: bot._awaitingTpaRestore,
  })) {
    if (bot) bot.addLog('warn', 'TPA queue: skipped — not an arena bot right now.');
    clearTimeout(q.timer);
    q.timer = setTimeout(runTpaQueueStep, 400);
    return;
  }
  const restoring = !!bot._awaitingTpaRestore;
  bot.addLog('ok', `TPA queue [${q.index}/${q.ids.length}]: sending /tpa ${q.target}${restoring ? ' to restore the saved spot' : ''}.`);
  try {
    bot.sendChat(`/tpa ${q.target}`);
    // A restore must land on the saved spot; otherwise the landing would
    // silently teach the bot RO0MII's current position instead.
    if (restoring) bot._tpaPlaceIsRestore = true;
  } catch (e) {
    bot.addLog('err', `TPA queue: /tpa failed: ${e.message || e}`);
  }
  clearTimeout(q.timer);
  q.timer = setTimeout(() => {
    if (!q.active) return;
    bot.addLog('warn', 'TPA queue: no acceptance seen — moving to the next bot.');
    runTpaQueueStep();
  }, 14000);
}

function onTpaQueueAccepted(bot) {
  const q = manager && manager.tpaQueue;
  if (!q || !q.active) return;
  const current = manager.bots.get(q.ids[q.index - 1]);
  if (!current || current !== bot) return;
  clearTimeout(q.timer);
  bot.addLog('ok', 'TPA queue: accepted — waiting 7s before the next bot.');
  q.timer = setTimeout(runTpaQueueStep, 7000);
}

function stopTpaQueue(reason) {
  const q = manager && manager.tpaQueue;
  if (!q) return;
  clearTimeout(q.timer);
  q.timer = null;
  if (q.active) log(`TPA queue stopped (${reason || 'manual'}).`);
  q.active = false;
  q.ids = [];
  q.index = 0;
}


const sessions = new Map();
const loginAttempts = new Map();
const sseClients = new Set();

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function isAuthed(req) {
  const token = parseCookies(req).mcbot_session;
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp) return false;
  if (exp < now()) { sessions.delete(token); return false; }
  return true;
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function safeJoin(base, rel) {
  const decoded = decodeURIComponent(rel);
  const p = path.normalize(path.join(base, decoded));
  if (p !== base && !p.startsWith(base + path.sep)) return null;
  return p;
}

function serveFile(req, res, filePath, cache = 'no-cache') {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

function broadcast(type, payload) {
  if (!sseClients.size) return;
  const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch (_) { sseClients.delete(res); }
  }
}

function stats() {
  const bots = Array.from(manager.bots.values());
  const online = bots.filter((b) => b.status === 'online').length;
  const connecting = bots.filter((b) => b.status === 'connecting' || b.status === 'reconnecting').length;
  // Players are counted once per server: the tab list is the same for every
  // bot connected to that server, so summing per bot double-counts them.
  const byServer = new Map();
  bots.forEach((b) => {
    const key = `${b.host}:${b.port}`;
    const rec = byServer.get(key) || { key, host: b.host, port: b.port, bots: 0, online: 0, players: 0 };
    rec.bots += 1;
    if (b.status === 'online') {
      rec.online += 1;
      rec.players = Math.max(rec.players, b.players || 0);
    }
    byServer.set(key, rec);
  });
  const serverList = Array.from(byServer.values());
  const players = serverList.reduce((n, s) => n + s.players, 0);
  const uptimes = bots.filter((b) => b.joinedAt).map((b) => now() - b.joinedAt);
  const avgUptime = uptimes.length ? Math.round(uptimes.reduce((a, b) => a + b, 0) / uptimes.length) : 0;
  return {
    total: bots.length,
    online,
    connecting,
    offline: bots.length - online - connecting,
    servers: serverList.length,
    serverList,
    groups: manager.groups ? manager.groups.size : 0,
    players,
    avgUptime,
    masterOn: online + connecting > 0,
    proxies: proxyPool.summary(),
  };
}

/** One confirmed player ban means nobody stays connected. `desiredOn` is
 *  persisted as false so the fleet also stays down after a service restart —
 *  only an explicit panel start brings bots back. */
function shutdownFleetForBan(source, reason) {
  let stopped = 0;
  manager.bots.forEach((b) => {
    b.desiredOn = false;
    if (b.status !== 'stopped') {
      b.stop(`Fleet offline — ban detected on ${source}`);
      stopped++;
    }
    b.addLog('warn', `Fleet kill-switch: ${source} was banned — staying offline until manually restarted.`);
  });
  saveConfigs();
  broadcast('stats', stats());
  return stopped;
}

function snapshot() {
  const activity = [];
  Array.from(manager.bots.values()).forEach((b) => {
    b.logs.slice(-14).forEach((entry) => activity.push({ id: b.id, name: b.name, entry }));
  });
  activity.sort((a, b) => a.entry.t - b.entry.t);
  return {
    bots: Array.from(manager.bots.values()).map((b) => b.public()),
    groups: Array.from(manager.groups.values()).map((g) => publicGroup(g)),
    stats: stats(),
    activity: activity.slice(-80),
    banKillSwitch: banKillSwitch.status(),
    startedAt: manager.startedAt,
    now: now(),
  };
}

function findBot(id) {
  return manager.bots.get(id) || null;
}

function findGroup(id) {
  return manager.groups.get(id) || null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────
async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;

  // ── item icons (public, cached) ──
  if (parts[1] === 'icon' && parts[2] && parts[3] && method === 'GET') {
    const name = parts[3].replace(/\.png$/i, '');
    const buf = await getIcon(parts[2], name);
    if (!buf) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=86400' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': buf.length,
      'Cache-Control': 'public, max-age=604800, immutable',
    });
    return res.end(buf);
  }

  // ── player skins (public, cached) ──
  if (parts[1] === 'skin' && parts[2] && method === 'GET') {
    const name = parts[2].replace(/\.png$/i, '');
    const buf = await getSkin(name, url.searchParams.get('kind') || 'head', url.searchParams.get('size'));
    if (!buf) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=3600' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': buf.length,
      'Cache-Control': 'public, max-age=604800, immutable',
    });
    return res.end(buf);
  }

  // ── auth (public) ──
  if (parts[1] === 'auth' && method === 'GET') {
    return json(res, 200, { authenticated: isAuthed(req), passwordRequired: true });
  }

  if (parts[1] === 'login' && method === 'POST') {
    const ip = clientIp(req);
    const rec = loginAttempts.get(ip) || { count: 0, reset: now() + 5 * 60 * 1000 };
    if (rec.reset < now()) { rec.count = 0; rec.reset = now() + 5 * 60 * 1000; }
    if (rec.count >= 12) return json(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
    rec.count += 1;
    loginAttempts.set(ip, rec);

    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    if (String(body.password || '') !== DASHBOARD_PASSWORD) {
      await new Promise((r) => setTimeout(r, 450));
      return json(res, 401, { error: 'Wrong password.' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, now() + SESSION_TTL);
    res.setHeader('Set-Cookie', `mcbot_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL / 1000)}`);
    return json(res, 200, { ok: true });
  }

  if (parts[1] === 'logout' && method === 'POST') {
    const token = parseCookies(req).mcbot_session;
    if (token) sessions.delete(token);
    res.setHeader('Set-Cookie', 'mcbot_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return json(res, 200, { ok: true });
  }

  if (parts[1] === 'health' && method === 'GET') {
    return json(res, 200, { ok: true, uptime: Math.round(process.uptime()), bots: manager.bots.size });
  }

  // ── everything below requires a session ──
  if (!isAuthed(req)) return json(res, 401, { error: 'Not authenticated' });

  if (parts[1] === 'state' && method === 'GET') return json(res, 200, snapshot());

  // Ban kill-switch status. Clearing the flag does not restart anything —
  // bots stay off until a person starts them from the panel.
  if (parts[1] === 'ban-killswitch' && method === 'GET') {
    return json(res, 200, banKillSwitch.status());
  }
  if (parts[1] === 'ban-killswitch' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    if (body.clear) banKillSwitch.clear();
    return json(res, 200, banKillSwitch.status());
  }

  if (parts[1] === 'tpa-queue' && method === 'GET') {
    const q = manager.tpaQueue;
    return json(res, 200, {
      active: q.active,
      target: q.target,
      total: q.ids.length,
      current: q.index,
      names: q.ids.map((id) => { const b = manager.bots.get(id); return b ? b.name : id; }),
    });
  }

  if (parts[1] === 'tpa-queue' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    if (body.action === 'start') startTpaQueue(null);
    else if (body.action === 'stop') stopTpaQueue('panel');
    const q = manager.tpaQueue;
    return json(res, 200, { active: q.active, total: q.ids.length, current: q.index });
  }

  if (parts[1] === 'proxies' && method === 'GET') return json(res, 200, proxyPool.status());

  if (parts[1] === 'proxies' && parts[2] === 'good' && method === 'GET') {
    return json(res, 200, { good: proxyPool.status().good });
  }

  if (parts[1] === 'proxies' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    if (body.enabled != null) proxyPool.setEnabled(!!body.enabled);
    if (body.webshare != null) proxyPool.setWebshare(!!body.webshare);
    if (body.maxPerIp != null) proxyPool.setMaxPerIp(body.maxPerIp);
    // Pin one bot to a known-good route without taking the fleet down. The
    // bot picks up the pin on its next reconnect/restart.
    if (body.pin && body.pin.botId && body.pin.key) {
      proxyPool.release(body.pin.botId);
      proxyPool.hold(body.pin.botId, { key: String(body.pin.key) });
    }
    if (body.reshuffle) {
      proxyPool.reshuffle();
      // Bots that are already connected keep their current route pinned;
      // only disconnected/stale pins are cleared by the reshuffle.
      manager.bots.forEach((b) => { if (b.connectedAt && b.proxy) proxyPool.hold(b.id, b.proxy); });
    }
    if (body.refresh) proxyPool.refresh(true).catch(() => {});
    if (body.healthCheck) proxyPool.healthCheck(true).catch(() => {});
    if (body.resetHealth) proxyPool.resetHealth();
    if (body.apply) {
      // Rolling re-home: one bot at a time, seven seconds apart, so the fleet
      // never dips all at once.
      const targets = Array.from(manager.bots.values()).filter((b) => b.wanted);
      targets.forEach((b, i) => setTimeout(() => {
        proxyPool.release(b.id);
        if (!b.wanted) return;
        b.addLog('info', 'Re-homing through the proxy pool…');
        b.restart();
      }, i * 7000));
      return json(res, 200, { ok: true, rolling: targets.length, status: proxyPool.status() });
    }
    return json(res, 200, proxyPool.status());
  }

  if (parts[1] === 'logs' && method === 'GET') {
    const limit = Math.min(1200, Math.max(50, parseInt(url.searchParams.get('limit') || '600', 10)));
    const entries = [];
    Array.from(manager.bots.values()).forEach((b) => {
      b.logs.slice(-220).forEach((entry) => entries.push({ id: b.id, name: b.name, entry }));
    });
    entries.sort((a, b) => a.entry.t - b.entry.t);
    return json(res, 200, { entries: entries.slice(-limit), bots: Array.from(manager.bots.values()).map((b) => b.public()) });
  }

  if (parts[1] === 'events' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write('retry: 2000\n\n');
    res.write(`event: hello\ndata: ${JSON.stringify({ now: now() })}\n\n`);
    sseClients.add(res);
    // Heartbeat keeps proxies and sleeping tabs from silently dropping the stream.
    const ping = setInterval(() => {
      try { res.write(`event: ping\ndata: ${now()}\n\n`); } catch (_) {}
    }, 10000);
    res.on('error', () => { clearInterval(ping); sseClients.delete(res); });
    req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
    return;
  }

  // ── automation / scripts / aliases / payout / Discord (authenticated) ──
  // `isAuthed()` above already covers every route in this family.
  if (isProtectedAutomationRoute(url.pathname)) {
    if (parts[1] === 'payout' && parts[2] === 'events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      res.write('retry: 2000\n\n');
      payoutSseClients.add(res);
      // Comment heartbeat only; this stream emits no event type except `payout`.
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) {}
      }, 10000);
      const cleanup = () => { clearInterval(ping); payoutSseClients.delete(res); };
      res.on('error', cleanup);
      req.on('close', cleanup);
      return;
    }

    let body = {};
    if (method === 'POST' || method === 'PUT') {
      try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (parts[1] === 'bots' && parts[2] && parts[3]) {
      const bot = findBot(parts[2]);
      if (!bot) return json(res, 404, { error: 'Bot not found.' });
    }
    const result = automationApiResponse(url.pathname, method, body, automationApiContext());
    return json(res, result.code, result.payload);
  }

  if (parts[1] === 'bots' && parts.length === 2 && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    let cfg;
    try { cfg = normalizeConfig(body, null); } catch (e) { return json(res, 400, { error: e.message }); }
    const id = 'b_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);
    const bot = new ManagedBot(Object.assign({ id, createdAt: now(), desiredOn: true }, cfg), { broadcast, save: saveConfigs });
    manager.bots.set(id, bot);
    syncBotGroups(bot);
    saveConfigs();
    bot.start();
    broadcast('bot', { bot: bot.public() });
    broadcastGroups();
    return json(res, 201, { bot: bot.public() });
  }

  if (parts[1] === 'bots' && parts[2] === 'bulk' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    const action = String(body.action || '');
    const ids = Array.isArray(body.ids) ? body.ids : [];
    const targets = ids.length ? ids.map(findBot).filter(Boolean) : Array.from(manager.bots.values());
    if (!['start', 'stop', 'restart'].includes(action)) return json(res, 400, { error: 'Unknown bulk action.' });
    targets.forEach((b) => {
      if (action === 'start') { b.desiredOn = true; b.start(); }
      else if (action === 'stop') { b.desiredOn = false; b.stop('Stopped by user'); }
      else { b.desiredOn = true; b.restart(); }
    });
    saveConfigs();
    broadcast('stats', stats());
    return json(res, 200, { ok: true, affected: targets.length });
  }

  if (parts[1] === 'master' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    const on = !!body.on;
    Array.from(manager.bots.values()).forEach((b) => {
      if (on) { b.desiredOn = true; b.start(); }
      else { b.desiredOn = false; b.stop('Master power off'); }
    });
    saveConfigs();
    broadcast('stats', stats());
    return json(res, 200, { ok: true, masterOn: on });
  }

  // ── groups ──
  if (parts[1] === 'groups' && parts.length === 2 && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    let cfg;
    try { cfg = normalizeGroup(body, null); } catch (e) { return json(res, 400, { error: e.message }); }
    const group = {
      id: 'g_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10),
      name: cfg.name,
      color: cfg.color,
      botIds: cfg.botIds.filter((id) => manager.bots.has(id)),
      createdAt: now(),
    };
    manager.groups.set(group.id, group);
    syncGroupBots(group);
    saveConfigs();
    broadcast('group', { group: publicGroup(group) });
    Array.from(manager.bots.values()).forEach((b) => broadcast('bot', { bot: b.public() }));
    broadcast('stats', stats());
    return json(res, 201, { group: publicGroup(group) });
  }

  if (parts[1] === 'groups' && parts[2] && parts.length === 3 && method === 'PUT') {
    const group = findGroup(parts[2]);
    if (!group) return json(res, 404, { error: 'Group not found.' });
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    let cfg;
    try { cfg = normalizeGroup(body, { name: group.name, color: group.color, botIds: group.botIds }); }
    catch (e) { return json(res, 400, { error: e.message }); }
    group.name = cfg.name;
    group.color = cfg.color;
    group.botIds = cfg.botIds.filter((id) => manager.bots.has(id));
    syncGroupBots(group);
    saveConfigs();
    broadcast('group', { group: publicGroup(group) });
    Array.from(manager.bots.values()).forEach((b) => broadcast('bot', { bot: b.public() }));
    broadcast('stats', stats());
    return json(res, 200, { group: publicGroup(group) });
  }

  if (parts[1] === 'groups' && parts[2] && parts.length === 3 && method === 'DELETE') {
    const group = findGroup(parts[2]);
    if (!group) return json(res, 404, { error: 'Group not found.' });
    manager.groups.delete(group.id);
    Array.from(manager.bots.values()).forEach((b) => {
      if (b.groupIds.includes(group.id)) {
        b.groupIds = b.groupIds.filter((id) => id !== group.id);
        broadcast('bot', { bot: b.public() });
      }
    });
    saveConfigs();
    broadcast('group-removed', { id: group.id });
    broadcast('stats', stats());
    return json(res, 200, { ok: true });
  }

  if (parts[1] === 'groups' && parts[2] && parts[3] && method === 'POST') {
    const group = findGroup(parts[2]);
    if (!group) return json(res, 404, { error: 'Group not found.' });
    const action = parts[3];
    if (!['start', 'stop', 'restart', 'command'].includes(action)) return json(res, 404, { error: 'Unknown action.' });
    const targets = group.botIds.map(findBot).filter(Boolean);

    if (action === 'command') {
      let body;
      try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
      const message = clean(body.message, 250).trim();
      if (!message) return json(res, 400, { error: 'Command is empty.' });
      let sent = 0;
      const skipped = [];
      targets.forEach((b) => {
        try { b.sendChat(message); sent += 1; }
        catch (_) { skipped.push(b.name); }
      });
      if (!sent) return json(res, 400, { error: 'No online bots in this group.' });
      broadcast('stats', stats());
      return json(res, 200, { ok: true, sent, skipped, message });
    }
    targets.forEach((b) => {
      if (action === 'start') { b.desiredOn = true; b.start(); }
      else if (action === 'stop') { b.desiredOn = false; b.stop('Group power off'); }
      else { b.desiredOn = true; b.restart(); }
    });
    saveConfigs();
    broadcast('stats', stats());
    return json(res, 200, { ok: true, affected: targets.length });
  }

  // Bulk import / clear — used by the Fleet setup dialog.
  if (parts[1] === 'bots' && parts[2] === 'clear' && method === 'POST') {
    let body = {};
    try { body = await readBody(req) || {}; } catch (_) {}
    let n = 0;
    manager.bots.forEach((b) => { b.desiredOn = false; b.stop('Removed by fleet setup'); n++; broadcast('removed', { id: b.id }); });
    manager.bots.clear();
    manager.groups.forEach((g) => { g.botIds = []; });
    saveConfigs();
    broadcastGroups();
    proxyPool.reshuffle();
    return json(res, 200, { ok: true, removed: n });
  }

  if (parts[1] === 'bots' && parts[2] === 'import' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
    const raw = typeof body.names === 'string'
      ? body.names.split(/[\r\n,;\s]+/)
      : (Array.isArray(body.names) ? body.names : []);
    const names = [];
    const seen = new Set();
    for (const entry of raw) {
      const nm = clean(entry, 16).trim();
      if (!/^[A-Za-z0-9_]{1,16}$/.test(nm)) continue;
      const key = nm.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(nm);
    }
    if (!names.length) return json(res, 400, { error: 'Add at least one valid name — letters, numbers or underscore, max 16 characters.' });
    if (names.length > 100) return json(res, 400, { error: 'Maximum 100 bots per import.' });

    if (body.replace) {
      manager.bots.forEach((b) => { b.desiredOn = false; b.stop('Replaced by fleet setup'); broadcast('removed', { id: b.id }); });
      manager.bots.clear();
      manager.groups.forEach((g) => { g.botIds = []; });
    }
    const base = {
      host: body.host, port: body.port, version: body.version, password: body.password,
      autoLogin: body.autoLogin, autoReconnect: body.autoReconnect,
      antiAfk: body.antiAfk, autoEat: body.autoEat,
      autoSwitch: body.autoSwitch, switchCommand: body.switchCommand, switchDelay: body.switchDelay,
    };
    const created = [];
    for (const name of names) {
      let cfg;
      try { cfg = normalizeConfig(Object.assign({}, base, { name }), null); } catch (e) { continue; }
      const id = 'b_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);
      const bot = new ManagedBot(Object.assign({ id, createdAt: now(), desiredOn: body.start !== false }, cfg), { broadcast, save: saveConfigs });
      manager.bots.set(id, bot);
      syncBotGroups(bot);
      created.push(bot);
      broadcast('bot', { bot: bot.public() });
    }
    saveConfigs();
    broadcastGroups();
    // Stagger the joins — one bot every few seconds, never a burst.
    created.forEach((bot, i) => {
      if (!bot.desiredOn) return;
      setTimeout(() => {
        if (manager.bots.get(bot.id) === bot) bot.start();
      }, 1500 + i * 5000);
    });
    proxyPool.reshuffle();
    return json(res, 201, { created: created.length, names: created.map((b) => b.name) });
  }

  // /api/bots/:id...
  if (parts[1] === 'bots' && parts[2]) {
    const bot = findBot(parts[2]);
    if (!bot) return json(res, 404, { error: 'Bot not found.' });

    if (parts.length === 3 && method === 'GET') return json(res, 200, { bot: bot.public() });

    if (parts.length === 3 && method === 'PUT') {
      let body;
      try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
      let cfg;
      try { cfg = normalizeConfig(body, bot.config()); } catch (e) { return json(res, 400, { error: e.message }); }
      bot.updateConfig(cfg);
      syncBotGroups(bot);
      saveConfigs();
      broadcast('bot', { bot: bot.public() });
      broadcastGroups();
      return json(res, 200, { bot: bot.public() });
    }

    if (parts.length === 3 && method === 'DELETE') {
      bot.desiredOn = false;
      bot.stop('Removed from dashboard');
      proxyPool.release(bot.id);
      stopBotDiscord(bot.id);
      manager.bots.delete(bot.id);
      manager.groups.forEach((g) => { g.botIds = g.botIds.filter((id) => id !== bot.id); });
      saveConfigs();
      broadcast('removed', { id: bot.id });
      broadcastGroups();
      return json(res, 200, { ok: true });
    }

    if (parts[3] === 'logs' && method === 'GET') {
      return json(res, 200, { logs: bot.logs, bot: bot.public() });
    }

    if (parts[3] === 'players' && method === 'GET') {
      return json(res, 200, {
        players: bot.bot ? playerList(bot.bot) : [],
        bot: bot.public(),
      });
    }

    if (parts[3] === 'inventory' && method === 'GET') {
      let inventory = bot.bot ? inventorySnapshot(bot.bot) : null;
      if (inventory) {
        if (inventory.used > 0) bot._invCache = { at: now(), snap: inventory };
        else if (bot._invCache && now() - bot._invCache.at < 120000) {
          inventory = { ...bot._invCache.snap, stale: true };
        }
      }
      return json(res, 200, { inventory, bot: bot.public() });
    }

    if (parts[3] && method === 'POST') {
      const action = parts[3];
      let body = {};
      try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
      try {
        if (action === 'start') { bot.desiredOn = true; bot.start(); }
        else if (action === 'stop') { bot.desiredOn = false; bot.stop('Stopped by user'); }
        else if (action === 'restart') { bot.desiredOn = true; bot.restart(); }
        else if (action === 'walk') { bot.walkNow(!!body.debug); }
        else if (action === 'switch') { bot.switchNow(); }
        else if (action === 'login') { bot.loginNow(); }
        else if (action === 'chat') {
          const text = String(body.message || '');
          // Global aliases expand only on this explicit panel path. An alias
          // may point at an automation command or at ordinary /game chat.
          let commandText = text;
          try { commandText = aliasManager.resolve(text); } catch (_) {}
          // Panel-only automation path: parse before sendChat and never let a
          // handled command fall through as game chat. In-game chat never
          // reaches this router (see _onMessage).
          const routed = routePanelCommand(commandText);
          if (routed.handled) {
            if (routed.action !== 'repeat') bot._lastPanelCommand = text;
            await executeAutomationCommand(bot, routed, {
              profiles: profileManager,
              aliases: aliasManager,
              save: saveConfigs,
            });
          } else {
            bot.sendChat(commandText);
          }
        }
        else if (action === 'auto-eat') {
          bot.autoEat = !bot.autoEat;
          bot._eatWarned = false;
          bot.addLog(bot.autoEat ? 'ok' : 'info', `Auto-eat ${bot.autoEat ? 'enabled' : 'disabled'}.`);
        }
        else return json(res, 404, { error: 'Unknown action.' });
      } catch (e) {
        return json(res, 400, { error: e.message || String(e) });
      }
      saveConfigs();
      broadcast('stats', stats());
      return json(res, 200, { ok: true, bot: bot.public() });
    }
  }

  return json(res, 404, { error: 'Not found' });
}

// ─────────────────────────────────────────────────────────────────────────────
// Server
// ─────────────────────────────────────────────────────────────────────────────
function createServer() {
  return http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch (_) { return json(res, 400, { error: 'Bad request' }); }

    // Security headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    // The bundled project site (/site) shows player skins from minotar.net.
    const isSite = url.pathname === '/site' || url.pathname.startsWith('/site/');
    res.setHeader(
      'Content-Security-Policy',
      isSite
        ? "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https://minotar.net; connect-src 'self'; script-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
        : "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; script-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
    );

    if (url.pathname.startsWith('/api/')) {
      handleApi(req, res, url).catch((e) => {
        log('API error:', e && e.stack ? e.stack : e);
        if (!res.headersSent) json(res, 500, { error: 'Internal server error' });
      });
      return;
    }

    // ── static: the project website at /site (also used by GitHub Pages) ──
    if (url.pathname === '/site' || url.pathname.startsWith('/site/')) {
      const rel = url.pathname.replace(/^\/site\/?/, '');
      if (!rel || rel.endsWith('/')) {
        return serveFile(req, res, path.join(SITE_DIR, 'index.html'));
      }
      const file = safeJoin(SITE_DIR, rel);
      if (!file) { res.writeHead(400); return res.end('Bad path'); }
      return serveFile(req, res, file);
    }

    // ── static: portfolio at /portfolio ──
    if (url.pathname === '/portfolio' || url.pathname.startsWith('/portfolio/')) {
      const rel = url.pathname.replace(/^\/portfolio\/?/, '');
      if (!rel || rel.endsWith('/')) {
        return serveFile(req, res, path.join(PORTFOLIO_DIR, 'index.html'));
      }
      const file = safeJoin(PORTFOLIO_DIR, rel);
      if (!file) { res.writeHead(400); return res.end('Bad path'); }
      return serveFile(req, res, file);
    }

    // ── static: dashboard ──
    let rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
    if (rel === 'login') rel = 'index.html';
    if (rel === 'favicon.ico') rel = 'favicon.svg';
    const file = safeJoin(PUBLIC_DIR, rel);
    if (!file) { res.writeHead(400); return res.end('Bad path'); }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('Method not allowed'); }
    serveFile(req, res, file);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Boot
// ─────────────────────────────────────────────────────────────────────────────
function boot() {
  ensureDir(DATA_DIR);
  // AliasManager already reads aliases.json in its constructor; reload once the
  // data directory exists so a fresh boot sees the file deterministically.
  try { aliasManager.reload(); } catch (err) { log('alias reload failed:', err && err.message ? err.message : err); }
  // One payout store object for the whole process (Task 8 flush identity).
  loadPayoutState();
  manager = {
    bots: new Map(),
    groups: new Map(),
    tpaQueue: { active: false, target: TPA_PLAYER, ids: [], index: 0, timer: null, startedAt: 0 },
    startedAt: now(),
  };

  const store = loadStore();
  store.groups.forEach((g) => manager.groups.set(g.id, g));
  store.bots.forEach((cfg) => {
    const bot = new ManagedBot(cfg, { broadcast, save: saveConfigs });
    manager.bots.set(bot.id, bot);
  });

  // Repair any stale membership left behind by deleted bots/groups.
  Array.from(manager.bots.values()).forEach((bot) => {
    bot.groupIds = bot.groupIds.filter((id) => manager.groups.has(id));
    syncBotGroups(bot);
  });
  Array.from(manager.groups.values()).forEach((group) => {
    group.botIds = group.botIds.filter((id) => manager.bots.has(id));
    syncGroupBots(group);
  });

  if (!fs.existsSync(BOTS_FILE)) saveConfigs();

  const firstBot = Array.from(manager.bots.values())[0];
  proxyPool.init({
    dataDir: DATA_DIR,
    target: {
      host: process.env.PROXY_TARGET_HOST || (firstBot && firstBot.host) || '',
      port: parseInt(process.env.PROXY_TARGET_PORT || String((firstBot && firstBot.port) || 25565), 10),
    },
    botIds: () => Array.from(manager.bots.keys()),
    log,
  });

  const server = createServer();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\x1b[31mPort ${PORT} is already in use.\x1b[0m`);
      process.exit(1);
    }
    console.error('Server error:', err.message);
  });

  server.listen(PORT, HOST, () => {
    log(`\x1b[32mMCBot Control\x1b[0m listening on \x1b[36mhttp://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}\x1b[0m`);
    log(`${manager.bots.size} bot(s) and ${manager.groups.size} group(s) loaded from ${BOTS_FILE}`);
    // init() loads the cached proxy list synchronously, so the first bot can
    // use a real route immediately. Waiting for background re-validation only
    // kept the whole fleet offline for 9–40s after every panel restart.
    const restore = Array.from(manager.bots.values()).filter((b) => b.desiredOn);
    if (restore.length) {
      log(`Restoring ${restore.length} bot(s)…`);
      // Give the previous process's game sessions time to close on the
      // server. Starting at 600ms caused "This player is already online"
      // kicks right after every panel restart.
      restore.forEach((b, i) => setTimeout(() => { if (b.desiredOn) b.start(); }, 10000 + i * 1800));
    }
  });

  // Optional Discord features start after the store and bot list exist. Both
  // are default-off and fail closed without a token/enabled config.
  restartPayoutDiscord().catch((err) => log('Payout Discord start failed:', err && err.message ? err.message : err));
  if (payoutStore && payoutStore.perBotDiscord) {
    for (const botId of Object.keys(payoutStore.perBotDiscord)) {
      restartBotDiscord(botId).catch((err) => log(`Bot Discord start failed (${botId}):`, err && err.message ? err.message : err));
    }
  }

  const shutdown = (signal) => {
    log(`${signal} — shutting down…`);
    stopTpaQueue('shutdown');
    try { server.close(); } catch (_) {}
    Array.from(manager.bots.values()).forEach((b) => { try { b.stop('Dashboard shutting down'); } catch (_) {} });
    // Discord clients are dashboard-owned; stop listeners, then destroy the
    // clients before the fixed 3s exit. The standalone bridge is a different
    // process and is deliberately untouched.
    stopPayoutDiscord();
    for (const botId of Array.from(botDiscordBridges.keys())) stopBotDiscord(botId);
    for (const res of payoutSseClients) { try { res.end(); } catch (_) {} }
    payoutSseClients.clear();
    setTimeout(() => process.exit(0), 3000);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  process.on('uncaughtException', (err) => {
    if (OFFLINE_CODES.includes(err && err.code)) return;
    log('uncaughtException:', err && err.stack ? err.stack : err);
  });
  process.on('unhandledRejection', (err) => {
    if (OFFLINE_CODES.includes(err && err.code)) return;
    log('unhandledRejection:', err && err.stack ? err.stack : err);
  });

  // Keep uptimeMs fresh in the UI (cheap, once every 5s).
  setInterval(() => {
    if (!sseClients.size) return;
    const bots = Array.from(manager.bots.values()).filter((b) => b.joinedAt).map((b) => b.public());
    if (bots.length) broadcast('tick', { bots });
  }, 5000);
}

boot();
