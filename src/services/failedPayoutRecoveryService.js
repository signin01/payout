const db = require('../db/connection');

const TERMINAL_FAILURE_STATUSES = ['failed', 'cancelled', 'rejected'];

/**
 * Called when a previously-initiated withdrawal is later reported as
 * cancelled / rejected / failed (e.g. a bank/PSP webhook). Credits the amount
 * back to the user's withdrawable balance so it can be withdrawn again.
 *
 * Idempotency guard: the UPDATE only succeeds `WHERE status = 'processing'`,
 * so a duplicate webhook delivery for the same event cannot double-credit
 * the user.
 *
 * Because withdrawalService's 24h check excludes withdrawal_requests whose
 * status is in TERMINAL_FAILURE_STATUSES, marking this request as
 * failed/cancelled/rejected automatically frees the user to withdraw again
 * immediately — no separate "unblock" step needed.
 */
const recoverFailedWithdrawal = db.transaction((withdrawalRequestId, newStatus) => {
  if (!TERMINAL_FAILURE_STATUSES.includes(newStatus)) {
    const err = new Error(`newStatus must be one of ${TERMINAL_FAILURE_STATUSES.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }

  const wr = db.prepare('SELECT * FROM withdrawal_requests WHERE id = ?').get(withdrawalRequestId);
  if (!wr) {
    const err = new Error(`Withdrawal request ${withdrawalRequestId} not found`);
    err.statusCode = 404;
    throw err;
  }

  const update = db.prepare(
    `UPDATE withdrawal_requests SET status = ?, resolved_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'processing'`
  ).run(newStatus, withdrawalRequestId);

  if (update.changes === 0) {
    return { withdrawalRequestId, skipped: true, reason: 'already_resolved' };
  }

  db.prepare(`UPDATE transactions SET status = ? WHERE id = ?`)
    .run(newStatus, wr.transaction_id);

  // Credit the amount back (reverses the optimistic debit made at request time).
  db.prepare('UPDATE users SET withdrawable_balance = withdrawable_balance + ? WHERE id = ?')
    .run(wr.amount_paise, wr.user_id);

  db.prepare(
    `INSERT INTO transactions (user_id, sale_id, type, amount_paise, status)
     VALUES (?, NULL, 'withdrawal_reversal', ?, 'success')`
  ).run(wr.user_id, wr.amount_paise);

  return { withdrawalRequestId, skipped: false, status: newStatus, creditedPaise: wr.amount_paise };
});

// Marks a processing withdrawal as successfully paid out (the "happy path"
// completion, included for a realistic end-to-end lifecycle).
const completeWithdrawal = db.transaction((withdrawalRequestId) => {
  const wr = db.prepare('SELECT * FROM withdrawal_requests WHERE id = ?').get(withdrawalRequestId);
  if (!wr) {
    const err = new Error(`Withdrawal request ${withdrawalRequestId} not found`);
    err.statusCode = 404;
    throw err;
  }
  const update = db.prepare(
    `UPDATE withdrawal_requests SET status = 'success', resolved_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'processing'`
  ).run(withdrawalRequestId);
  if (update.changes === 0) return { withdrawalRequestId, skipped: true };
  db.prepare(`UPDATE transactions SET status = 'success' WHERE id = ?`).run(wr.transaction_id);
  return { withdrawalRequestId, skipped: false, status: 'success' };
});

module.exports = { recoverFailedWithdrawal, completeWithdrawal };
