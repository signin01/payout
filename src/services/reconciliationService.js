const db = require('../db/connection');
const { ensureUser } = require('./userService');

/**
 * Reconciles a single sale to 'approved' or 'rejected' and applies the net
 * settlement to the user's withdrawable balance in the SAME transaction.
 *
 * Approved: net = earning - advancePaid   (advancePaid may be 0 if the advance
 *           job never ran for this sale before reconciliation)
 * Rejected: net = -advancePaid            (money already advanced is clawed back;
 *           if nothing was advanced, net is 0)
 *
 * Idempotency guard mirrors the advance-payout job: the UPDATE only succeeds
 * `WHERE status = 'pending' AND reconciled_at IS NULL`, so re-running
 * reconciliation for an already-reconciled sale is a safe no-op.
 */
const reconcileSale = db.transaction((saleId, newStatus) => {
  if (!['approved', 'rejected'].includes(newStatus)) {
    const err = new Error(`Invalid reconciliation status '${newStatus}'`);
    err.statusCode = 400;
    throw err;
  }

  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
  if (!sale) {
    const err = new Error(`Sale ${saleId} not found`);
    err.statusCode = 404;
    throw err;
  }

  const netPaise = newStatus === 'approved'
    ? (sale.earning_paise - sale.advance_paid_paise)
    : (-sale.advance_paid_paise);

  const update = db.prepare(
    `UPDATE sales SET status = ?, reconciled_at = CURRENT_TIMESTAMP, final_amount_paise = ?
     WHERE id = ? AND status = 'pending' AND reconciled_at IS NULL`
  ).run(newStatus, netPaise, saleId);

  if (update.changes === 0) {
    return { saleId, skipped: true, reason: 'already_reconciled_or_not_pending' };
  }

  ensureUser(sale.user_id);
  db.prepare('UPDATE users SET withdrawable_balance = withdrawable_balance + ? WHERE id = ?')
    .run(netPaise, sale.user_id);
  db.prepare(
    `INSERT INTO transactions (user_id, sale_id, type, amount_paise, status)
     VALUES (?, ?, 'final_settlement', ?, 'success')`
  ).run(sale.user_id, saleId, netPaise);

  return { saleId, skipped: false, status: newStatus, netPaise };
});

module.exports = { reconcileSale };
