-- All monetary amounts are stored as INTEGER paise (₹1 = 100 paise)
-- to avoid floating point rounding issues.

CREATE TABLE IF NOT EXISTS users (
  id                     TEXT PRIMARY KEY,
  name                   TEXT NOT NULL,
  withdrawable_balance   INTEGER NOT NULL DEFAULT 0,  -- can go negative (owed) after rejections
  last_withdrawal_at     DATETIME,
  created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sales (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id            TEXT NOT NULL REFERENCES users(id),
  brand              TEXT NOT NULL,
  earning_paise      INTEGER NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending','approved','rejected')),
  advance_paid_paise INTEGER NOT NULL DEFAULT 0,      -- 0 until advance is transferred
  advance_paid_at    DATETIME,                        -- NULL = never advanced (idempotency guard)
  reconciled_at      DATETIME,                         -- NULL = not yet reconciled (idempotency guard)
  final_amount_paise INTEGER,                          -- signed net amount applied at reconciliation
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sales_user_status ON sales(user_id, status);
CREATE INDEX IF NOT EXISTS idx_sales_advance_pending ON sales(status, advance_paid_at);

-- Immutable ledger of every balance-affecting event. This is the source of truth
-- for auditing; users.withdrawable_balance is a materialized cache of this ledger.
CREATE TABLE IF NOT EXISTS transactions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      TEXT NOT NULL REFERENCES users(id),
  sale_id      INTEGER REFERENCES sales(id),
  type         TEXT NOT NULL
                 CHECK (type IN ('advance_payout','final_settlement','withdrawal','withdrawal_reversal')),
  amount_paise INTEGER NOT NULL,               -- can be negative (e.g. rejection adjustment, withdrawal debit)
  status       TEXT NOT NULL DEFAULT 'success'
                 CHECK (status IN ('success','processing','failed','cancelled','rejected')),
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_txn_user ON transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_txn_sale ON transactions(sale_id);

-- One row per withdrawal attempt. Separate from `transactions` because a withdrawal
-- has its own lifecycle (processing -> success/failed/cancelled/rejected) and the
-- 24h-rate-limit check only needs to scan this small table.
CREATE TABLE IF NOT EXISTS withdrawal_requests (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        TEXT NOT NULL REFERENCES users(id),
  amount_paise   INTEGER NOT NULL,
  status         TEXT NOT NULL DEFAULT 'processing'
                   CHECK (status IN ('processing','success','failed','cancelled','rejected')),
  transaction_id INTEGER REFERENCES transactions(id),
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at    DATETIME
);

CREATE INDEX IF NOT EXISTS idx_wr_user_created ON withdrawal_requests(user_id, created_at);
