# User Payout Management System — Low-Level Design

A system that manages affiliate-sale payouts through two phases — an **advance payout**
(10% of earnings while a sale is `pending`) and a **final settlement** at reconciliation
(`approved` / `rejected`) — plus withdrawal rate-limiting and recovery from failed payouts.

Implemented in **Node.js + Express + SQLite** (`better-sqlite3`). SQLite is used only
because it ships a real, ACID, transactional SQL engine with zero setup for a take-home
assignment; every query is standard SQL and the design maps directly onto Postgres/MySQL
in production (see [Trade-offs](#trade-offs)).

## Contents
- [Problem Recap](#problem-recap)
- [Entities & DB Schema](#entities--db-schema)
- [Class / Module Design](#class--module-design)
- [Core Workflows](#core-workflows)
- [API Reference](#api-reference)
- [Idempotency & Concurrency](#idempotency--concurrency)
- [Edge Cases & Failure Handling](#edge-cases--failure-handling)
- [Trade-offs & Design Decisions](#trade-offs--design-decisions)
- [Running It](#running-it)

## Problem Recap
1. A sale starts `pending`. It's immediately eligible for an **advance payout = 10% of earning** — paid once, never again, even if the job re-runs.
2. An admin later reconciles the sale to `approved` or `rejected`:
   - **Approved** → user gets `earning − advancePaid` more.
   - **Rejected** → the advance already paid is clawed back: adjustment `= −advancePaid`.
3. A user can withdraw **at most once every 24 hours**.
4. If a withdrawal later fails/is cancelled/rejected, the amount is credited back and the user can withdraw it again (without waiting out a fresh 24h window it never should have consumed).

## Entities & DB Schema

```mermaid
erDiagram
    USERS ||--o{ SALES : "earns"
    USERS ||--o{ TRANSACTIONS : "has"
    USERS ||--o{ WITHDRAWAL_REQUESTS : "requests"
    SALES ||--o{ TRANSACTIONS : "generates"
    WITHDRAWAL_REQUESTS ||--|| TRANSACTIONS : "linked to"

    USERS {
        text id PK
        text name
        int withdrawable_balance_paise
        datetime last_withdrawal_at
    }
    SALES {
        int id PK
        text user_id FK
        text brand
        int earning_paise
        text status "pending|approved|rejected"
        int advance_paid_paise
        datetime advance_paid_at "NULL = idempotency guard"
        datetime reconciled_at "NULL = idempotency guard"
        int final_amount_paise
    }
    TRANSACTIONS {
        int id PK
        text user_id FK
        int sale_id FK "nullable"
        text type "advance_payout|final_settlement|withdrawal|withdrawal_reversal"
        int amount_paise "signed"
        text status "success|processing|failed|cancelled|rejected"
    }
    WITHDRAWAL_REQUESTS {
        int id PK
        text user_id FK
        int amount_paise
        text status "processing|success|failed|cancelled|rejected"
        int transaction_id FK
        datetime created_at
    }
```

Full DDL: [`src/db/schema.sql`](src/db/schema.sql).

**Why a separate `transactions` ledger and a cached `users.withdrawable_balance`?**
`transactions` is an append-only audit trail (every credit/debit, ever) — the source of
truth for support/finance queries ("why is this user's balance what it is?").
`users.withdrawable_balance` is a materialized running total kept in sync inside the same
DB transaction as every ledger write, so reads (e.g. "can this withdrawal be approved?")
are O(1) instead of `SUM()`-ing the whole ledger on every request.

**Money is stored as integer paise**, never floats, to avoid rounding drift across many
small percentage calculations (`src/utils/money.js` converts at the API boundary only).

## Class / Module Design
JavaScript here favors small, single-responsibility service modules over an object-oriented
class hierarchy (idiomatic for Node/Express), but each module is the logical equivalent of
a class with one clear responsibility:

| Module | Responsibility |
|---|---|
| `services/userService.js` | user lookup / lazy creation |
| `services/advancePayoutService.js` | **AdvancePayoutJob** — scans eligible sales, pays 10% exactly once each |
| `services/reconciliationService.js` | **ReconciliationService** — applies approved/rejected net settlement |
| `services/withdrawalService.js` | **WithdrawalService** — validates balance + 24h rule, debits optimistically |
| `services/failedPayoutRecoveryService.js` | **PayoutRecoveryService** — reverses failed/cancelled/rejected withdrawals |
| `routes/sales.js`, `routes/payouts.js` | HTTP controllers — thin, no business logic |
| `db/schema.sql`, `db/connection.js` | schema + singleton connection |

Each service function that mutates money wraps its logic in `db.transaction(...)`
(better-sqlite3's synchronous ACID transaction wrapper), so a crash mid-operation can never
leave the ledger and `users.withdrawable_balance` out of sync.

## Core Workflows

**Advance payout job** (cron, e.g. every few minutes):
```
for each sale where status='pending' AND advance_paid_at IS NULL:
    amount = round(earning * 0.10)
    UPDATE sales SET advance_paid_paise=amount, advance_paid_at=NOW()
        WHERE id=? AND status='pending' AND advance_paid_at IS NULL   -- guard
    if 1 row affected:
        credit user, insert ledger row
```

**Reconciliation** (admin action):
```
net = status=='approved' ? (earning - advancePaid) : -advancePaid
UPDATE sales SET status=?, reconciled_at=NOW(), final_amount_paise=net
    WHERE id=? AND status='pending' AND reconciled_at IS NULL          -- guard
if 1 row affected:
    apply net to user balance, insert ledger row
```

**Withdrawal**:
```
assert amount <= withdrawable_balance
assert no non-terminal-failed withdrawal_request in the last 24h
debit balance immediately (optimistic), create withdrawal_request(status=processing)
```

**Recovery** (webhook: withdrawal failed/cancelled/rejected):
```
UPDATE withdrawal_requests SET status=? WHERE id=? AND status='processing'  -- guard
if 1 row affected:
    credit amount back to balance
```
Because the 24h check only counts requests **not** in `(failed, cancelled, rejected)`,
recovery automatically un-blocks the next withdrawal — no separate "reset" step.

## API Reference

| Method | Path | Purpose |
|---|---|---|
| POST | `/sales` | Create a pending sale `{userId, brand, earning}` |
| GET | `/sales/:id` | Fetch one sale |
| GET | `/users/:userId/sales` | List a user's sales |
| PATCH | `/admin/sales/:id/reconcile` | `{status: 'approved'\|'rejected'}` — admin reconciliation |
| POST | `/jobs/advance-payout` | Trigger the advance-payout job (would be a cron in prod) |
| GET | `/users/:userId/balance` | Current withdrawable balance |
| POST | `/users/:userId/withdraw` | `{amount?}` — defaults to full balance |
| POST | `/withdrawals/:id/status` | `{status: 'success'\|'failed'\|'cancelled'\|'rejected'}` — simulates a PSP webhook |
| GET | `/users/:userId/transactions` | Full ledger for a user |
| GET | `/health` | Liveness check |

All amounts in request/response JSON are in **rupees** (converted to paise internally).
Errors are `{error: string}` with an appropriate HTTP status (400/404/422/429/500).

## Idempotency & Concurrency
The advance-payout job and reconciliation are the two places where "run twice" or
"race condition" could double-pay a user. Both use the same pattern: a **conditional
UPDATE** (`WHERE advance_paid_at IS NULL` / `WHERE reconciled_at IS NULL`) that acts as a
compare-and-swap. Whichever caller's UPDATE actually changes a row "wins" the right to
credit the user; a loser sees `changes === 0` and does nothing. This is safe even under
concurrent job runs or duplicate webhook deliveries, and generalizes directly to
Postgres/MySQL (`UPDATE ... WHERE ... RETURNING` / checking affected-row count) without
relying on SQLite specifically.

## Edge Cases & Failure Handling
- **Advance job runs twice / concurrently** → guarded by conditional UPDATE (see above); second run is a no-op per sale.
- **Sale reconciled twice** (e.g. admin double-clicks) → guarded by `reconciled_at IS NULL`; second call returns `skipped: true`.
- **Sale reconciled before the advance job ever ran** → `advance_paid_paise` defaults to 0, so approved pays the full earning and rejected has a 0 adjustment — no special-casing needed.
- **Withdrawal exceeding balance** → rejected with 422 before any DB write.
- **Withdrawal within 24h of the last non-failed one** → rejected with 429 and the remaining wait time.
- **Rejected sales exceeding remaining balance** → `withdrawable_balance` is allowed to go negative (the user "owes" the platform); it's simply netted against future advances/settlements. Withdrawals are blocked while balance is negative (amount ≤ 0 always fails the `amount <= balance` check).
- **Withdrawal later fails/cancelled/rejected** → amount credited back via `withdrawal_reversal` ledger entry; the failed request is excluded from the 24h-rate-limit lookup so the user isn't unfairly blocked.
- **Duplicate webhook for the same failed withdrawal** → guarded by `WHERE status='processing'`; second delivery returns `skipped: true`, no double credit.
- **Floating point drift** → avoided entirely by storing/computing in integer paise.

## Trade-offs & Design Decisions
- **SQLite vs. Postgres**: chosen for a zero-setup, single-file, fully transactional demo. In production this would be Postgres — every query here is portable standard SQL, and the compare-and-swap pattern relies on affected-row counts (supported identically by Postgres/MySQL), not SQLite-specific locking.
- **Optimistic debit on withdrawal request**: balance is debited the moment a withdrawal is *requested*, not when it *succeeds*. This prevents a user from requesting the same balance twice while a payout is in flight, at the cost of needing the explicit recovery flow for failures — which the spec already requires (Question 2), so this fits naturally rather than adding complexity.
- **Balance allowed to go negative**: rather than blocking reconciliation when a rejection's clawback exceeds the current balance, the design lets the ledger go negative and simply reduces what the user can withdraw next. This avoids ever silently dropping a required adjustment.
- **Ledger + cached balance vs. ledger-only**: a pure ledger (`SUM()` on every read) is simpler but doesn't scale reads; a cache-only balance loses auditability. Keeping both, updated atomically in the same transaction, gets both properties.
- **Whole-sale advance/settlement rather than partial**: the spec's numbers are always per-sale, so each sale independently tracks its own `advance_paid_paise` / `final_amount_paise` — this also makes the idempotency guard per-row instead of needing a separate distributed lock.

## Running It

```bash
npm install
npm run seed     # optional: loads the spec's example (john_doe, 3 x ₹40 pending sales)
npm start         # http://localhost:3000
npm test          # runs tests/run.js — verifies the spec's own worked example + edge cases
```

Quick manual walkthrough matching the assignment's example:
```bash
curl -X POST localhost:3000/sales -H 'Content-Type: application/json' \
  -d '{"userId":"john_doe","brand":"brand_1","earning":40}'
# repeat 2 more times, then:
curl -X POST localhost:3000/jobs/advance-payout          # advances 10% each
curl localhost:3000/users/john_doe/balance                 # -> ₹12
curl -X PATCH localhost:3000/admin/sales/1/reconcile -H 'Content-Type: application/json' -d '{"status":"rejected"}'
curl -X PATCH localhost:3000/admin/sales/2/reconcile -H 'Content-Type: application/json' -d '{"status":"approved"}'
curl -X PATCH localhost:3000/admin/sales/3/reconcile -H 'Content-Type: application/json' -d '{"status":"approved"}'
curl localhost:3000/users/john_doe/balance                 # -> ₹80 (₹12 advance + ₹68 net at reconciliation)
```
