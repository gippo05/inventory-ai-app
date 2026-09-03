# Sprint 3 - Commerce Core: POS, Wholesale & Order Pricing

Status: **Frozen V1 delivery baseline; amended by DG-003, DG-013, DG-015, DG-016, DG-017, DG-018, DG-019, and DG-020**
Freeze date: **2026-08-20**

Documentation amendments: **2026-08-25 — DG-003/DG-013; DG-015/DG-016/DG-017; DG-018/DG-019/DG-020**

## Goal

Unified Order/OrderItem, Physical Store/Wholesale channels, CompletePhysicalSale, Retail/Technician price selection, applied Payment records and derived balances, line-level discounts, negotiated Wholesale pricing, minimal fulfillment lifecycle, bundle sale expansion, history/detail, POS/Orders UI, transaction/idempotency gate.

## Frozen Commerce and payment contract

- `Order` represents what the business sold and what remains owed. `Payment` represents money actually received.
- V1 `PaymentMethod` values are **CASH**, **GCASH**, **MAYA**, **BANK_TRANSFER**, and **CARD**. An optional external/reference identifier may be recorded, but V1 does not integrate directly with payment providers and never stores sensitive card credentials or raw card details.
- V1 `PaymentTerms`/`SettlementMode` values are **PAY_NOW**, **COD**, and **CREDIT_AR**. They describe when payment is expected, not how money was received. COD and CREDIT_AR are never recorded as PaymentMethod values and do not create fake Payments.
- The authoritative persisted payment facts are `Order.totalAmount` and actual recorded `Payment` records. `Payment.amount` is money applied to the Order, not raw cash tendered.
- `paidAmount = sum of valid recorded Payments`; `outstandingAmount = Order.totalAmount - paidAmount`; `paymentStatus` is derived as `UNPAID`, `PARTIALLY_PAID`, or `PAID`. These values are not independent authoritative sources, though derived read models/caches may expose them.
- An applied Payment must not create a negative outstanding balance. PAY_NOW requires sufficient confirmed applied payment in the approved transaction flow. COD and CREDIT_AR may complete with a non-zero outstanding balance; later collection creates an actual Payment using a supported PaymentMethod.
- POS `tenderedAmount` and `changeAmount` are interaction/calculation facts only and are not persisted in V1. A PHP 850 Order with PHP 1,000 cash tender records a PHP 850 CASH Payment and displays PHP 150 change. Overpayment/store credit, cash-drawer, till-reconciliation, and Accounting behavior require a separate decision.
- Payment terms are channel-scoped: `PHYSICAL_STORE` permits `PAY_NOW` only and requires outstanding amount `0`; `WHOLESALE` permits `PAY_NOW`, `COD`, and `CREDIT_AR`.
- Owner and Manager may authorize/use `CREDIT_AR`. Cashier may not create or complete a `CREDIT_AR` sale and receives no generic credit permission. Cashier may continue ordinary permitted sales and record actual supported Payments.
- The domain must allow partial and multiple Payment records so later collection is possible. A permanent one-Payment-per-Order invariant and complex split-tender UX are not frozen here.
- V1 Accounts Receivable is limited to deferred terms, outstanding-balance tracking, later payments, and the resulting unpaid/partially-paid/paid state when required. Credit limits, interest, penalties, aging, statements, collections automation, ledgers, scoring, reminders, and accounting integrations are out of scope. No Accounting module is introduced.
- Internal authoritative Commerce money is **PHP**. Money remains currency-aware, uses bigint minor units and exact arithmetic, and never uses floating-point authoritative amounts, implicit rounding, FX, or conversion. Future multi-currency requires a separate decision.
- Manual discounts are line-level, per-unit, fixed PHP monetary amounts represented by `Money`; `finalUnitPrice = baseUnitPrice - manualDiscountPerUnit`; `lineTotal = finalUnitPrice * quantity`; `0 <= manualDiscountPerUnit <= baseUnitPrice`. Owner/Manager may apply them; Cashier may not. Percentage and arbitrary Order-level discounts are not supported. Limits, approvals, PIN, allocation, promotions, coupons, and automatic discounts remain undecided. Technician remains a selected price tier, never a discount.
- Immediate Physical Store handoff creates immutable `SALE_FULFILLMENT`. Shipment-based fulfillment, including marketplace shipment where appropriate, creates immutable `SALE_SHIPMENT`. Reservation creation/release remains non-physical.

## Frozen pricing contract

- Catalog provides the current independently configured **RETAIL** and **TECHNICIAN** selling-price definitions for each Product/Bundle. Retail is the normal/default physical-store customer price; Technician is intended for technicians/trade customers and is not a fixed Retail formula or generic discount.
- Acquisition/capital/unit cost is separate from selling-price tiers. Retail and Technician changes remain historically traceable.
- During a permitted physical sale, Cashier may explicitly select either Retail or Technician. No Manager approval is required merely to select Technician in V1.
- The completed OrderItem snapshots target type/identity, name/SKU, quantity, applicable selected price tier, `baseUnitPrice`, `manualDiscountPerUnit`, `finalUnitPrice`, `lineTotal`, and cost/COGS basis. Physical Store uses `RETAIL` or `TECHNICIAN`; Wholesale uses `selectedPriceTier = null`/not applicable. A Technician transaction is not represented as a Retail price reduced by a manual discount.
- Wholesale uses an explicitly negotiated per-unit PHP base price snapshotted on OrderItem. It is not silently equivalent to Retail/Technician and does not introduce a persistent Wholesale Catalog tier. Owner/Manager may create/manage negotiated Wholesale pricing; Cashier may not create arbitrary negotiated-price Wholesale orders. Marketplace listed prices remain provider-owned observed/read-only data separate from internal prices.

## Frozen price authority and stale checkout rule

Catalog owns current Retail and Technician prices. Physical Store Commerce must resolve current authoritative Catalog pricing server-side at completion; browser-supplied prices are never authoritative. If the displayed/expected price is stale, completion must fail safely for checkout review rather than silently changing the charged amount. The exact version/fingerprint mechanism remains an implementation detail.

## Channel and fulfillment contract

### Physical Store

`PHYSICAL_STORE` is an immediate POS checkout. The conceptual flow is authoritative item selection and pricing -> `PAY_NOW` -> sufficient confirmed Payment -> physical handoff -> `SALE_FULFILLMENT` -> completed Order with outstanding amount `0`. COD and CREDIT_AR are not available for Physical Store. Cashier may process permitted Physical Store PAY_NOW sales, choose Retail or Technician, and record a supported actual Payment, but may not create CREDIT_AR exposure.

### Wholesale

`WHOLESALE` is not required to behave as immediate POS fulfillment. It supports `PAY_NOW`, `COD`, and `CREDIT_AR`, may create an authoritative Order before final payment and/or physical fulfillment, and may reserve stock while goods remain physically present. Its minimal authoritative fulfillment lifecycle is `RESERVED`, `FULFILLED`, or `CANCELLED`: RESERVED increases Reserved without reducing On Hand; FULFILLED consumes the existing reservation, reduces On Hand, and creates `SALE_SHIPMENT`; CANCELLED is only for an unfulfilled reservation, releases it, leaves On Hand unchanged, and creates no physical stock-out movement. Payment and fulfillment remain separate dimensions, so a fulfilled CREDIT_AR order may be partially paid and a reserved PAY_NOW order may be paid before goods leave. Later collection creates an actual Payment. No delivery/logistics workflow or Sprint 4 refund/return semantics is introduced by this freeze.

## Sprint 3 implementation contract

Implementation must account for Order, OrderItem, Payment, PaymentMethod, channel-scoped PaymentTerms/SettlementMode, PHP currency enforcement through one authoritative business rule, derived paid/outstanding/paymentStatus, applied Payment amounts, UI-only tender/change, later collection, immutable monetary snapshots, Retail/Technician tier selection, Owner/Manager-only line-level fixed-PHP manual discounts, negotiated Wholesale per-unit pricing, Wholesale `RESERVED`/`FULFILLED`/`CANCELLED` lifecycle, Physical Store `SALE_FULFILLMENT`, reserved Wholesale `SALE_SHIPMENT`, stale server-side price checks, and Inventory consumption through the approved Sprint 2 capability. These are planning constraints only; no production Commerce implementation is authorized by this documentation amendment.

## Cashier operational projection

Cashier's read-only lookup may show Product name, SKU, image where available, Retail price, Technician price, On Hand, Reserved, Available, and Location label. It must hide acquisition cost, margin/profit, StockMovement audit/history, and StockReservation source/history/details. Cashier may select Retail/Technician during permitted Physical Store PAY_NOW sales, but may not apply a manual discount, create arbitrary negotiated Wholesale pricing, receive stock, adjust stock, or arbitrarily mutate inventory.

No Technician pricing implementation is authorized in Sprint 2; Sprint 2 inventory semantics remain unchanged.

## Completion rule

All tasks must satisfy the frozen Definition of Done. Architecture changes discovered during execution require explicit architecture-owner decision.

## Frontend

Any UI implemented in this sprint must follow `FRONTEND-UI-SPEC-FROZEN.md`. Backend authorization/business rules remain authoritative regardless of UI visibility.

## Implemented 3C/3D checkpoint

The reviewed implementation checkpoint adds the Sales foundation required for
the first authoritative Commerce transaction without changing the frozen
product semantics:

- `orders`, `order_items`, and `payments` are server-trusted, tenant-scoped
  persistence. Completed Physical Store records are update-immutable; tenant
  root cleanup remains an administrative cascade and is not available to the
  application roles.
- The public Sales operation is `CompletePhysicalSale`. It owns one
  `TransactionManager.withinActorTransaction` boundary and consumes the
  transaction-bound Catalog Commerce reader and Inventory fulfillment writer.
- The idempotency namespace is `sales.complete-physical-sale`; the successful
  transactional outbox event is `sales.physical_sale_completed.v1`.
- `Order.totalAmount` and actual applied `Payment` rows are the only persisted
  payment facts. `paidAmount`, `outstandingAmount`, and `paymentStatus` are
  derived in Sales. Payment amounts are PHP, positive, and exact.
- Physical Store checkout requires a positive total and exact `PAY_NOW`
  applied payment. Zero-total/free-sale behavior is intentionally outside this
  workflow; it does not create a zero Payment.
- Cashier results omit `unitCostSnapshot`; internal COGS remains in the
  historical OrderItem snapshot. No POS UI, Wholesale workflow, later payment
  collection, refunds, returns, analytics, or AI was added at this checkpoint.

## Implemented 3G checkpoint

Sprint 3G adds the read-side Orders workspace, the Owner/Manager Wholesale
workspace, and later actual Payment collection without changing the frozen
Sales ownership or lifecycle contract:

- `SalesOrderQueryService` owns tenant/location-scoped, server-paginated Order
  list and detail projections. It requires `VIEW_TRANSACTION_HISTORY` and
  returns derived paid/outstanding/payment status from immutable actual
  Payments. Cashier detail projections omit the unit-cost snapshot and expose
  no cost/COGS/margin data; Owner/Manager may receive the cost-safe projection.
- Wholesale creation remains the accepted `CreateWholesaleOrder` boundary.
  The UI keeps only a transient typed `PRODUCT:<id>`/`BUNDLE:<id>` draft,
  derives exact PHP preview totals for interaction, shows server-projected
  Product/Bundle Available quantities, and may submit at most one actual
  initial Payment. Deferred COD/CREDIT_AR terms never create fake Payment
  rows.
- The accepted `FulfillWholesaleOrder` and `CancelWholesaleOrder` use cases
  are exposed as the only lifecycle actions. The UI offers no edit, partial
  fulfillment, refund, reversal, or shipment-claim behavior.
- `RecordOrderPayment` is the authoritative later-collection use case. It
  supports only Owner/Manager, Wholesale COD/CREDIT_AR Orders in RESERVED or
  FULFILLED state, positive partial/final applied amounts, no overpayment, and
  immutable actual Payment plus transactional outbox event
  `sales.order_payment_recorded.v1`. It claims the
  `sales.record-order-payment` idempotency namespace and serializes competing
  claims on the parent Order. The database policy/trigger accepts the same
  trusted marker and leaves direct authenticated Payment insertion closed.
- Browser actions resolve the authenticated actor and verified Business /
  Location context on the server; submitted role, channel, fulfillment, price,
  availability, and payment fields are never trusted as authority. No
  production deployment, migration execution, commit, or push is part of this
  checkpoint.
