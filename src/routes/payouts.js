const express = require('express');
const db = require('../db/connection');
const { getUser, ensureUser } = require('../services/userService');
const { runAdvancePayoutJob } = require('../services/advancePayoutService');
const { requestWithdrawal } = require('../services/withdrawalService');
const { recoverFailedWithdrawal, completeWithdrawal } = require('../services/failedPayoutRecoveryService');
const { rupeesToPaise, paiseToRupees } = require('../utils/money');

const router = express.Router();

// POST /jobs/advance-payout  -> runs the advance payout job (would be invoked by a cron)
router.post('/jobs/advance-payout', (req, res, next) => {
  try {
    const results = runAdvancePayoutJob();
    res.json({
      processed: results.length,
      credited: results.filter(r => !r.skipped).length,
      skipped: results.filter(r => r.skipped).length,
      details: results
    });
  } catch (err) { next(err); }
});

// GET /users/:userId/balance
router.get('/users/:userId/balance', (req, res, next) => {
  try {
    ensureUser(req.params.userId);
    const user = getUser(req.params.userId);
    res.json({ userId: user.id, withdrawableBalance: paiseToRupees(user.withdrawable_balance) });
  } catch (err) { next(err); }
});

// POST /users/:userId/withdraw  { amount? }  -> defaults to full balance
router.post('/users/:userId/withdraw', (req, res, next) => {
  try {
    ensureUser(req.params.userId);
    const user = getUser(req.params.userId);
    const amountPaise = req.body.amount != null
      ? rupeesToPaise(req.body.amount)
      : user.withdrawable_balance;
    const result = requestWithdrawal(req.params.userId, amountPaise);
    res.status(201).json({ ...result, amount: paiseToRupees(result.amountPaise) });
  } catch (err) { next(err); }
});

// POST /withdrawals/:id/status  { status: 'success' | 'failed' | 'cancelled' | 'rejected' }
// Simulates a PSP/bank webhook reporting the outcome of a withdrawal.
router.post('/withdrawals/:id/status', (req, res, next) => {
  try {
    const { status } = req.body;
    if (status === 'success') {
      return res.json(completeWithdrawal(Number(req.params.id)));
    }
    if (['failed', 'cancelled', 'rejected'].includes(status)) {
      return res.json(recoverFailedWithdrawal(Number(req.params.id), status));
    }
    return res.status(400).json({ error: "status must be one of success|failed|cancelled|rejected" });
  } catch (err) { next(err); }
});

// GET /users/:userId/transactions
router.get('/users/:userId/transactions', (req, res, next) => {
  try {
    const txns = db.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at').all(req.params.userId);
    res.json(txns.map(t => ({
      id: t.id, saleId: t.sale_id, type: t.type,
      amount: paiseToRupees(t.amount_paise), status: t.status, createdAt: t.created_at
    })));
  } catch (err) { next(err); }
});

module.exports = router;
