# Sprint 4G Security, Concurrency and Reliability Hardening

## Scope

This note records the authoritative application lock order and the local proof
surface for Sprint 4G. It does not authorize deployment, remote-database
execution, or Sprint 4H presentation work.

## Row-lock order

All workflow locks are PostgreSQL row locks in the caller-owned transaction.
The parent aggregate is locked before any child or inventory row, and product
identities are sorted before inventory rows are locked.

| Workflow | Lock order |
| --- | --- |
| Create Return | Order -> source OrderItems in deterministic ID order |
| Receive Return | Order -> ReturnItem |
| Inspect Return | Order -> ReturnItem -> Product/InventoryPosition rows in sorted Product ID order -> physical movement writes |
| Request Refund | Order -> validated Return/ReturnItem, where linked |
| Approve or Reject Refund | Order -> RefundRequest |
| Collect Payment | Order |
| Wholesale create/fulfill/cancel | Order -> reservation rows -> Product/InventoryPosition rows in sorted Product ID order |

Return receipt, inspection, refund approval, payment collection, and wholesale
tests exercise competing transactions against the shared parent Order lock.
There are no advisory locks or process-local mutexes in these paths. Every
idempotency claim, state transition, audit write, and outbox append stays in
the same database transaction as its business mutation.

## Database boundary

The Sprint 4G migration adds transaction-local operation-marker checks for
Inventory position and StockMovement writes, restrictive operation checks for
idempotency and outbox writes, and deferred pairing checks in both directions:
an OnHand transition requires an exact current-transaction StockMovement, and
a physical StockMovement requires a current-transaction Inventory position
transition. Immutable facts continue to be protected by the existing
append-only triggers and constraints.

The integration security matrix distinguishes `42501` authorization failures
from trusted invariant failures (`23514`/`23505`) and includes cross-tenant
scope, forged markers/actors, stale state, duplicate keys, rollback, and
concurrent refund/inspection/payment cases.
