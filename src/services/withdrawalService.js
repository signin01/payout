const db = require('../db/connection');
const { getUser } = require('./userService');

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

/**
 * Requests a withdrawal for the full (or partial) withdrawable balance.
 *
 * Rate limit rule: "one withdrawal every 24 hours". We only count withdrawal
 * requests whose status is NOT in ('failed','cancelled','rejected') towards
 * that limit — a withdrawal that failed/was cancelled/rejected didn't actually
 * pay the user, so it should not cost them their daily slot. This is what
 * lets Question 2's "allow the user to initiate another withdrawal for that
 * amount" work without a manual unblock step.
 */
const requestWithdrawal = db.transaction((userId, amountPaise) => {
  const user = getUser(userId);

  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    const err = new Error('Withdrawal amount must be a positive integer (paise)');
    err.statusCode = 400;
    throw err;
  }
  if (amountPaise > user.withdrawable_balance) {
    const err = new Error(
      `Insufficient withdrawable balance: requested ${amountPaise}, available ${user.withdrawable_balance}`
    );
    err.statusCode = 422;
    throw err;
  }

  const lastCountingWithdrawal = db.prepare(
    `SELECT * FROM withdrawal_requests
     WHERE user_id = ? AND status NOT IN ('failed','cancelled','rejected')
     ORDER BY created_at DESC LIMIT 1`
  ).get(userId);

  if (lastCountingWithdrawal) {
    const elapsed = Date.now() - new Date(lastCountingWithdrawal.created_at + 'Z').getTime();
    if (elapsed < TWENTY_FOUR_HOURS_MS) {
      const err = new Error(
        `Only one withdrawal allowed per 24 hours. Try again in ${
          Math.ceil((TWENTY_FOUR_HOURS_MS - elapsed) / (60 * 1000))
        } minute(s).`
      );
      err.statusCode = 429;
      throw err;
    }
  }

  // Debit immediately (optimistic). If the payout later fails/is cancelled/
  // rejected, failedPayoutRecoveryService credits it back.
  db.prepare('UPDATE users SET withdrawable_balance = withdrawable_balance - ?, last_withdrawal_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(amountPaise, userId);

  const txnResult = db.prepare(
    `INSERT INTO transactions (user_id, sale_id, type, amount_paise, status)
     VALUES (?, NULL, 'withdrawal', ?, 'processing')`
  ).run(userId, -amountPaise);

  const wrResult = db.prepare(
    `INSERT INTO withdrawal_requests (user_id, amount_paise, status, transaction_id)
     VALUES (?, ?, 'processing', ?)`
  ).run(userId, amountPaise, txnResult.lastInsertRowid);

  return {
    withdrawalRequestId: wrResult.lastInsertRowid,
    transactionId: txnResult.lastInsertRowid,
    amountPaise,
    status: 'processing'
  };
});

module.exports = { requestWithdrawal };
