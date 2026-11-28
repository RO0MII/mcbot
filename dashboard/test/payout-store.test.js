'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  PAYOUT_DEFAULTS,
  parseAmount,
  formatAmount,
  loadPayoutStore,
  savePayoutStore,
  createClaim,
  directPay,
  flushQueuedClaims,
  revertClaim,
} = require('../payout-store');

// ── Step 1 assertions from the task brief ───────────────────────────────────

test('parseAmount and formatAmount handle k/m/b', () => {
  assert.equal(parseAmount('1.5k'), 1500);
  assert.equal(parseAmount('2m'), 2000000);
  assert.equal(formatAmount(1500), '1.5K');
});

test('createClaim rejects duplicates and directPay queues offline payer', () => {
  const store = { payoutBotId: 'b_1', balance: 100, payoutAmount: '50', claims: [] };
  assert.equal(createClaim(store, { discordId: 'd1', mcName: 'Alice', amount: 10, source: 'discord' }).ok, true);
  assert.equal(createClaim(store, { discordId: 'd1', mcName: 'Alice', amount: 10, source: 'discord' }).ok, false);
  assert.deepEqual(directPay(store, { mcName: 'Bob', amount: 10, payerOnline: false }), { ok: false, error: 'payer-offline' });
  assert.equal(store.claims.some((c) => c.status === 'queued'), true);
});

test('flushQueuedClaims sends once and restores a failed claim', () => {
  const store = { payoutBotId: 'b_1', balance: 100, claims: [{ id: 'c1', mcUsername: 'Bob', amount: 10, status: 'queued' }] };
  let calls = 0;
  flushQueuedClaims(store, () => { calls += 1; return false; });
  assert.equal(calls, 1);
  assert.equal(store.claims[0].status, 'queued');
  flushQueuedClaims(store, () => { calls += 1; return true; });
  assert.equal(calls, 2);
  assert.equal(store.claims[0].status, 'paid');
  flushQueuedClaims(store, () => { calls += 1; return true; });
  assert.equal(calls, 2, 'paid claims are never sent twice');
});

// ── Defaults ────────────────────────────────────────────────────────────────

test('PAYOUT_DEFAULTS matches the documented shape', () => {
  assert.deepEqual(PAYOUT_DEFAULTS, {
    payoutBotId: null,
    balance: 0,
    payoutAmount: '50M',
    totalPaid: 0,
    discord: { token: '', guildId: '', channelId: '', enabled: false },
    perBotDiscord: {},
    claims: [],
  });
  assert.ok(Object.isFrozen(PAYOUT_DEFAULTS));
  assert.ok(Object.isFrozen(PAYOUT_DEFAULTS.discord));
});

// ── Amount parsing / formatting hardening ──────────────────────────────────

test('parseAmount accepts plain, suffixed and numeric input', () => {
  assert.equal(parseAmount('50'), 50);
  assert.equal(parseAmount('50M'), 50000000);
  assert.equal(parseAmount('1.5b'), 1500000000);
  assert.equal(parseAmount(' 2 K '), 2000);
  assert.equal(parseAmount(1500), 1500);
  assert.equal(parseAmount('0'), 0);
  assert.equal(parseAmount('1.25m'), 1250000);
});

test('parseAmount rejects negatives, NaN and invalid input', () => {
  for (const bad of ['-1', '-1.5k', 'abc', '', '   ', 'NaN', 'Infinity', '1e5', '1.2.3', '1kk', 'k', '.5m', '1,2,3']) {
    assert.equal(parseAmount(bad), null, String(bad));
  }
  for (const bad of [null, undefined, NaN, Infinity, -Infinity, -5, {}, []]) {
    assert.equal(parseAmount(bad), null, String(bad));
  }
  assert.equal(parseAmount('99999999999999999999'), null, 'overflow is rejected');
  assert.equal(parseAmount('90000000b'), null, 'suffix overflow is rejected');
});

test('formatAmount is stable for integers and fractional K/M/B', () => {
  assert.equal(formatAmount(0), '0');
  assert.equal(formatAmount(999), '999');
  assert.equal(formatAmount(1000), '1K');
  assert.equal(formatAmount(1500), '1.5K');
  assert.equal(formatAmount(1234), '1.23K');
  assert.equal(formatAmount(1000000), '1M');
  assert.equal(formatAmount(2500000), '2.5M');
  assert.equal(formatAmount(1000000000), '1B');
  assert.equal(formatAmount(2500000000), '2.5B');
  assert.equal(formatAmount(999999999), '1B');
  assert.equal(formatAmount(-1500), '-1.5K');
  assert.equal(formatAmount(parseAmount('50M')), '50M');
});

// ── Claims ──────────────────────────────────────────────────────────────────

test('createClaim rejects invalid names and amounts', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  assert.equal(createClaim(store, { discordId: 'd1', mcName: '', amount: 10 }).ok, false);
  assert.equal(createClaim(store, { discordId: '', mcName: 'Alice', amount: 10 }).ok, false);
  assert.equal(createClaim(store, { discordId: 'd1', mcName: 'Alice', amount: 0 }).ok, false);
  assert.equal(createClaim(store, { discordId: 'd1', mcName: 'Alice', amount: -10 }).ok, false);
  assert.equal(createClaim(store, { discordId: 'd1', mcName: 'Alice', amount: NaN }).ok, false);
  assert.equal(createClaim(store, { discordId: 'd1', mcName: 'Alice', amount: 'abc' }).ok, false);
  assert.equal(createClaim(store, { discordId: 'd1', mcName: 'Alice', amount: Infinity }).ok, false);
  assert.equal(createClaim(store, { discordId: 'd1', mcName: 'x'.repeat(40), amount: 10 }).ok, false);
  assert.equal(store.claims.length, 0);
});

test('createClaim rejects duplicate discordId or mcName regardless of case/whitespace', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  assert.equal(createClaim(store, { discordId: 'D-1', mcName: 'Alice', amount: 10, source: 'discord' }).ok, true);
  assert.equal(createClaim(store, { discordId: ' d-1 ', mcName: 'Bob', amount: 10 }).ok, false);
  assert.equal(createClaim(store, { discordId: 'd-2', mcName: ' alice ', amount: 10 }).ok, false);
  assert.equal(store.claims.length, 1);
});

test('createClaim trims input and returns the recorded claim', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  const res = createClaim(store, { discordId: ' d1 ', mcName: ' Alice ', amount: '2m', source: 'discord' });
  assert.equal(res.ok, true);
  assert.equal(res.error, null);
  assert.equal(res.claim.discordId, 'd1');
  assert.equal(res.claim.mcName, 'Alice');
  assert.equal(res.claim.mcUsername, 'Alice');
  assert.equal(res.claim.amount, 2000000);
  assert.equal(res.claim.status, 'queued');
  assert.equal(res.claim.source, 'discord');
  assert.equal(store.claims.length, 1);
});

test('a reverted claim frees its discordId and mcName', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  const first = createClaim(store, { discordId: 'd1', mcName: 'Alice', amount: 10 });
  assert.equal(revertClaim(store, first.claim.id, 'admin cancel').ok, true);
  assert.equal(createClaim(store, { discordId: 'd1', mcName: 'Alice', amount: 10 }).ok, true);
});

// ── Direct pay ──────────────────────────────────────────────────────────────

test('directPay online pays without creating a queued claim', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  assert.deepEqual(directPay(store, { mcName: 'Bob', amount: 10, payerOnline: true }), { ok: true, error: null });
  assert.equal(store.claims.length, 0);
});

test('directPay offline queues exactly one claim', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  assert.deepEqual(directPay(store, { mcName: 'Bob', amount: 10, payerOnline: false }), { ok: false, error: 'payer-offline' });
  assert.equal(store.claims.length, 1);
  assert.equal(store.claims[0].status, 'queued');
  assert.equal(store.claims[0].mcName, 'Bob');
  assert.equal(store.claims[0].amount, 10);
  // A second direct pay while offline must not double-queue.
  const again = directPay(store, { mcName: 'bob', amount: 10, payerOnline: false });
  assert.equal(again.ok, false);
  assert.equal(store.claims.length, 1);
});

test('directPay rejects invalid input', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  assert.equal(directPay(store, { mcName: '', amount: 10, payerOnline: false }).ok, false);
  assert.equal(directPay(store, { mcName: 'Bob', amount: -1, payerOnline: false }).ok, false);
  assert.equal(directPay(store, { mcName: 'Bob', amount: 'nope', payerOnline: false }).ok, false);
  assert.equal(store.claims.length, 0);
});

// ── Flush lifecycle ─────────────────────────────────────────────────────────

test('flushQueuedClaims marks paying before send and passes name/amount', () => {
  const store = { payoutBotId: 'b_1', claims: [{ id: 'c1', mcName: 'Bob', amount: 10, status: 'queued' }] };
  const seen = [];
  const summary = flushQueuedClaims(store, (name, amount, claim) => {
    seen.push({ name, amount, status: claim.status });
    return true;
  });
  assert.deepEqual(seen, [{ name: 'Bob', amount: 10, status: 'paying' }]);
  assert.equal(store.claims[0].status, 'paid');
  assert.equal(summary.sent, 1);
  assert.equal(summary.failed, 0);
});

test('flushQueuedClaims restores queued when sendPay throws', () => {
  const store = { payoutBotId: 'b_1', claims: [{ id: 'c1', mcName: 'Bob', amount: 10, status: 'queued' }] };
  const summary = flushQueuedClaims(store, () => { throw new Error('socket closed'); });
  assert.equal(store.claims[0].status, 'queued');
  assert.match(store.claims[0].lastError, /socket closed/);
  assert.equal(summary.failed, 1);
});

test('flushQueuedClaims supports thenable sendPay and never reverts', () => {
  const store = {
    payoutBotId: 'b_1',
    claims: [
      { id: 'c1', mcName: 'Alice', amount: 10, status: 'queued' },
      { id: 'c2', mcName: 'Bob', amount: 10, status: 'queued' },
    ],
  };
  let calls = 0;
  return flushQueuedClaims(store, (name) => {
    calls += 1;
    return Promise.resolve(name === 'Alice');
  }).then((summary) => {
    assert.equal(calls, 2);
    assert.equal(store.claims[0].status, 'paid');
    assert.equal(store.claims[1].status, 'queued');
    assert.equal(store.claims.some((c) => c.status === 'reverted'), false);
    assert.equal(summary.sent, 1);
    assert.equal(summary.failed, 1);
  });
});

test('flushQueuedClaims skips paid/reverted claims and needs a designated payer', () => {
  const claims = [
    { id: 'c1', mcName: 'Alice', amount: 10, status: 'paid' },
    { id: 'c2', mcName: 'Bob', amount: 10, status: 'reverted' },
  ];
  let calls = 0;
  flushQueuedClaims({ payoutBotId: 'b_1', claims }, () => { calls += 1; return true; });
  assert.equal(calls, 0);

  const noPayer = { payoutBotId: null, claims: [{ id: 'c3', mcName: 'Cara', amount: 10, status: 'queued' }] };
  const summary = flushQueuedClaims(noPayer, () => { calls += 1; return true; });
  assert.equal(calls, 0);
  assert.equal(noPayer.claims[0].status, 'queued');
  assert.equal(summary.error, 'no-payer');
});

// ── Admin cancellation ──────────────────────────────────────────────────────

test('revertClaim cancels only an un-paid claim and records a reason', () => {
  const store = {
    payoutBotId: 'b_1',
    claims: [
      { id: 'c1', mcName: 'Alice', amount: 10, status: 'queued' },
      { id: 'c2', mcName: 'Bob', amount: 10, status: 'paid' },
    ],
  };
  const res = revertClaim(store, 'c1', 'duplicate payout');
  assert.equal(res.ok, true);
  assert.equal(store.claims[0].status, 'reverted');
  assert.equal(store.claims[0].reason, 'duplicate payout');
  assert.equal(revertClaim(store, 'c2', 'oops').ok, false);
  assert.equal(store.claims[1].status, 'paid');
  assert.equal(revertClaim(store, 'missing', 'oops').ok, false);
});

// ── Persistence ─────────────────────────────────────────────────────────────

test('savePayoutStore creates its directory and writes atomically', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'payout-store-')), 'deep', 'payout.json');
  const saved = savePayoutStore(file, {
    payoutBotId: 'b_1',
    balance: 123,
    discord: { token: 'tok' },
    perBotDiscord: { b_2: { token: 'per', enabled: true } },
  });
  assert.equal(saved.balance, 123);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(file + '.tmp'), false, 'temp file is renamed away');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.discord.token, 'tok');
  assert.equal(raw.discord.guildId, '');
  assert.equal(raw.discord.enabled, false);
  assert.equal(raw.perBotDiscord.b_2.token, 'per');
  assert.equal(raw.perBotDiscord.b_2.enabled, true);
  assert.deepEqual(raw.claims, []);
});

test('loadPayoutStore merges defaults deeply and survives junk', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'payout-store-')), 'payout.json');
  assert.deepEqual(loadPayoutStore(file), PAYOUT_DEFAULTS);

  savePayoutStore(file, {
    balance: 7,
    payoutAmount: '2.5M',
    discord: { guildId: 'g1' },
    perBotDiscord: { b_2: { channelId: 'c9' } },
    claims: [{ id: 'c1', discordId: 'd1', mcName: 'Alice', amount: 10, status: 'queued' }],
  });
  const loaded = loadPayoutStore(file);
  assert.equal(loaded.balance, 7);
  assert.equal(loaded.payoutAmount, '2.5M');
  assert.equal(loaded.discord.guildId, 'g1');
  assert.equal(loaded.discord.token, '');
  assert.equal(loaded.perBotDiscord.b_2.channelId, 'c9');
  assert.equal(loaded.claims.length, 1);
  assert.equal(loaded.claims[0].mcName, 'Alice');
  assert.equal(loaded.claims[0].mcUsername, 'Alice');

  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(loadPayoutStore(file), PAYOUT_DEFAULTS);
});

test('loadPayoutStore throws on real read errors instead of clobbering', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payout-store-'));
  assert.throws(
    () => loadPayoutStore(dir),
    (err) => err && err.code === 'EISDIR',
  );
});

test('loadPayoutStore maps an unknown claim status to reverted', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'payout-store-')), 'payout.json');
  fs.writeFileSync(file, JSON.stringify({
    claims: [{ id: 'c1', discordId: 'd1', mcName: 'Alice', amount: 10, status: 'mystery' }],
  }));
  const loaded = loadPayoutStore(file);
  assert.equal(loaded.claims[0].status, 'reverted');
});

// ── Fix round 1 ─────────────────────────────────────────────────────────────

test('paid claims free duplicate slots for a later payout', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  assert.deepEqual(
    directPay(store, { mcName: 'Bob', amount: 10, payerOnline: false }),
    { ok: false, error: 'payer-offline' },
  );
  flushQueuedClaims(store, () => true);
  assert.equal(store.claims[0].status, 'paid');

  // Same MC name and same synthetic Discord id may claim again next cycle.
  const again = directPay(store, { mcName: 'bob', amount: 10, payerOnline: false });
  assert.deepEqual(again, { ok: false, error: 'payer-offline' });
  assert.equal(store.claims.length, 2);
  assert.equal(store.claims[1].status, 'queued');

  const other = { payoutBotId: 'b_1', claims: [] };
  const first = createClaim(other, { discordId: 'd1', mcName: 'Alice', amount: 10 });
  flushQueuedClaims(other, () => true);
  assert.equal(other.claims[0].status, 'paid');
  assert.equal(createClaim(other, { discordId: 'D1 ', mcName: ' alice ', amount: 10 }).ok, true);
  assert.notEqual(first.claim.id, other.claims[1].id);
});

test('revertClaim force cancels a stranded paying claim but never a paid one', () => {
  const store = {
    payoutBotId: 'b_1',
    claims: [
      { id: 'c1', mcName: 'Alice', amount: 10, status: 'paying' },
      { id: 'c2', mcName: 'Bob', amount: 10, status: 'paid' },
    ],
  };
  assert.deepEqual(revertClaim(store, 'c1', 'stuck'), { ok: false, error: 'in-flight' });
  assert.equal(store.claims[0].status, 'paying');

  const forced = revertClaim(store, 'c1', 'stuck after crash', { force: true });
  assert.equal(forced.ok, true);
  assert.equal(store.claims[0].status, 'reverted');
  assert.equal(store.claims[0].reason, 'stuck after crash');

  const paidForce = revertClaim(store, 'c2', 'nope', { force: true });
  assert.deepEqual(paidForce, { ok: false, error: 'already-paid' });
  assert.equal(store.claims[1].status, 'paid');
});

test('directPay offline queues names containing internal whitespace', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  assert.deepEqual(
    directPay(store, { mcName: 'John Doe', amount: 10, payerOnline: false }),
    { ok: false, error: 'payer-offline' },
  );
  assert.equal(store.claims.length, 1);
  assert.match(store.claims[0].discordId, /^direct:[0-9a-f]{40}$/);
  assert.ok(store.claims[0].discordId.length <= 64);
});

test('repeat offline directPay reports payer-offline without double-queueing', () => {
  const store = { payoutBotId: 'b_1', claims: [] };
  assert.deepEqual(
    directPay(store, { mcName: 'Bob', amount: 10, payerOnline: false }),
    { ok: false, error: 'payer-offline' },
  );
  assert.deepEqual(
    directPay(store, { mcName: 'bob', amount: 20, payerOnline: false }),
    { ok: false, error: 'payer-offline' },
  );
  assert.equal(store.claims.length, 1);
  assert.equal(store.claims[0].amount, 10);
});

test('flushQueuedClaims serializes thenable sends', async () => {
  const store = {
    payoutBotId: 'b_1',
    claims: [
      { id: 'c1', mcName: 'Alice', amount: 10, status: 'queued' },
      { id: 'c2', mcName: 'Bob', amount: 10, status: 'queued' },
    ],
  };
  const order = [];
  let releaseFirst;
  const first = new Promise((resolve) => { releaseFirst = resolve; });

  const run = flushQueuedClaims(store, (name) => {
    order.push(`start:${name}`);
    if (name === 'Alice') {
      return first.then(() => {
        order.push('end:Alice');
        return true;
      });
    }
    return Promise.resolve().then(() => {
      order.push('end:Bob');
      return true;
    });
  });

  assert.equal(typeof run.then, 'function');
  assert.deepEqual(order, ['start:Alice'], 'second send waits for the first');
  releaseFirst();
  const summary = await run;
  assert.deepEqual(order, ['start:Alice', 'end:Alice', 'start:Bob', 'end:Bob']);
  assert.deepEqual(summary, { sent: 2, failed: 0 });
  assert.equal(store.claims[0].status, 'paid');
  assert.equal(store.claims[1].status, 'paid');
});

test('flushQueuedClaims restores queued when a thenable rejects', async () => {
  const store = {
    payoutBotId: 'b_1',
    claims: [{ id: 'c1', mcName: 'Alice', amount: 10, status: 'queued' }],
  };
  const summary = await flushQueuedClaims(store, () => Promise.reject(new Error('discord down')));
  assert.equal(store.claims[0].status, 'queued');
  assert.match(store.claims[0].lastError, /discord down/);
  assert.deepEqual(summary, { sent: 0, failed: 1 });
});

// ── Fix round 2 ─────────────────────────────────────────────────────────────

test('a forced revert survives a failing in-flight send', async () => {
  const store = {
    payoutBotId: 'b_1',
    claims: [{ id: 'c1', mcName: 'Alice', amount: 10, status: 'queued' }],
  };
  let rejectSend;
  const send = new Promise((resolve, reject) => { rejectSend = reject; });

  const run = flushQueuedClaims(store, () => send);
  assert.equal(store.claims[0].status, 'paying');

  const cancelled = revertClaim(store, 'c1', 'admin cancel', { force: true });
  assert.equal(cancelled.ok, true);
  assert.equal(store.claims[0].status, 'reverted');

  rejectSend(new Error('send failed'));
  const summary = await run;

  assert.equal(store.claims[0].status, 'reverted');
  assert.equal(store.claims.some((claim) => claim.status === 'queued'), false);
  assert.match(store.claims[0].lastError, /send failed/);
  assert.deepEqual(summary, { sent: 0, failed: 0 });
});

test('overlapping flushes coalesce and send each claim once', async () => {
  const store = {
    payoutBotId: 'b_1',
    claims: [
      { id: 'c1', mcName: 'Alice', amount: 10, status: 'queued' },
      { id: 'c2', mcName: 'Bob', amount: 10, status: 'queued' },
    ],
  };
  const starts = [];
  const releases = [];
  const run = flushQueuedClaims(store, (name) => {
    starts.push(name);
    return new Promise((resolve) => { releases.push(() => resolve(true)); });
  });

  const second = flushQueuedClaims(store, (name) => {
    starts.push(`second:${name}`);
    return true;
  });

  assert.equal(second, run, 'second call joins the in-flight flush');
  assert.deepEqual(starts, ['Alice'], 'only one claim is reserved at a time');

  releases[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(starts, ['Alice', 'Bob'], 'the coalesced call did not start a send');

  releases[1]();
  const summary = await run;
  assert.deepEqual(starts, ['Alice', 'Bob']);
  assert.deepEqual(summary, { sent: 2, failed: 0 });
  assert.equal(store.claims[0].status, 'paid');
  assert.equal(store.claims[1].status, 'paid');

  // The guard is cleared after settlement: a later flush runs normally.
  store.claims.push({ id: 'c3', mcName: 'Cara', amount: 5, status: 'queued' });
  const after = flushQueuedClaims(store, (name) => {
    starts.push(`after:${name}`);
    return true;
  });
  assert.deepEqual(after, { sent: 1, failed: 0 });
  assert.equal(store.claims[2].status, 'paid');
});
