const express = require('express');
const db = require('../db/connection');
const { ensureUser } = require('../services/userService');
const { reconcileSale } = require('../services/reconciliationService');
const { rupeesToPaise, paiseToRupees } = require('../utils/money');

const router = express.Router();

function serializeSale(s) {
  return {
    id: s.id,
    userId: s.user_id,
    brand: s.brand,
    earning: paiseToRupees(s.earning_paise),
    status: s.status,
    advancePaid: paiseToRupees(s.advance_paid_paise),
    advancePaidAt: s.advance_paid_at,
    reconciledAt: s.reconciled_at,
    finalAmount: s.final_amount_paise !== null ? paiseToRupees(s.final_amount_paise) : null,
    createdAt: s.created_at
  };
}

// POST /sales  { userId, brand, earning }  -> create a pending sale
router.post('/sales', (req, res, next) => {
  try {
    const { userId, brand, earning } = req.body;
    if (!userId || !brand || typeof earning !== 'number' || earning <= 0) {
      return res.status(400).json({ error: 'userId, brand, earning(>0) are required' });
    }
    ensureUser(userId);
    const result = db.prepare(
      `INSERT INTO sales (user_id, brand, earning_paise, status) VALUES (?, ?, ?, 'pending')`
    ).run(userId, brand, rupeesToPaise(earning));
    const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json(serializeSale(sale));
  } catch (err) { next(err); }
});

// GET /sales/:id
router.get('/sales/:id', (req, res, next) => {
  try {
    const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    res.json(serializeSale(sale));
  } catch (err) { next(err); }
});

// GET /users/:userId/sales
router.get('/users/:userId/sales', (req, res, next) => {
  try {
    const sales = db.prepare('SELECT * FROM sales WHERE user_id = ? ORDER BY created_at').all(req.params.userId);
    res.json(sales.map(serializeSale));
  } catch (err) { next(err); }
});

// PATCH /admin/sales/:id/reconcile  { status: 'approved' | 'rejected' }
router.patch('/admin/sales/:id/reconcile', (req, res, next) => {
  try {
    const { status } = req.body;
    const result = reconcileSale(Number(req.params.id), status);
    res.json(result);
  } catch (err) { next(err); }
});

module.exports = router;
