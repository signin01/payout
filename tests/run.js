const assert = require('assert');
const fs = require('fs');
const path = require('path');

// Fresh DB file for a clean test run
const DB_FILE = path.join(__dirname, '..', 'payout.db');
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

const db = require('../src/db/connection');
const { ensureUser, getUser } = require('../src/services/userService');
const { runAdvancePayoutJob, payAdvanceForSale } = require('../src/services/advancePayoutService');
const { reconcileSale } = require('../src/services/reconciliationService');
const { requestWithdrawal } = require('../src/services/withdrawalService');
const { recoverFailedWithdrawal } = require('../src/services/failedPayoutRecoveryService');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok - ${name}`); pass++; }
  catch (e) { console.log(`  FAIL - ${name}\n    ${e.message}`); fail++; }
}

console.log('\n1) Spec walkthrough: 3 sales x ₹40, 1 rejected + 2 approved -> final payout ₹68');
{
  ensureUser('john_doe', 'John Doe');
  const insert = db.prepare(`INSERT INTO sales (user_id, brand, earning_paise, status) VALUES (?, ?, 4000, 'pending')`);
  const ids = [insert.run('john_doe', 'brand_1').lastInsertRowid,
               insert.run('john_doe', 'brand_1').lastInsertRowid,
               insert.run('john_doe', 'brand_1').lastInsertRowid];

  runAdvancePayoutJob();
  check('advance payout = ₹12 (10% of ₹120 total)', () => {
    const u = getUser('john_doe');
    assert.strictEqual(u.withdrawable_balance, 1200);
  });

  const rReject = reconcileSale(ids[0], 'rejected');
  const rApprove1 = reconcileSale(ids[1], 'approved');
  const rApprove2 = reconcileSale(ids[2], 'approved');

  check('reconciliation-time adjustments sum to ₹68 (spec\'s "Final Payout")', () => {
    // -4 (rejected clawback) + 36 (approved#1 net) + 36 (approved#2 net) = 68
    const total = rReject.netPaise + rApprove1.netPaise + rApprove2.netPaise;
    assert.strictEqual(total, 6800);
  });

  check('ending balance = ₹80 (₹12 advance already received + ₹68 at reconciliation)', () => {
    const u = getUser('john_doe');
    assert.strictEqual(u.withdrawable_balance, 8000);
  });
}

console.log('\n2) Case 1/2 from spec: single-sale approved and rejected math');
{
  ensureUser('alice');
  const s1 = db.prepare(`INSERT INTO sales (user_id, brand, earning_paise, status) VALUES ('alice','brand_2',3000,'pending')`).run().lastInsertRowid;
  payAdvanceForSale(s1); // advance = 300 (₹3)
  const r1 = reconcileSale(s1, 'approved');
  check('approved: ₹30 - ₹3 = ₹27 net', () => assert.strictEqual(r1.netPaise, 2700));

  const s2 = db.prepare(`INSERT INTO sales (user_id, brand, earning_paise, status) VALUES ('alice','brand_2',5000,'pending')`).run().lastInsertRowid;
  payAdvanceForSale(s2); // advance = 500 (₹5)
  const r2 = reconcileSale(s2, 'rejected');
  check('rejected: adjustment = -₹5', () => assert.strictEqual(r2.netPaise, -500));
}

console.log('\n3) Idempotency: advance-payout job run twice never double-pays');
{
  ensureUser('bob');
  const s = db.prepare(`INSERT INTO sales (user_id, brand, earning_paise, status) VALUES ('bob','brand_3',10000,'pending')`).run().lastInsertRowid;
  runAdvancePayoutJob();
  const balanceAfterFirst = getUser('bob').withdrawable_balance;
  runAdvancePayoutJob(); // run again - sale already advanced
  const balanceAfterSecond = getUser('bob').withdrawable_balance;
  check('balance unchanged on second job run', () => assert.strictEqual(balanceAfterFirst, balanceAfterSecond));
  check('advance amount correct (10% of ₹100 = ₹10)', () => assert.strictEqual(balanceAfterFirst, 1000));
}

console.log('\n4) Idempotency: reconciling the same sale twice is a no-op the second time');
{
  ensureUser('carol');
  const s = db.prepare(`INSERT INTO sales (user_id, brand, earning_paise, status) VALUES ('carol','brand_1',2000,'pending')`).run().lastInsertRowid;
  payAdvanceForSale(s);
  reconcileSale(s, 'approved');
  const balanceAfterFirst = getUser('carol').withdrawable_balance;
  const second = reconcileSale(s, 'approved');
  check('second reconcile call is skipped', () => assert.strictEqual(second.skipped, true));
  check('balance unchanged', () => assert.strictEqual(getUser('carol').withdrawable_balance, balanceAfterFirst));
}

console.log('\n5) Withdrawal restriction: only one withdrawal per 24 hours');
{
  ensureUser('dave');
  db.prepare(`UPDATE users SET withdrawable_balance = 5000 WHERE id = 'dave'`).run();
  requestWithdrawal('dave', 1000);
  check('second withdrawal within 24h is rejected (429)', () => {
    let threw = false;
    try { requestWithdrawal('dave', 500); }
    catch (e) { threw = e.statusCode === 429; }
    assert.strictEqual(threw, true);
  });
}

console.log('\n6) Withdrawal exceeding balance is rejected');
{
  ensureUser('erin');
  db.prepare(`UPDATE users SET withdrawable_balance = 100 WHERE id = 'erin'`).run();
  check('over-withdrawal rejected (422)', () => {
    let threw = false;
    try { requestWithdrawal('erin', 1000); }
    catch (e) { threw = e.statusCode === 422; }
    assert.strictEqual(threw, true);
  });
}

console.log('\n7) Failed payout recovery: credited back and user can withdraw again immediately');
{
  ensureUser('frank');
  db.prepare(`UPDATE users SET withdrawable_balance = 2000 WHERE id = 'frank'`).run();
  const wr = requestWithdrawal('frank', 2000);
  check('balance debited optimistically', () => assert.strictEqual(getUser('frank').withdrawable_balance, 0));

  recoverFailedWithdrawal(wr.withdrawalRequestId, 'failed');
  check('balance credited back after failure', () => assert.strictEqual(getUser('frank').withdrawable_balance, 2000));

  check('user can withdraw again immediately (not blocked by 24h rule)', () => {
    const retry = requestWithdrawal('frank', 2000);
    assert.strictEqual(retry.status, 'processing');
  });

  check('recovering the same failure twice does not double-credit', () => {
    const second = recoverFailedWithdrawal(wr.withdrawalRequestId, 'failed');
    assert.strictEqual(second.skipped, true);
  });
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
