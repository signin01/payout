const express = require('express');
const salesRoutes = require('./routes/sales');
const payoutsRoutes = require('./routes/payouts');

const app = express();
app.use(express.json());

app.get('/health', (req, res) => res.json({ ok: true }));

app.use(salesRoutes);
app.use(payoutsRoutes);

// Centralized error handler - every service throws Error with an optional
// .statusCode; anything unmarked defaults to 500.
app.use((err, req, res, next) => {
  const status = err.statusCode || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message });
});

module.exports = app;
