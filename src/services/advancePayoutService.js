const db = require('../db/connection');
const { ensureUser } = require('./userService');

const ADVANCE_RATE = 0.10;

/**
 * Runs the advance-payout job over ALL sales currently eligible (status = 'pending'
 * AND advance_paid_at IS NULL). Safe to call repeatedly / concurrently:
 *
 *   - Eligibility is re-checked with a conditional UPDATE (`WHERE advance_paid_at IS NULL`)
 *     at the moment of writing, not just at the moment of reading. This is a
 *     compare-and-swap: if two job runs race on the same sale, only the first
 *     UPDATE affects a row (result.changes === 1); the second sees changes === 0
 *     and skips crediting the user. This is what "even if the job runs multiple
 *     times" in the spec requires.
 *   - Each sale is processed in its own DB transaction so a failure on one sale
 *     never rolls back or blocks the others.
 */
function runAdvancePayoutJob() {
  const eligibleSales = db.prepare(
    `SELECT * FROM sales WHERE status = 'pending' AND advance_paid_at IS NULL`
  ).all();

  const results = [];
  for (const sale of eligibleSales) {
    results.push(payAdvanceForSale(sale.id));
  }
  return results;
}

const payAdvanceForSale = db.transaction((saleId) => {
  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
  if (!sale) return { saleId, skipped: true, reason: 'not_found' };
  if (sale.status !== 'pending') return { saleId, skipped: true, reason: 'not_pending' };

  const advanceAmount = Math.round(sale.earning_paise * ADVANCE_RATE);

  // Conditional update = the idempotency guard. If advance_paid_at is already
  // set (another run got there first), changes === 0 and we do nothing further.
  const update = db.prepare(
    `UPDATE sales SET advance_paid_paise = ?, advance_paid_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'pending' AND advance_paid_at IS NULL`
  ).run(advanceAmount, saleId);

  if (update.changes === 0) {
    return { saleId, skipped: true, reason: 'already_advanced_or_state_changed' };
  }

  ensureUser(sale.user_id);
  db.prepare('UPDATE users SET withdrawable_balance = withdrawable_balance + ? WHERE id = ?')
    .run(advanceAmount, sale.user_id);
  db.prepare(
    `INSERT INTO transactions (user_id, sale_id, type, amount_paise, status)
     VALUES (?, ?, 'advance_payout', ?, 'success')`
  ).run(sale.user_id, saleId, advanceAmount);

  return { saleId, skipped: false, advancePaidPaise: advanceAmount };
});

module.exports = { runAdvancePayoutJob, payAdvanceForSale, ADVANCE_RATE };
