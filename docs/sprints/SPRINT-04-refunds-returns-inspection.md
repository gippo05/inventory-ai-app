# Sprint 4 - Refunds, Returns & Inspection

Status: **Frozen V1 delivery baseline; amended and authorized by the architecture owner on 2026-09-06**
Freeze date: **2026-08-20**

## Goal

Partial refunds, approval workflow, physical receipt, Sellable/Unsellable inspection, return/restock semantics and E2E.

## Approved Sprint 4 decisions — 2026-09-06

These decisions resolve DG-004 and add DG-021, DG-022 and DG-023. They authorize
implementation without another decision checkpoint. Sprint 3 is accepted and
frozen; its four accepted minor findings remain deferred hardening debt.

### DG-004 — Existing-session refund approval

Use the existing authenticated Owner/Manager session. Persist requester and
approver identity plus relevant timestamps from trusted ExecutionContext.
Browser-supplied actor or role is never authority. No dedicated PIN, second
authentication system, or dual-control/two-person requirement exists in V1.

Cashier may record Return requests, full physical receipt and refund requests
through narrow centralized capabilities. Cashier cannot inspect, choose
SELLABLE/UNSELLABLE, approve or execute a financial Refund. Owner/Manager may
manage Returns, inspect and approve refunds using the same capability system.

### DG-021 — Immutable Order-linked financial Refund

RefundRequest distinguishes PENDING from APPROVED or REJECTED. Approval by
Owner/Manager atomically creates the immutable actual Refund. A request alone
never means money was refunded. Durable requester, approver and timestamps
are required. No external payment-provider integration is introduced.

Refund is an immutable Order-linked financial fact. Optional Return/ReturnItem
links are permitted when originating from a Return. Do not delete/change
Payments, create negative Payments, or require per-Payment allocation in V1.

For exact PHP Money:

```text
paidAmount        = SUM(actual Payments)
refundedAmount    = SUM(authoritative completed Refunds)
netPaidAmount     = paidAmount - refundedAmount
refundableAmount  = paidAmount - refundedAmount
outstandingAmount = MAX(Order.totalAmount - paidAmount, 0)
```

A new Refund is positive and cannot exceed refundableAmount. Both
refundedAmount and netPaidAmount are nonnegative. Serialize capacity on the
authoritative Order under concurrency. Pending requests do not consume actual
Refund capacity; approval revalidates it atomically. Original Order and
OrderItem monetary history stays unchanged.

Refund does not reopen or increase Accounts Receivable. For total PHP 1,000,
paid PHP 1,000, refund PHP 200: paid remains PHP 1,000, refunded is PHP 200,
net-paid is PHP 800, outstanding is PHP 0. For total PHP 1,000, paid PHP 500,
refund PHP 200: net-paid is PHP 300 and outstanding remains PHP 500.

paymentStatus stays UNPAID/PARTIALLY_PAID/PAID based on total and gross actual
Payments. A separate derived refund status may be NONE (zero refunded),
PARTIALLY_REFUNDED (positive refunded below paid), or REFUNDED (positive paid
equals refunded). Fulfillment state remains independent.

### DG-022 — Fixed ReturnItem receipt and mixed disposition

Return and ReturnItem are Sales-owned. Each ReturnItem durably references
Business, Location, original Order and original OrderItem, with fixed positive
recorded quantity. Its minimal lifecycle is:

```text
RECORDED -> RECEIVED -> INSPECTED
```

Under authoritative locking, SUM(valid recorded ReturnItem quantities for an
original OrderItem) cannot exceed original sold quantity. Multiple ReturnItems
may reference that OrderItem within the aggregate guard. Return creation uses
fulfilled/sold units; recorded quantities already consume returnable capacity.

Receipt accepts the entire recorded quantity. No partial receipt state exists.
Separate arrivals use separate ReturnItems/Return operations within the same
quantity guard. Recording and receipt do not mutate sellable Inventory.

Inspection is Owner/Manager only after RECEIVED, and requires:

```text
sellableQuantity >= 0
unsellableQuantity >= 0
sellableQuantity + unsellableQuantity = received recorded quantity
```

The complete ReturnItem becomes INSPECTED once. SELLABLE quantity increases
OnHand and writes RETURN_RESTOCK. Reserved stays unchanged; Available increases
by the sellable quantity. UNSSELLABLE/UNSELLABLE quantity remains audited but
creates no OnHand/Available increase and no RETURN_RESTOCK or DAMAGE movement.

### DG-023 — Whole historical Bundle units and legacy fail-closed policy

V1 permits whole-Bundle returns, including fewer Bundle units than sold.
Individual component returns against a Bundle OrderItem are unsupported.
Disposition is at whole-Bundle-unit level: a unit is sellable only when its
entire historical component set is sellable. Multiple returned Bundle units
may have mixed unit disposition. Never create independent Bundle inventory.

Restock component Products using historical quantities multiplied by sellable
Bundle units. Never expand current Catalog composition for a historical Return.
Immutable original OrderItem/sale component snapshots are preferred. Capturing
these snapshots for future POS Bundle sales is explicitly authorized as a
forward-compatible Sprint 4 integration. Do not change historical pricing.

For legacy Bundle OrderItems lacking a snapshot, first attempt reconstruction
only from immutable authoritative records of the original transaction, such as
exact movement/source linkage, and only when unambiguous. If unavailable,
recording, receipt, financial Refund and fully UNSSELLABLE disposition remain
valid. Any positive SELLABLE restock fails with
HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE and explains that manual inventory
reconciliation is required outside the automatic V1 Return flow. Do not guess,
use current Catalog, create an automatic adjustment, or add a component-allocation
UI.

## Required transaction and security contract

Return, Refund and Restock advance independently. A sellable Return may restock
without a Refund; an unsellable Return may be refunded without increasing stock.

Use existing caller-owned transaction boundaries, exact Money, transactional
outbox and separate idempotency namespaces per create/receipt/inspection/request/
approval/rejection operation. Same semantics replay; changed semantics conflict.
No nested Inventory transaction. Sensitive operation markers are transaction
local and restored on success/failure so unrelated same-transaction work cannot
inherit authority.

Inventory owns restock through an explicit transaction-bound public capability.
Sales must not write Inventory persistence directly. Deterministic locks,
immutable movements and durable source linkage must cover Business, Location,
Return, ReturnItem, original Order, original OrderItem, Product and historical
Bundle source where applicable.

Database RLS/guards must enforce tenant/location boundaries, roles, lifecycle,
over-return/refund bounds and exact single restock. Forged Cashier markers and
direct browser writes cannot bypass authority. All authoritative operation
effects, idempotency completion and outbox either commit together or roll back.

## Implementation acceptance

Real PostgreSQL connections must prove competing Return quantities, duplicate
and conflicting inspection, double-restock prevention, competing refunds,
same-key idempotency, cross-tenant denials, forged markers and rollback residue
protection. Cover Product, historical Bundle, prospective POS snapshot, legacy
unambiguous reconstruction and ambiguous legacy fail-closed outcomes.

UI preserves COMMERCE / Returns and existing Orders. Provide list, detail,
eligible original item selection with sold/returned/remaining quantity, full
receipt, mixed-unit inspection with explicit Inventory consequence, and
role-safe refund request/approval/rejection. Show financial and physical facts
separately. Server revalidates every browser submission. Do not introduce CRM,
RMA logistics, exchanges, store credit, accounting, AI or analytics.

Required final gates: local db:reset, lint, typecheck, test:unit,
test:integration, test:architecture, test:e2e, build, validate,
npm audit --omit=dev and git diff --check. No skipped test counts as PASS.
Return the implementation report first; the final independent SOL review
requires separate authorization. Do not commit, push, deploy, touch remote
Supabase/production, change secrets, or begin Sprint 5.

## Completion rule

All tasks must satisfy the frozen Definition of Done. Architecture changes discovered during execution require explicit architecture-owner decision.

## Frontend

Any UI implemented in this sprint must follow `FRONTEND-UI-SPEC-FROZEN.md`. Backend authorization/business rules remain authoritative regardless of UI visibility.
